import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ModelOption, SlashCommand } from '../../shared/types.ts';
import { parseRawModelAndEffort } from '../models.ts';
import { killProcessTree, spawnHidden, type LaunchSpec } from '../win-proc.ts';
import {
  autoApprove,
  RingBuffer,
  truncate,
  type Runner,
  type PromptImage,
  type RunnerHooks,
  type SetModelOptions,
  type SetModelResult,
  type StartInfo,
  type StartOptions,
} from './base.ts';

const KIND_BY_TOOL: Record<string, string> = {
  Read: 'read', Glob: 'search', Grep: 'search', LS: 'read', NotebookRead: 'read',
  Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Bash: 'execute', BashOutput: 'execute', KillShell: 'execute',
  WebFetch: 'fetch', WebSearch: 'fetch', TodoWrite: 'think', Task: 'other',
};

function toolOutputText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === 'string' ? c : c?.text ?? '')).filter(Boolean).join('\n');
  return content ? JSON.stringify(content) : '';
}

type PendingControl = {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
};

/**
 * Claude Code driven through its documented stream-json protocol (one long-lived process per session).
 * Permission prompts use the SDK control protocol (`control_request` / `can_use_tool`).
 */
export class ClaudeRunner implements Runner {
  private child?: ChildProcess;
  private buf = '';
  private stderr = new RingBuffer();
  private opts?: StartOptions;
  private sessionId?: string;
  private exited = false;
  private partialSeen = false;
  private hasCompletedTurn = false;
  private currentModel?: string;
  private currentEffort?: string;
  private startedTools = new Set<string>();
  private approvals = new Map<string, (optionId: string | null) => void>();
  private pendingControl = new Map<string, PendingControl>();
  private turn?: { resolve: () => void; reject: (e: Error) => void };
  private commands: SlashCommand[] = [];
  private ctlSeq = 1;

  constructor(private spec: LaunchSpec, private hooks: RunnerHooks, private modelOptionsFn: () => ModelOption[]) {}

  get alive() {
    return !!this.child && !this.exited;
  }

  private buildArgs(opts: StartOptions, sessionId: string, isResume: boolean): string[] {
    const mode = opts.permissionMode === 'yolo' ? 'bypassPermissions' : opts.permissionMode === 'auto-edit' ? 'acceptEdits' : 'default';
    const args = [
      ...this.spec.args,
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode', mode,
    ];
    if (mode !== 'bypassPermissions') args.push('--permission-prompts', 'host');
    const rawModel = opts.rawModelId || opts.modelId;
    if (rawModel && rawModel !== 'default') args.push('--model', rawModel);
    if (opts.effort && opts.effort !== 'default') args.push('--effort', opts.effort);
    if (isResume) args.push('--resume', sessionId);
    else args.push('--session-id', sessionId);
    return args;
  }

  private attachChild(child: ChildProcess) {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      if (this.child === child) this.onData(d);
    });
    child.stderr?.on('data', (d: string) => {
      if (this.child === child) this.stderr.push(d);
    });
    child.stdin?.on('error', () => undefined);
    child.on('error', (e) => {
      if (this.child === child) this.onClosed(-1, String(e));
    });
    child.on('close', (code) => {
      if (this.child === child) this.onClosed(code, '');
    });
  }

  async start(opts: StartOptions): Promise<StartInfo> {
    this.opts = { ...opts };
    this.sessionId = opts.resumeId || randomUUID();
    this.hasCompletedTurn = !!opts.resumeId;
    this.currentModel = opts.modelId && opts.modelId !== 'default' ? opts.modelId : undefined;
    this.currentEffort = opts.effort && opts.effort !== 'default' ? opts.effort : undefined;

    const args = this.buildArgs(this.opts, this.sessionId, !!opts.resumeId);
    this.exited = false;
    this.child = spawnHidden({ ...this.spec, args }, opts.cwd, {}, opts.scheduled);
    this.attachChild(this.child);
    this.hooks.onExternalSessionId?.(this.sessionId);

    // Give a spawn failure a moment to surface (e.g. missing binary).
    await new Promise((r) => setTimeout(r, 300));
    if (!this.alive) throw new Error(`claude failed to start. ${this.stderr.text.slice(-300)}`);
    return {
      externalSessionId: this.sessionId,
      models: this.modelOptionsFn(),
      currentModelId: this.currentModel,
      currentEffort: this.currentEffort,
      commands: this.commands,
      resumed: Boolean(opts.resumeId),
      supportsImages: true,
    };
  }

  private sendControlRequest(request: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.alive || !this.child?.stdin) {
        return reject(new Error('claude is not running'));
      }
      const reqId = `aha-ctl-${this.ctlSeq++}`;
      const p: PendingControl = { resolve, reject };
      p.timer = setTimeout(() => {
        this.pendingControl.delete(reqId);
        reject(new Error(`control_request (${String(request.subtype ?? 'unknown')}) timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pendingControl.set(reqId, p);
      this.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: reqId, request }) + '\n');
    });
  }

  async setModel(opts: SetModelOptions): Promise<SetModelResult> {
    if (!this.alive || !this.opts || !this.sessionId) {
      throw new Error('claude is not running');
    }

    const rawModel = opts.rawModelId || opts.modelId;
    const targetEffort = opts.effort && opts.effort !== 'default' ? opts.effort : undefined;
    const effortChanging = targetEffort !== this.currentEffort;

    // 1) Try live control_request when setting a concrete model (and optionally effort).
    if (rawModel && rawModel !== 'default') {
      try {
        await this.sendControlRequest({ subtype: 'set_model', model: rawModel }, 8000);
        let effortOk = true;
        if (effortChanging && targetEffort) {
          try {
            await this.sendControlRequest({ subtype: 'set_effort', effort: targetEffort }, 4000);
          } catch {
            effortOk = false;
          }
        }
        if (effortOk) {
          this.currentModel = opts.modelId;
          this.currentEffort = targetEffort ?? this.currentEffort;
          this.opts = { ...this.opts, modelId: opts.modelId, rawModelId: rawModel, effort: this.currentEffort };
          this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
          return { effectiveModel: this.currentModel, effectiveEffort: this.currentEffort };
        }
      } catch {
        // Fall through to clean --resume restart below.
      }
    }

    // 2) Fallback: spin up replacement claude process (--resume if turns exist, else fresh --session-id),
    // confirm alive for 400ms, then swap atomically without losing the old process on failure.
    const nextSessionId = this.hasCompletedTurn ? this.sessionId : randomUUID();
    const nextOpts: StartOptions = {
      ...this.opts,
      modelId: opts.modelId,
      rawModelId: rawModel,
      effort: targetEffort,
      resumeId: this.hasCompletedTurn ? this.sessionId : undefined,
    };
    const nextArgs = this.buildArgs(nextOpts, nextSessionId, this.hasCompletedTurn);
    const localStderr = new RingBuffer();
    let earlyStdout = '';
    let failed = false;
    let failReason = '';

    const replacement = spawnHidden({ ...this.spec, args: nextArgs }, this.opts.cwd);
    replacement.stdout?.setEncoding('utf8');
    replacement.stderr?.setEncoding('utf8');
    const onEarlyStdout = (d: string) => {
      earlyStdout += d;
    };
    const onEarlyStderr = (d: string) => {
      localStderr.push(d);
    };
    const onEarlyErr = (e: Error) => {
      failed = true;
      failReason = String(e);
    };
    const onEarlyClose = (code: number | null) => {
      failed = true;
      failReason = `claude exited with code ${code}`;
    };

    replacement.stdout?.on('data', onEarlyStdout);
    replacement.stderr?.on('data', onEarlyStderr);
    replacement.stdin?.on('error', () => undefined);
    replacement.on('error', onEarlyErr);
    replacement.on('close', onEarlyClose);

    await new Promise((r) => setTimeout(r, 400));

    if (failed || replacement.exitCode !== null) {
      killProcessTree(replacement);
      const detail = (localStderr.text || failReason).trim().slice(-400);
      throw new Error(detail || `Failed to switch Claude model to "${opts.modelId}"`);
    }

    // Remove temporary listeners and swap atomically.
    replacement.stdout?.off('data', onEarlyStdout);
    replacement.stderr?.off('data', onEarlyStderr);
    replacement.off('error', onEarlyErr);
    replacement.off('close', onEarlyClose);

    const oldChild = this.child;
    this.child = replacement;
    this.exited = false;
    this.buf = '';
    this.stderr = localStderr;
    this.opts = nextOpts;
    this.sessionId = nextSessionId;
    this.currentModel = opts.modelId !== 'default' ? opts.modelId : undefined;
    this.currentEffort = targetEffort;

    this.attachChild(replacement);
    if (earlyStdout) this.onData(earlyStdout);
    if (!this.hasCompletedTurn) {
      this.hooks.onExternalSessionId?.(nextSessionId);
    }

    // Terminate previous idle process cleanly.
    killProcessTree(oldChild);

    if (this.currentModel) {
      this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
    }
    return { effectiveModel: this.currentModel, effectiveEffort: this.currentEffort };
  }

  prompt(text: string, images: PromptImage[] = []): Promise<void> {
    if (!this.alive) return Promise.reject(new Error(`claude is not running. ${this.stderr.text.slice(-300)}`));
    this.partialSeen = false;
    return new Promise<void>((resolve) => {
      this.turn = {
        resolve,
        reject: (e) => {
          this.hooks.emit({ type: 'error', message: e.message });
          this.hooks.emit({ type: 'turn_done', stopReason: 'error' });
          resolve();
        },
      };
      const content = [
        ...(text ? [{ type: 'text', text }] : []),
        ...images.map((image) => ({
          type: 'image',
          source: { type: 'base64', media_type: image.mimeType, data: image.data },
        })),
      ];
      this.child?.stdin?.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
    });
  }

  async cancel(): Promise<void> {
    for (const [id, fn] of this.approvals) {
      fn(null);
      this.approvals.delete(id);
    }
    this.child?.stdin?.write(JSON.stringify({ type: 'control_request', request_id: `aha-int-${this.ctlSeq++}`, request: { subtype: 'interrupt' } }) + '\n');
  }

  resolveApproval(id: string, optionId: string | null): void {
    const fn = this.approvals.get(id);
    if (!fn) return;
    this.approvals.delete(id);
    fn(optionId);
  }

  dispose(): Promise<void> {
    for (const [, fn] of this.approvals) fn(null);
    this.approvals.clear();
    for (const [, p] of this.pendingControl) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('disposed'));
    }
    this.pendingControl.clear();
    this.exited = true;
    if (this.turn) this.turn.resolve();
    this.turn = undefined;
    return killProcessTree(this.child);
  }

  private onClosed(code: number | null, extra: string) {
    const wasAlive = !this.exited;
    this.exited = true;
    for (const [, fn] of this.approvals) fn(null);
    this.approvals.clear();
    for (const [, p] of this.pendingControl) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(`claude exited (code ${code})`));
    }
    this.pendingControl.clear();
    if (this.turn) {
      const t = this.turn;
      this.turn = undefined;
      t.reject(new Error(`claude exited (code ${code}). ${(this.stderr.text + ' ' + extra).trim().slice(-400)}`));
    }
    if (wasAlive) this.hooks.onExit?.(code, this.stderr.text);
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      try {
        this.onMessage(JSON.parse(line));
      } catch {
        /* ignore non-JSON */
      }
    }
  }

  private onMessage(m: any) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          if (m.session_id) {
            this.sessionId = m.session_id;
            this.hooks.onExternalSessionId?.(m.session_id);
          }
          if (m.model) {
            const parsed = parseRawModelAndEffort(String(m.model));
            this.currentModel = parsed.baseId;
            if (parsed.effort) this.currentEffort = parsed.effort;
            this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
          }
          if (Array.isArray(m.slash_commands)) {
            this.commands = m.slash_commands.map((n: string) => ({ name: String(n).replace(/^\//, '') }));
            this.hooks.emit({ type: 'commands', commands: this.commands });
          }
        }
        break;
      case 'stream_event':
        this.onStreamEvent(m.event);
        break;
      case 'assistant':
        if (m.message?.model) {
          const parsed = parseRawModelAndEffort(String(m.message.model));
          if (parsed.baseId && parsed.baseId !== this.currentModel) {
            this.currentModel = parsed.baseId;
            if (parsed.effort) this.currentEffort = parsed.effort;
            this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
          }
        }
        this.onAssistant(m.message);
        break;
      case 'user':
        this.onUserMessage(m.message);
        break;
      case 'control_request':
        void this.onControlRequest(m);
        break;
      case 'control_response': {
        const resp = m.response ?? {};
        const reqId = String(resp.request_id ?? m.request_id ?? '');
        const p = this.pendingControl.get(reqId);
        if (p) {
          this.pendingControl.delete(reqId);
          if (p.timer) clearTimeout(p.timer);
          if (resp.subtype === 'error') {
            p.reject(new Error(String(resp.error ?? 'control_request failed')));
          } else {
            p.resolve(resp.response ?? resp);
          }
        }
        break;
      }
      case 'result': {
        this.hasCompletedTurn = true;
        if (m.is_error) this.hooks.emit({ type: 'error', message: truncate(String(m.result ?? m.subtype ?? 'error'), 1500) });
        this.hooks.emit({ type: 'turn_done', stopReason: m.subtype });
        const t = this.turn;
        this.turn = undefined;
        t?.resolve();
        break;
      }
      default:
        break;
    }
  }

  private onStreamEvent(e: any) {
    if (!e) return;
    this.partialSeen = true;
    if (e.type === 'content_block_delta') {
      const d = e.delta ?? {};
      if (d.type === 'text_delta' && d.text) this.hooks.emit({ type: 'text_delta', text: d.text });
      else if (d.type === 'thinking_delta' && d.thinking) this.hooks.emit({ type: 'thought_delta', text: d.thinking });
    }
  }

  private onAssistant(msg: any) {
    for (const b of msg?.content ?? []) {
      if (b.type === 'tool_use') {
        if (this.startedTools.has(b.id)) continue;
        this.startedTools.add(b.id);
        this.hooks.emit({ type: 'tool_start', id: b.id, title: this.titleFor(b.name, b.input), kind: KIND_BY_TOOL[b.name] ?? 'other', input: b.input });
        this.hooks.emit({ type: 'tool_update', id: b.id, status: 'in_progress' });
      } else if (!this.partialSeen) {
        if (b.type === 'text' && b.text) this.hooks.emit({ type: 'text_delta', text: b.text });
        else if (b.type === 'thinking' && b.thinking) this.hooks.emit({ type: 'thought_delta', text: b.thinking });
      }
    }
  }

  private onUserMessage(msg: any) {
    if (!Array.isArray(msg?.content)) return;
    for (const b of msg.content) {
      if (b.type === 'tool_result') {
        const out = toolOutputText(b.content);
        this.hooks.emit({ type: 'tool_update', id: String(b.tool_use_id), status: b.is_error ? 'failed' : 'completed', output: out ? truncate(out) : undefined });
      }
    }
  }

  private titleFor(name: string, input: any): string {
    const hint = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.description ?? '';
    return hint ? `${name}: ${String(hint).slice(0, 140)}` : name;
  }

  private async onControlRequest(m: any) {
    const req = m.request ?? {};
    const respond = (response: unknown) =>
      this.child?.stdin?.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } }) + '\n');
    if (req.subtype !== 'can_use_tool') {
      this.child?.stdin?.write(
        JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `unsupported: ${req.subtype}` } }) + '\n',
      );
      return;
    }
    const kind = KIND_BY_TOOL[req.tool_name] ?? 'other';
    const options = [
      { id: 'allow', name: 'Allow once', kind: 'allow_once' },
      { id: 'deny', name: 'Deny', kind: 'reject_once' },
    ];
    const auto = autoApprove(this.opts?.permissionMode ?? 'ask', kind, options);
    const approvalId = String(m.request_id);
    if (auto === 'allow') {
      this.hooks.emit({ type: 'approval_resolved', id: approvalId, optionId: 'allow', auto: true });
      respond({ behavior: 'allow', updatedInput: req.input ?? {} });
      return;
    }
    this.hooks.emit({ type: 'approval_request', id: approvalId, title: this.titleFor(req.tool_name, req.input), kind, input: req.input, options });
    const picked = await new Promise<string | null>((resolve) => this.approvals.set(approvalId, resolve));
    this.hooks.emit({ type: 'approval_resolved', id: approvalId, optionId: picked });
    if (picked === 'allow') respond({ behavior: 'allow', updatedInput: req.input ?? {} });
    else respond({ behavior: 'deny', message: 'Denied by the user in AHA.' });
  }
}
