import type { ChildProcess } from 'node:child_process';
import type { ApprovalOption, ModelOption, SlashCommand } from '../../shared/types.ts';
import { APP_VERSION } from '../../shared/types.ts';
import {
  EFFORT_CONFIG_RE,
  groupModels,
  parseEffortConfigOption,
  parseMetaEfforts,
  parseRawModelAndEffort,
  pickDefaultEffort,
  type EffortConfigOptionInput,
} from '../models.ts';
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

export { groupModels, parseRawModelAndEffort };

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer?: NodeJS.Timeout };

function textOfContent(content: any): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOfContent).filter(Boolean).join('\n');
  if (content.type === 'text') return content.text ?? '';
  if (content.type === 'content') return textOfContent(content.content);
  if (content.type === 'diff') {
    const head = `Edited ${content.path ?? ''}`;
    const oldT = String(content.oldText ?? '');
    const newT = String(content.newText ?? '');
    const body = [
      ...oldT.split('\n').slice(0, 60).map((l) => (oldT ? `- ${l}` : '')),
      ...newT.split('\n').slice(0, 60).map((l) => `+ ${l}`),
    ]
      .filter(Boolean)
      .join('\n');
    return truncate(`${head}\n${body}`, 4000);
  }
  if (content.type === 'terminal') return '[terminal output]';
  if (content.type === 'resource_link') return content.uri ?? '';
  if (content.text) return String(content.text);
  return '';
}

function findEffortConfigOption(configOptions: unknown): EffortConfigOptionInput | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find(
    (c: any) =>
      c &&
      typeof c === 'object' &&
      (EFFORT_CONFIG_RE.test(String(c.id ?? '')) || EFFORT_CONFIG_RE.test(String(c.category ?? ''))),
  ) as EffortConfigOptionInput | undefined;
}

function findModelConfigOption(configOptions: unknown): any {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find((c: any) => c && typeof c === 'object' && (c.id === 'model' || c.category === 'model'));
}

function modelsFrom(
  res: any,
  fallbackEffortConfig?: EffortConfigOptionInput,
): {
  models: ModelOption[];
  currentRaw?: string;
  currentBase?: string;
  currentEffort?: string;
  effortConfigId?: string;
  modelConfigId?: string;
  hasModelConfig: boolean;
} {
  const rawModels: ModelOption[] = [];
  let currentRaw: string | undefined;

  const modelConfig = findModelConfigOption(res?.configOptions);
  const effortConfig = findEffortConfigOption(res?.configOptions) ?? fallbackEffortConfig;
  const parsedEffortConfig = parseEffortConfigOption(effortConfig);

  const am = res?.models?.availableModels;
  if (Array.isArray(am)) {
    for (const m of am) {
      if (!m || typeof m !== 'object') continue;
      const id = String(m.modelId ?? m.id ?? '').trim();
      if (!id) continue;
      const meta = m._meta ?? m.meta;
      const metaEfforts = parseMetaEfforts(meta?.effortOptions ?? m.effortOptions);
      const metaDefaultEffort =
        typeof meta?.defaultEffort === 'string'
          ? meta.defaultEffort
          : typeof meta?.effort === 'string'
            ? meta.effort
            : undefined;
      const metaEffortConfigId =
        typeof meta?.effortConfigId === 'string' && meta.effortConfigId.trim()
          ? meta.effortConfigId.trim()
          : parsedEffortConfig?.effortConfigId;

      rawModels.push({
        id,
        name: String(m.name ?? id),
        ...(m.description ? { description: String(m.description) } : {}),
        ...(metaEfforts.length
          ? {
              efforts: metaEfforts,
              defaultEffort: pickDefaultEffort(metaEfforts, metaDefaultEffort),
              ...(metaEffortConfigId ? { effortConfigId: metaEffortConfigId } : {}),
            }
          : {}),
      });
    }
    if (res.models.currentModelId) currentRaw = String(res.models.currentModelId);
  }

  if (!rawModels.length && modelConfig && Array.isArray(modelConfig.options)) {
    for (const o of modelConfig.options) {
      if (!o || typeof o !== 'object') continue;
      const id = String(o.value ?? o.id ?? '').trim();
      if (!id) continue;
      rawModels.push({
        id,
        name: String(o.name ?? o.label ?? id),
        ...(o.description ? { description: String(o.description) } : {}),
      });
    }
    if (modelConfig.currentValue) currentRaw = String(modelConfig.currentValue);
  }

  const grouped = groupModels(rawModels, effortConfig);
  const parsedCur = currentRaw ? parseRawModelAndEffort(currentRaw) : undefined;
  const metaCurrentEffort =
    typeof res?.models?._meta?.currentEffort === 'string'
      ? res.models._meta.currentEffort
      : typeof res?._meta?.effort === 'string'
        ? res._meta.effort
        : undefined;

  return {
    models: grouped,
    currentRaw,
    currentBase: parsedCur?.baseId || undefined,
    currentEffort: parsedCur?.effort ?? parsedEffortConfig?.currentEffort ?? metaCurrentEffort,
    effortConfigId: parsedEffortConfig?.effortConfigId,
    modelConfigId: modelConfig?.id ? String(modelConfig.id) : undefined,
    hasModelConfig: !!modelConfig,
  };
}

/** Generic ACP (Agent Client Protocol) client over stdio. Powers codex-acp, codebuddy --acp, hermes acp, pi-acp, and custom ACP agents. */
export class AcpRunner implements Runner {
  private child?: ChildProcess;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private approvals = new Map<number | string, (optionId: string | null) => void>();
  private sessionId?: string;
  private loading = false;
  private stderr = new RingBuffer();
  private commands: SlashCommand[] = [];
  private opts?: StartOptions;
  private agentCaps: any = {};
  private agentInfo?: { name?: string; title?: string; version?: string };
  private currentModel?: string;
  private currentRawModel?: string;
  private initialRawModel?: string;
  private currentEffort?: string;
  private effortConfigId?: string;
  private earlyEffortConfig?: EffortConfigOptionInput;
  private modelConfigId = 'model';
  private modelOptions: ModelOption[] = [];
  private hasModelConfig = false;
  private exited = false;

  constructor(private spec: LaunchSpec, private hooks: RunnerHooks) {}

  get alive() {
    return !!this.child && !this.exited;
  }

  get stderrTail(): string {
    return this.stderr.text;
  }

  private send(obj: unknown) {
    this.child?.stdin?.write(JSON.stringify(obj) + '\n');
  }

  private request<T = any>(method: string, params: unknown, timeoutMs = 120_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.alive) return reject(new Error(`${this.spec.label} is not running. ${this.stderr.text.slice(-300)}`));
      const id = this.nextId++;
      const p: Pending = { resolve, reject, method };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, p);
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async start(opts: StartOptions): Promise<StartInfo> {
    this.opts = opts;
    this.child = spawnHidden(this.spec, opts.cwd, {}, opts.scheduled);
    const child = this.child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => this.onData(d));
    child.stderr?.on('data', (d: string) => this.stderr.push(d));
    child.stdin?.on('error', () => undefined);
    child.on('error', (e) => this.onClosed(-1, String(e)));
    child.on('close', (code) => this.onClosed(code, ''));

    const init = await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'aha', title: 'Agent Handoff in Antigravity', version: APP_VERSION },
      },
      90_000,
    );
    this.agentCaps = init?.agentCapabilities ?? {};
    if (init?.agentInfo && typeof init.agentInfo === 'object') {
      this.agentInfo = {
        ...(init.agentInfo.name ? { name: String(init.agentInfo.name) } : {}),
        ...(init.agentInfo.title ? { title: String(init.agentInfo.title) } : {}),
        ...(init.agentInfo.version ? { version: String(init.agentInfo.version) } : {}),
      };
    }

    let res: any;
    let resumed = false;
    if (opts.resumeId && this.agentCaps.loadSession) {
      this.loading = true;
      try {
        res = await this.request('session/load', { sessionId: opts.resumeId, cwd: opts.cwd, mcpServers: [] }, 180_000);
        this.sessionId = opts.resumeId;
        resumed = true;
      } catch {
        res = await this.request('session/new', { cwd: opts.cwd, mcpServers: [] }, 180_000);
        this.sessionId = res?.sessionId;
        resumed = false;
      } finally {
        this.loading = false;
      }
    } else {
      res = await this.request('session/new', { cwd: opts.cwd, mcpServers: [] }, 180_000);
      this.sessionId = res?.sessionId;
    }
    if (!this.sessionId) throw new Error('Agent did not return a session id');
    this.hooks.onExternalSessionId?.(this.sessionId);

    const m = modelsFrom(res, this.earlyEffortConfig);
    this.modelOptions = m.models;
    this.currentModel = m.currentBase ?? this.currentModel;
    this.currentRawModel = m.currentRaw ?? this.currentRawModel;
    this.initialRawModel = m.currentRaw ?? this.initialRawModel;
    this.currentEffort = m.currentEffort ?? this.currentEffort;
    this.effortConfigId = m.effortConfigId ?? this.effortConfigId;
    this.hasModelConfig = m.hasModelConfig || this.hasModelConfig;
    this.modelConfigId = m.modelConfigId ?? this.modelConfigId;

    const targetRaw = opts.rawModelId || opts.modelId;
    const targetEffortConfigId = opts.effortConfigId || this.effortConfigId;

    if (opts.modelId && opts.modelId !== 'default') {
      const needsModel = targetRaw !== this.currentRawModel;
      const needsEffort = !!opts.effort && opts.effort !== this.currentEffort;
      if (needsModel || needsEffort) {
        try {
          await this.setModel({
            modelId: opts.modelId,
            rawModelId: targetRaw,
            effort: opts.effort,
            effortConfigId: targetEffortConfigId,
          });
        } catch (e) {
          this.hooks.emit({
            type: 'info',
            message: `Could not switch model to "${opts.modelId}" (${(e as Error).message}). Using the agent default.`,
          });
        }
      }
    } else if (opts.effort && targetEffortConfigId && opts.effort !== this.currentEffort) {
      try {
        await this.request(
          'session/set_config_option',
          { sessionId: this.sessionId, configId: targetEffortConfigId, value: opts.effort },
          30_000,
        );
        this.currentEffort = opts.effort;
      } catch (e) {
        this.hooks.emit({
          type: 'info',
          message: `Could not set thinking effort to "${opts.effort}" (${(e as Error).message}).`,
        });
      }
    }

    if (this.currentModel) this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
    return {
      externalSessionId: this.sessionId,
      models: this.modelOptions,
      currentModelId: this.currentModel,
      currentEffort: this.currentEffort,
      agentInfo: this.agentInfo,
      commands: this.commands,
      resumed,
      supportsImages: this.agentCaps.promptCapabilities?.image === true,
    };
  }

  async setModel(opts: SetModelOptions): Promise<SetModelResult> {
    if (!this.alive || !this.sessionId) {
      throw new Error(`${this.spec.label} is not running.`);
    }

    let rawToSet = opts.rawModelId;
    if (!rawToSet || rawToSet === 'default') {
      if (this.initialRawModel) {
        rawToSet = this.initialRawModel;
        if (opts.effort) {
          const parsedInit = parseRawModelAndEffort(this.initialRawModel);
          const initModel = this.modelOptions.find((m) => m.id === parsedInit.baseId);
          const matchedEff = initModel?.efforts?.find((e) => e.value.toLowerCase() === opts.effort!.toLowerCase());
          if (matchedEff?.rawModelId) rawToSet = matchedEff.rawModelId;
        }
      } else {
        rawToSet = '';
      }
    }

    const parsedRaw = rawToSet ? parseRawModelAndEffort(rawToSet) : { baseId: this.currentModel ?? '', effort: undefined };
    const rawEncodesEffort = !!parsedRaw.effort;
    const targetBaseId = parsedRaw.baseId || opts.modelId;
    const targetModelOpt = this.modelOptions.find((m) => m.id === targetBaseId);
    const effConfigId = opts.effortConfigId || targetModelOpt?.effortConfigId || this.effortConfigId;

    let modelChanged = false;
    if (rawToSet && rawToSet !== this.currentRawModel) {
      let firstErr: Error | undefined;
      let switched = false;
      try {
        await this.request('session/set_model', { sessionId: this.sessionId, modelId: rawToSet }, 30_000);
        switched = true;
      } catch (e) {
        firstErr = e as Error;
      }
      if (!switched && this.hasModelConfig) {
        try {
          await this.request(
            'session/set_config_option',
            { sessionId: this.sessionId, configId: this.modelConfigId, value: rawToSet },
            30_000,
          );
          switched = true;
        } catch (e) {
          throw new Error(firstErr ? `${firstErr.message} | ${(e as Error).message}` : (e as Error).message);
        }
      }
      if (!switched) {
        throw firstErr ?? new Error(`Failed to switch model to "${rawToSet}"`);
      }
      modelChanged = true;
    }

    if (effConfigId && opts.effort && !rawEncodesEffort && (modelChanged || opts.effort !== this.currentEffort)) {
      await this.request(
        'session/set_config_option',
        { sessionId: this.sessionId, configId: effConfigId, value: opts.effort },
        30_000,
      );
    }

    if (rawToSet) {
      this.currentRawModel = rawToSet;
      this.currentModel = parsedRaw.baseId || opts.modelId;
    }
    this.currentEffort = parsedRaw.effort ?? opts.effort ?? this.currentEffort;

    if (this.currentModel) {
      this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
    }
    return {
      effectiveModel: this.currentModel,
      effectiveEffort: this.currentEffort,
    };
  }

  async prompt(text: string, images: PromptImage[] = []): Promise<void> {
    if (!this.sessionId) throw new Error('session not started');
    if (images.length && this.agentCaps.promptCapabilities?.image !== true) {
      throw new Error('当前 Agent 未声明图片输入能力，请选择支持图片的 Agent。');
    }
    try {
      const prompt = [...(text ? [{ type: 'text', text }] : []), ...images];
      const res = await this.request('session/prompt', { sessionId: this.sessionId, prompt }, 0);
      this.hooks.emit({ type: 'turn_done', stopReason: res?.stopReason });
    } catch (e) {
      this.hooks.emit({ type: 'error', message: (e as Error).message });
      this.hooks.emit({ type: 'turn_done', stopReason: 'error' });
    }
  }

  async cancel(): Promise<void> {
    for (const [id, fn] of this.approvals) {
      fn(null);
      this.approvals.delete(id);
    }
    if (this.sessionId) this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  resolveApproval(id: string, optionId: string | null): void {
    const key = [...this.approvals.keys()].find((k) => String(k) === String(id));
    if (key === undefined) return;
    const fn = this.approvals.get(key)!;
    this.approvals.delete(key);
    fn(optionId);
  }

  dispose(): Promise<void> {
    for (const [, fn] of this.approvals) fn(null);
    this.approvals.clear();
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('disposed'));
    }
    this.pending.clear();
    this.exited = true;
    return killProcessTree(this.child);
  }

  private onClosed(code: number | null, extra: string) {
    if (this.exited && !this.child) return;
    const wasAlive = !this.exited;
    this.exited = true;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(`${this.spec.label} exited (code ${code}). ${(this.stderr.text + ' ' + extra).trim().slice(-400)}`));
    }
    this.pending.clear();
    for (const [, fn] of this.approvals) fn(null);
    this.approvals.clear();
    if (wasAlive) this.hooks.onExit?.(code, this.stderr.text);
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // non-JSON noise on stdout
      }
      this.onMessage(msg);
    }
  }

  private onMessage(msg: any) {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id !== undefined) {
      void this.onRequest(msg);
      return;
    }
    if (msg.method === 'session/update') this.onUpdate(msg.params?.update);
  }

  private async onRequest(msg: any) {
    const reply = (result: unknown) => this.send({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) => this.send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (msg.method === 'session/request_permission') {
      const params = msg.params ?? {};
      const tc = params.toolCall ?? {};
      const options: ApprovalOption[] = (params.options ?? []).map((o: any) => ({
        id: String(o.optionId),
        name: String(o.name ?? o.optionId),
        kind: o.kind,
      }));
      const approvalId = String(msg.id);
      const auto = autoApprove(this.opts?.permissionMode ?? 'ask', tc.kind, options);
      if (auto) {
        this.hooks.emit({ type: 'approval_resolved', id: approvalId, optionId: auto, auto: true });
        reply({ outcome: { outcome: 'selected', optionId: auto } });
        return;
      }
      this.hooks.emit({
        type: 'approval_request',
        id: approvalId,
        title: String(tc.title ?? 'Permission requested'),
        kind: tc.kind,
        input: tc.rawInput,
        options,
      });
      const picked = await new Promise<string | null>((resolve) => this.approvals.set(msg.id, resolve));
      this.hooks.emit({ type: 'approval_resolved', id: approvalId, optionId: picked });
      reply(picked ? { outcome: { outcome: 'selected', optionId: picked } } : { outcome: { outcome: 'cancelled' } });
      return;
    }
    fail(-32601, `Method not supported by AHA client: ${msg.method}`);
  }

  private onUpdate(u: any) {
    if (!u || this.loading) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const t = textOfContent(u.content);
        if (t) this.hooks.emit({ type: 'text_delta', text: t });
        break;
      }
      case 'agent_thought_chunk': {
        const t = textOfContent(u.content);
        if (t) this.hooks.emit({ type: 'thought_delta', text: t });
        break;
      }
      case 'tool_call': {
        this.hooks.emit({
          type: 'tool_start',
          id: String(u.toolCallId),
          title: String(u.title ?? u.kind ?? 'tool'),
          kind: u.kind,
          input: u.rawInput,
        });
        const out = textOfContent(u.content);
        if (out || u.status) {
          this.hooks.emit({ type: 'tool_update', id: String(u.toolCallId), status: u.status, output: out ? truncate(out) : undefined });
        }
        break;
      }
      case 'tool_call_update': {
        const out =
          textOfContent(u.content) ||
          (u.rawOutput !== undefined ? truncate(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput, null, 2)) : '');
        this.hooks.emit({
          type: 'tool_update',
          id: String(u.toolCallId),
          status: u.status,
          title: u.title,
          output: out ? truncate(out) : undefined,
        });
        break;
      }
      case 'plan':
        this.hooks.emit({
          type: 'plan',
          entries: (u.entries ?? []).map((e: any) => ({ content: String(e.content ?? ''), status: e.status, priority: e.priority })),
        });
        break;
      case 'available_commands_update':
        this.commands = (u.availableCommands ?? []).map((c: any) => ({
          name: String(c.name),
          description: c.description ? String(c.description) : undefined,
          hint: c.input?.hint,
        }));
        this.hooks.emit({ type: 'commands', commands: this.commands });
        break;
      case 'config_option_update': {
        const list = u.configOptions ?? [];
        const modelOpt = findModelConfigOption(list);
        const effOpt = findEffortConfigOption(list);
        let changed = false;
        if (effOpt) {
          this.earlyEffortConfig = effOpt;
          if (effOpt.id) this.effortConfigId = String(effOpt.id);
          if (effOpt.currentValue) {
            this.currentEffort = String(effOpt.currentValue);
            changed = true;
          }
        }
        if (modelOpt) {
          this.hasModelConfig = true;
          if (modelOpt.id) this.modelConfigId = String(modelOpt.id);
          if (modelOpt.currentValue) {
            const raw = String(modelOpt.currentValue);
            const parsed = parseRawModelAndEffort(raw);
            this.currentRawModel = raw;
            this.currentModel = parsed.baseId;
            if (parsed.effort) this.currentEffort = parsed.effort;
            changed = true;
          }
        }
        if (changed && this.currentModel) {
          this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
        }
        break;
      }
      case 'current_model_update': {
        const raw = String(u.modelId ?? u.currentModelId ?? '').trim();
        if (raw) {
          const parsed = parseRawModelAndEffort(raw);
          this.currentRawModel = raw;
          this.currentModel = parsed.baseId;
          if (parsed.effort) this.currentEffort = parsed.effort;
          this.hooks.onEffectiveModel?.(this.currentModel, this.currentEffort);
        }
        break;
      }
      default:
        break;
    }
  }
}
