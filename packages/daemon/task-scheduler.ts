import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { taskModelSchema, taskTools, type TaskToolName } from '../shared/task-tools.ts';
import type { PermissionMode, StreamEvent } from '../shared/types.ts';
import type { Store } from './db.ts';
import type { Discovery } from './discovery.ts';
import { atomicWriteJson, dataDir } from './paths.ts';
import { HttpError, type SessionManager } from './sessions.ts';
import type { ManagedTask, TaskActivity, TaskMessage, TaskModel, TaskRecord, TaskResult, TaskStatus, TaskSummary } from './task-types.ts';
import { canonicalModel, modelMatches } from '../shared/model-search.ts';

const DEFAULT_TIMEOUT_MS = 300_000;
const RESULT_LIMIT = 65_536;
const RESULT_PAGE = 8192;
const MAX_MESSAGES = 32;
const PROGRESS_LIMIT = 500;
const MAX_AGENT_TYPES = 2;
const PERMISSION_LEVEL: Record<PermissionMode, number> = { ask: 0, 'auto-edit': 1, yolo: 2 };

interface ActiveTask {
  task: TaskRecord;
  approvals: Set<string>;
  result: TaskResult;
  preview: string;
  turn?: {
    error?: string;
    stopReason?: string;
    ended?: boolean;
    interrupt?: Promise<void>;
    progressLine: string;
  };
  stop?: { status: TaskStatus; message: string; processStopped: Promise<void> };
  done?: Promise<void>;
}

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function directory(dir: string): string {
  if (path.isAbsolute(dir)) {
    try {
      const resolved = fs.realpathSync.native(dir);
      if (fs.statSync(resolved).isDirectory()) return resolved;
    } catch {
      // Report the admission error without returning filesystem internals.
    }
  }
  throw new HttpError(400, 'An existing absolute workspace directory is required');
}

function readSettings(): { maxConcurrent: number; workspaceRoots: string[]; settingsError?: string } {
  try {
    const file = path.join(dataDir(), 'task-settings.json');
    if (!fs.existsSync(file)) return { maxConcurrent: 2, workspaceRoots: [] };
    const { maxConcurrent = 2, workspaceRoots = [] } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16 ||
      !Array.isArray(workspaceRoots) || !workspaceRoots.every((root) => typeof root === 'string')) {
      throw new Error('Invalid settings');
    }
    return { maxConcurrent: Math.min(MAX_AGENT_TYPES, maxConcurrent), workspaceRoots: [...new Set<string>(workspaceRoots.map(directory))] };
  } catch {
    return { maxConcurrent: 2, workspaceRoots: [], settingsError: 'Check task-settings.json and restart the AHA daemon' };
  }
}

function fingerprint(operation: string, input: unknown): string {
  return createHash('sha256').update(JSON.stringify([operation, input])).digest('hex');
}

function scopedPrompt(prompt: string, cwd: string, context?: string): string {
  return [
    `Delegated task. Work only within this approved workspace: ${cwd}.`,
    'Keep file and command access inside that workspace. Ask the user through your permission protocol when required. Return a concise final answer.',
    'At meaningful milestones or blockers, when supported, send a brief user-facing update on its own line starting with AHA_PROGRESS: followed by completed work, a blocker, or the next step. Keep it under 450 characters. Do not share hidden reasoning.',
    '',
    prompt,
    ...(context ? ['', 'Task context supplied by the caller:', context] : []),
  ].join('\n');
}

function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1500);
}

type DelegateInput = z.infer<typeof taskTools.aha_delegate.schema>;
type ContinueInput = z.infer<typeof taskTools.aha_task_continue.schema>;
type MessageInput = z.infer<typeof taskTools.aha_task_message.schema>;

export class TaskScheduler {
  private settings = readSettings();
  private readonly active = new Map<string, ActiveTask>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly unsubscribe: () => void;
  private onChange?: () => void;
  private closed = false;

  constructor(private readonly store: Store, private readonly sessions: SessionManager, private readonly discovery: Discovery) {
    for (const task of store.pendingTasks()) {
      if (task.status !== 'queued') {
        task.throughSeq = store.lastEventSeq(task.sessionId);
        this.finish(task, 'interrupted', {
          text: '', truncated: false, error: 'The daemon stopped during execution. Check workspace changes before retrying.',
        });
      }
    }
    this.unsubscribe = sessions.subscribe((message) => {
      if ('sessionId' in message && message.event) {
        const active = this.active.get(message.sessionId);
        if (active) this.onEvent(active, message.seq, message.event);
      }
    });
  }

  start(): void {
    this.drain();
  }

  watchChanges(callback: () => void): void { this.onChange = callback; }

  checkWorkspace(cwd: string): string { return this.authorizeWorkspace(cwd); }

  cancelTask(taskId: string): TaskSummary { return this.cancel(this.get(taskId)); }

  manageSession(sessionId: string, action: string): void {
    if (typeof sessionId !== 'string' || !this.store.hasTaskSession(sessionId)) throw new HttpError(404, 'Task session not found');
    const session = this.sessions.getSession(sessionId);
    if (this.store.pendingTasks(sessionId).length) throw new HttpError(409, 'Cancel the active task before managing this session');
    if (action === 'delete') {
      if (session?.scheduled) this.sessions.deleteSession(sessionId);
      this.store.setKv(`task-session-deleted:${sessionId}`, true);
    } else if (action === 'archive' || action === 'restore') {
      if (session?.scheduled) this.sessions.updateSessionMeta(sessionId, { archived: action === 'archive' });
      else this.store.setKv(`task-session-archived:${sessionId}`, action === 'archive');
    } else throw new HttpError(400, 'Unknown session action');
  }

  list(before = 0): { tasks: ManagedTask[]; nextCursor: number | null; settings: ReturnType<typeof readSettings> } {
    const page = this.store.recentTasks(before);
    const tasks = page.filter(({ task }) => !this.store.getKv(`task-session-deleted:${task.sessionId}`, false))
      .map(({ task, latestForSession }) => ({
      ...task.summary,
      archived: this.sessions.getSession(task.sessionId)?.archived ?? this.store.getKv(`task-session-archived:${task.sessionId}`, false),
      nextModel: latestForSession ? this.getNextModel(task.sessionId) : undefined,
      latestForSession,
    }));
    return { tasks, nextCursor: page.length === 80 ? page.at(-1)!.position : null, settings: this.settings };
  }

  allowWorkspace(input: unknown): ReturnType<typeof readSettings> {
    if (typeof input !== 'string') throw new HttpError(400, 'cwd is required');
    const cwd = directory(input);
    const workspaceRoots = [...new Set([...this.settings.workspaceRoots, cwd])];
    atomicWriteJson(path.join(dataDir(), 'task-settings.json'), { workspaceRoots, maxConcurrent: this.settings.maxConcurrent });
    this.settings = { workspaceRoots, maxConcurrent: this.settings.maxConcurrent };
    return this.settings;
  }

  delegateLocally(input: unknown): TaskSummary {
    return this.delegate(this.parse('aha_delegate', input), true);
  }

  delegateRunNode(input: DelegateInput, local: boolean): TaskSummary {
    return this.delegate(input, local, false);
  }

  continueLocally(input: unknown): TaskSummary {
    return this.continueTask(this.parse('aha_task_continue', input), true);
  }

  messageLocally(input: unknown) {
    return this.message(this.parse('aha_task_message', input), true);
  }

  activityLocally(input: unknown): TaskActivity {
    const { taskId, after = 0, limit = 24 } = this.parse('aha_task_observe', input);
    const task = this.get(taskId);
    const { events, nextCursor, hasMore } = this.activity(task, after, limit);
    return {
      task: task.summary, events, nextCursor, hasMore,
      messages: (task.messages ?? []).map(({ requestId: _request, fingerprint: _hash, mcpPermission: _permission, ...message }) => message),
      preview: this.activeTask(task)?.preview ?? '',
    };
  }

  changeModel(input: unknown): ManagedTask {
    const parsed = taskModelSchema.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'taskId and modelId are required');
    const { taskId, modelId, effort } = parsed.data;
    const task = this.get(taskId);
    const model = this.selectModel(task.summary.agentId, modelId, effort);
    if (!this.store.isLatestTask(task)) throw new HttpError(409, 'Select the latest task in this session to change the model');
    if (task.status === 'queued') {
      Object.assign(task.summary, { ...model, effort: model.effort });
      this.store.saveTask(task);
      this.store.setKv(`task-model:${task.sessionId}`, null);
    } else {
      this.store.setKv(`task-model:${task.sessionId}`, model);
    }
    return { ...task.summary, latestForSession: true, nextModel: this.getNextModel(task.sessionId) };
  }

  private getNextModel(sessionId: string): TaskModel | undefined {
    return this.store.getKv<TaskModel | null>(`task-model:${sessionId}`, null) ?? undefined;
  }

  async call(name: TaskToolName, input: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) throw new HttpError(503, 'The task scheduler is stopping');
    switch (name) {
      case 'aha_list_agents': {
        this.parse(name, input);
        const agents = (await this.discovery.list()).filter((agent) => agent.installed)
          .map(({ id, name: title, protocol, defaultModelId, isCustom, models, launchDefaults }) => ({
            id, name: title, protocol, defaultModelId, isCustom: Boolean(isCustom),
            delegationDefaults: {
              modelId: launchDefaults?.modelId ?? 'default', effort: launchDefaults?.effort,
              permissionMode: this.mcpPermissionFor(id),
            },
            models: models.map(({ id, name, efforts }) => ({ id, name, efforts: efforts?.map((item) => item.value) })),
          }));
        return { agents, ...this.settings, maxDistinctAgentTypes: this.settings.maxConcurrent,
          maxTasksPerAgent: null, overlappingDirectories: 'serialized' };
      }
      case 'aha_delegate':
        return this.delegate(this.parse(name, input));
      case 'aha_task_continue':
        return this.continueTask(this.parse(name, input));
      case 'aha_task_message':
        return this.message(this.parse(name, input));
      case 'aha_task_withdraw': {
        const { taskId, messageId } = this.parse(name, input);
        return this.withdraw(taskId, messageId);
      }
      case 'aha_task_wait': {
        const args = this.parse(name, input);
        return this.wait(args.taskId, args.waitMs ?? 10_000, signal);
      }
      case 'aha_task_result': {
        const args = this.parse(name, input);
        return this.result(this.get(args.taskId), args.offset ?? 0);
      }
      case 'aha_task_observe': {
        const args = this.parse(name, input);
        return this.observe(this.get(args.taskId), args.after ?? 0, args.limit ?? 12);
      }
      case 'aha_task_cancel':
        return this.cancel(this.get(this.parse(name, input).taskId));
      case 'aha_task_status':
        return this.get(this.parse(name, input).taskId).summary;
    }
  }

  private parse<Name extends TaskToolName>(name: Name, input: unknown): z.output<(typeof taskTools)[Name]['schema']> {
    const result = taskTools[name].schema.safeParse(input);
    if (!result.success) {
      throw new HttpError(400, result.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
    }
    return result.data as z.output<(typeof taskTools)[Name]['schema']>;
  }

  private get(taskId: string): TaskRecord {
    const task = this.store.getTask(taskId);
    if (!task) throw new HttpError(404, 'Task not found');
    return task;
  }

  private activeTask(task: TaskRecord): ActiveTask | undefined {
    const active = this.active.get(task.sessionId);
    return active?.task.taskId === task.taskId ? active : undefined;
  }

  private message(input: MessageInput, local = false) {
    const snapshot = this.get(input.taskId);
    const active = this.activeTask(snapshot);
    const task = active?.task ?? snapshot;
    const hash = fingerprint('message', input);
    const messages = task.messages ?? [];
    const previous = messages.find(({ requestId }) => requestId === input.requestId);
    if (previous) {
      if (previous.fingerprint !== hash) throw new HttpError(409, 'requestId is already used for a different message');
      return { task: task.summary, messageId: previous.messageId, status: previous.status };
    }
    if (this.closed || task.result || active?.stop) throw new HttpError(409, 'This task is no longer accepting messages');
    if (!local) this.checkMcpPermission(task.summary.agentId, task.summary.permissionMode);
    if (messages.length >= MAX_MESSAGES) throw new HttpError(409, 'This task has reached its message limit');
    if (input.mode === 'interrupt' && messages.some(({ status }) => status === 'interrupting')) {
      throw new HttpError(409, 'The current turn is already being interrupted. Queue the new message or wait.');
    }
    const turn = active?.turn;
    const interrupt = input.mode === 'interrupt' && turn && !turn.ended;
    const message: TaskMessage = {
      messageId: randomUUID(), requestId: input.requestId, fingerprint: hash,
      text: input.prompt, createdAt: Date.now(), mcpPermission: !local, status: interrupt ? 'interrupting' : 'queued',
    };
    task.messages = input.mode === 'interrupt' ? [message, ...messages] : [...messages, message];
    this.store.saveTask(task);
    if (interrupt) {
      turn.interrupt = this.sessions.cancel(task.sessionId, { forInterrupt: true }).catch((error) => {
        process.stderr.write(`[aha-task] Could not interrupt turn: ${boundedError(error)}\n`);
      });
    }
    return { task: task.summary, messageId: message.messageId, status: message.status };
  }

  private withdraw(taskId: string, messageId: string) {
    const snapshot = this.get(taskId);
    const task = this.activeTask(snapshot)?.task ?? snapshot;
    const message = task.messages?.find((item) => item.messageId === messageId);
    if (!message) throw new HttpError(404, 'Task message not found');
    if (message.status === 'withdrawn') return { messageId, status: message.status };
    if (task.result || task.status === 'cancelling' || message.status !== 'queued') {
      throw new HttpError(409, 'Only queued messages can be withdrawn');
    }
    message.status = 'withdrawn';
    this.store.saveTask(task);
    return { messageId, status: message.status };
  }

  private authorizeWorkspace(input: string): string {
    const cwd = directory(input);
    if (!this.settings.workspaceRoots.some((root) => contains(root, cwd))) {
      throw new HttpError(403, 'Workspace is outside the roots in task-settings.json');
    }
    return cwd;
  }

  private retry(requestId: string, hash: string): TaskSummary | undefined {
    const previous = this.store.findTaskByRequest(requestId);
    if (previous && previous.fingerprint !== hash) throw new HttpError(409, 'requestId is already used for different arguments');
    return previous?.summary;
  }

  private selectModel(agentId: string, modelId = 'default', effort?: string): TaskModel {
    const models = this.discovery.modelsFor(agentId);
    const chosen = canonicalModel(models, modelId, effort);
    if (agentId === 'codebuddy' && chosen.modelId !== 'default' && !models.some((model) => model.id === chosen.modelId)) {
      const matches = models.filter((model) => modelMatches(model, modelId)).map((model) => model.id).slice(0, 6);
      throw new HttpError(400, matches.length ? `Ambiguous model. Choose one: ${matches.join(', ')}` :
        `Unknown CodeBuddy model "${modelId}". Select a model from aha_list_agents.`);
    }
    return chosen;
  }

  private mcpPermissionFor(agentId: string): PermissionMode {
    const defaults = this.discovery.launchDefaults(agentId);
    return defaults?.allowMcpPermissions ? defaults.permissionMode : 'ask';
  }

  checkMcpPermission(agentId: string, permissionMode: PermissionMode): void {
    if (PERMISSION_LEVEL[permissionMode] > PERMISSION_LEVEL[this.mcpPermissionFor(agentId)]) {
      throw new HttpError(403, 'permissionMode exceeds the authorization saved for this Agent. Change the Agent settings or use Ask.');
    }
  }

  resolveLaunch(input: Pick<DelegateInput, 'agentId' | 'modelId' | 'effort' | 'permissionMode'>, local: boolean) {
    const { agentId, modelId, effort } = input;
    const defaults = this.discovery.launchDefaults(agentId);
    const permissionMode = input.permissionMode ?? (local ? defaults?.permissionMode ?? 'ask' : this.mcpPermissionFor(agentId));
    if (!local) this.checkMcpPermission(agentId, permissionMode);
    const model = this.selectModel(agentId, modelId ?? defaults?.modelId, effort ?? (modelId === undefined ? defaults?.effort : undefined));
    return { ...model, permissionMode };
  }

  private delegate(input: DelegateInput, local = false, inheritDefaults = true): TaskSummary {
    const hash = fingerprint('delegate', input);
    const previous = this.retry(input.requestId, hash);
    if (previous) return previous;
    const parent = input.parentTaskId ? this.get(input.parentTaskId) : undefined;
    const sourceSessionId = parent?.summary.sourceSessionId ?? input.sourceSessionId;
    if (!sourceSessionId) throw new HttpError(400, 'sourceSessionId or parentTaskId is required');
    if (parent && input.sourceSessionId && input.sourceSessionId !== sourceSessionId) {
      throw new HttpError(409, 'sourceSessionId differs from the parent task source');
    }
    const cwd = this.authorizeWorkspace(input.cwd);
    if (parent && !contains(parent.summary.cwd, cwd)) throw new HttpError(403, 'The child workspace must be within the parent task workspace');
    if (!this.discovery.spec(input.agentId)) throw new HttpError(400, 'Agent is disabled, unknown or unavailable');
    const launch = this.resolveLaunch(inheritDefaults ? input : {
      ...input, modelId: input.modelId ?? 'default', permissionMode: input.permissionMode ?? 'ask',
    }, local);
    return this.enqueue(input, hash, {
      sessionId: randomUUID(), sourceSessionId, cwd, agentId: input.agentId,
      parentTaskId: parent?.taskId, ...launch, mcpPermission: !local,
    });
  }

  private continueTask(input: ContinueInput, local = false): TaskSummary {
    const task = this.get(input.taskId);
    const hash = fingerprint('continue', input);
    const previous = this.retry(input.requestId, hash);
    if (previous) return previous;
    if (!local) this.checkMcpPermission(task.summary.agentId, task.summary.permissionMode);
    if (!task.result || !this.store.isLatestTask(task) || this.store.pendingTasks(task.sessionId).length) {
      throw new HttpError(409, 'Wait for the session’s current task to finish before continuing');
    }
    if (!this.sessions.getSession(task.sessionId)) throw new HttpError(409, 'The worker session no longer exists');
    const { sessionId, sourceSessionId, parentTaskId, agentId, cwd, modelId, effort, timeoutMs } = task.summary;
    if (this.authorizeWorkspace(cwd) !== cwd) throw new HttpError(403, 'The workspace path has changed');
    const nextModel = this.getNextModel(sessionId);
    const summary = this.enqueue({ ...input, timeoutMs: input.timeoutMs ?? timeoutMs }, hash, {
      sessionId, sourceSessionId, parentTaskId, agentId, cwd, modelId, effort, ...nextModel,
      permissionMode: task.summary.permissionMode, mcpPermission: !local, continuedFromTaskId: task.taskId,
    });
    this.store.setKv(`task-model:${sessionId}`, null);
    return summary;
  }

  private enqueue(input: DelegateInput | ContinueInput, hash: string, session: Pick<TaskSummary,
    'sessionId' | 'sourceSessionId' | 'parentTaskId' | 'continuedFromTaskId' | 'agentId' | 'cwd' | 'modelId' | 'effort' | 'permissionMode' | 'mcpPermission'
  >): TaskSummary {
    const summary: TaskSummary = {
      ...session, taskId: randomUUID(), status: 'queued',
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS, createdAt: Date.now(), pendingApprovals: 0,
    };
    this.store.saveTask({
      taskId: summary.taskId, sessionId: summary.sessionId, requestId: input.requestId, fingerprint: hash,
      status: 'queued', summary, prompt: scopedPrompt(input.prompt, session.cwd, input.context),
    });
    queueMicrotask(() => this.drain());
    return summary;
  }

  private drain(): void {
    if (this.closed) return;
    const activeTypes = new Set([...this.active.values()].map(({ task }) => task.summary.agentId));
    const blocked: string[] = [];
    for (const task of this.store.pendingTasks()) {
      if (task.status !== 'queued') continue;
      const { cwd, agentId } = task.summary;
      if (activeTypes.size >= this.settings.maxConcurrent && !activeTypes.has(agentId)) continue;
      const occupied = [...this.active.values()].map(({ task: current }) => current.summary.cwd);
      if ([...occupied, ...blocked].some((dir) => contains(dir, cwd) || contains(cwd, dir))) {
        blocked.push(cwd);
        continue;
      }
      const active: ActiveTask = { task, approvals: new Set(), result: { text: '', truncated: false }, preview: '' };
      activeTypes.add(agentId);
      this.active.set(task.sessionId, active);
      active.done = this.execute(active).finally(() => {
        this.active.delete(task.sessionId);
        this.drain();
      });
      void active.done.catch((error) => process.stderr.write(`[aha-task] ${boundedError(error)}\n`));
    }
  }

  private async execute(active: ActiveTask): Promise<void> {
    const { task, result } = active;
    const { sessionId, cwd, agentId, modelId, effort, sourceSessionId, timeoutMs } = task.summary;
    task.fromSeq = this.store.lastEventSeq(sessionId);
    task.summary.startedAt = Date.now();
    this.update(task, 'running');
    const timer = setTimeout(() => this.stop(active, 'timed_out', 'Task execution exceeded its timeout'), timeoutMs);
    try {
      if (this.authorizeWorkspace(cwd) !== cwd) throw new HttpError(403, 'The workspace path has changed');
      if (task.summary.mcpPermission) this.checkMcpPermission(agentId, task.summary.permissionMode);
      if (!this.discovery.spec(agentId)) throw new HttpError(400, 'Agent is disabled, unknown or unavailable');
      if (!this.sessions.getSession(sessionId)) {
        if (task.summary.continuedFromTaskId) throw new HttpError(409, 'The worker session no longer exists');
        this.sessions.createSession({
          cwd, agentId, modelId, effort, permissionMode: task.summary.permissionMode, sourceNativeConversationId: sourceSessionId,
          title: `Task · ${agentId} · ${task.taskId.slice(0, 8)}`,
        }, sessionId);
      }
      if (task.summary.continuedFromTaskId) await this.sessions.prepareScheduledModel(sessionId, modelId, effort);
      let prompt = task.prompt!;
      let message: TaskMessage | undefined;
      while (!active.stop) {
        if (message) {
          const nextModel = this.getNextModel(sessionId);
          if (nextModel) {
            // Consume only this selection. Another model can be selected while the change is applying.
            this.store.setKv(`task-model:${sessionId}`, null);
            await this.sessions.prepareScheduledModel(sessionId, nextModel.modelId, nextModel.effort);
            Object.assign(task.summary, { modelId: nextModel.modelId, effort: nextModel.effort });
          }
          if (active.stop) break;
          // Model application can yield to a withdrawal or a new priority message.
          message = task.messages?.find(({ status }) => status === 'queued' || status === 'interrupting');
          if (!message) break;
          if (message.mcpPermission) this.checkMcpPermission(agentId, task.summary.permissionMode);
          message.status = 'sending';
          prompt = scopedPrompt(message.text, cwd);
          this.store.saveTask(task);
          if (result.text && !result.truncated) result.text += '\n\n'.slice(0, RESULT_LIMIT - result.text.length);
          active.preview = '';
        }
        result.stopReason = undefined;
        result.error = undefined;
        active.turn = { progressLine: '' };
        await this.sessions.runScheduledTurn(sessionId, prompt);
        const turn = active.turn;
        turn.ended = true;
        if (turn.interrupt) await turn.interrupt;
        active.turn = undefined;
        const succeeded = !active.stop && !turn.error && (turn.stopReason === 'end_turn' || turn.stopReason === 'success');
        const cancelled = turn.stopReason === 'cancelled' || turn.stopReason === 'canceled';
        if (message) {
          message.status = succeeded ? 'processed' : 'incomplete';
          this.store.saveTask(task);
        }
        result.stopReason = turn.stopReason;
        result.error = turn.error;
        const next = task.messages?.find(({ status }) => status === 'queued' || status === 'interrupting');
        if (!next || (!succeeded && !(turn.interrupt && cancelled && !turn.error))) break;
        message = next;
      }
    } catch (error) {
      result.stopReason = 'error';
      result.error ??= boundedError(error);
    } finally {
      clearTimeout(timer);
    }

    if (active.stop) {
      await active.stop.processStopped;
      this.finish(task, active.stop.status, { ...result, error: active.stop.message });
      return;
    }
    const reason = result.stopReason;
    if (reason === 'cancelled' || reason === 'canceled') {
      this.finish(task, 'cancelled', result);
    } else if (!result.error && (reason === 'end_turn' || reason === 'success')) {
      this.finish(task, 'succeeded', result);
    } else {
      result.error ??= reason ? `Agent stopped with reason: ${reason}` : 'Agent did not report successful turn completion';
      this.finish(task, 'failed', result);
    }
  }

  private onEvent(active: ActiveTask, seq: number, event: StreamEvent): void {
    const { task, result, turn, approvals } = active;
    task.throughSeq = seq;
    if (event.type === 'text_delta' && turn) {
      active.preview = (active.preview + event.text).slice(-RESULT_PAGE);
      const remaining = RESULT_LIMIT - result.text.length;
      result.text += event.text.slice(0, remaining);
      result.truncated ||= event.text.length > remaining;
      const lines = event.text.split('\n');
      lines[0] = turn.progressLine + lines[0];
      turn.progressLine = lines.pop()!.slice(0, PROGRESS_LIMIT);
      for (const line of lines) this.reportProgress(task.sessionId, line);
    } else if (event.type === 'error' && turn) {
      turn.error ??= boundedError(event.message) || 'Agent reported an error';
    } else if (event.type === 'turn_done' && turn) {
      turn.ended = true;
      turn.stopReason = event.stopReason?.slice(0, 160);
      this.reportProgress(task.sessionId, turn.progressLine);
    } else if (event.type === 'approval_request' || event.type === 'approval_resolved') {
      if (event.type === 'approval_request') approvals.add(event.id);
      else approvals.delete(event.id);
      task.summary.pendingApprovals = approvals.size;
      if (!active.stop) this.update(task, approvals.size ? 'waiting_approval' : 'running');
    }
  }

  private reportProgress(sessionId: string, line: string): void {
    const text = /^\s*AHA_PROGRESS:\s*(.+?)\s*$/.exec(line)?.[1];
    if (text) this.sessions.reportTaskProgress(sessionId, text.slice(0, 450));
  }

  private update(task: TaskRecord, status: TaskStatus): void {
    task.status = status;
    task.summary.status = status;
    this.store.saveTask(task);
    for (const done of this.waiters.get(task.taskId) ?? []) done();
    this.onChange?.();
  }

  private finish(task: TaskRecord, status: TaskStatus, result: TaskResult): void {
    if (task.summary.startedAt !== undefined) {
      const session = this.sessions.getSession(task.sessionId);
      task.summary.effectiveModel = session?.effectiveModel;
      task.summary.effectiveEffort = session?.effectiveEffort;
    }
    task.throughSeq ??= task.fromSeq === undefined ? undefined : this.store.lastEventSeq(task.sessionId);
    task.result = result;
    task.prompt = undefined;
    for (const message of task.messages ?? []) {
      if (message.status === 'queued' || message.status === 'interrupting') message.status = 'not_sent';
      if (message.status === 'sending') message.status = 'incomplete';
    }
    task.summary.finishedAt = Date.now();
    task.summary.pendingApprovals = 0;
    this.update(task, status);
  }

  private stop(active: ActiveTask, status: TaskStatus, message: string): void {
    if (active.stop) return;
    const processStopped = this.sessions.stopScheduledTurn(active.task.sessionId);
    active.stop = { status, message, processStopped };
    this.update(active.task, 'cancelling');
  }

  private cancel(task: TaskRecord): TaskSummary {
    const active = this.active.get(task.sessionId);
    if (task.status === 'queued') {
      this.finish(task, 'cancelled', { text: '', truncated: false, error: 'Cancelled before starting' });
      queueMicrotask(() => this.drain());
    } else if (active?.task.taskId === task.taskId && !task.result) {
      this.stop(active, 'cancelled', 'Cancelled by the caller');
      return active.task.summary;
    }
    return task.summary;
  }

  cancelSession(sessionId: string): void {
    for (const task of this.store.pendingTasks(sessionId)) this.cancel(task);
  }

  private async wait(taskId: string, ms: number, signal?: AbortSignal): Promise<TaskSummary> {
    const task = this.get(taskId);
    if (task.result || task.status === 'waiting_approval' || !ms || signal?.aborted) return task.summary;
    const waiters = this.waiters.get(taskId) ?? new Set<() => void>();
    this.waiters.set(taskId, waiters);
    await new Promise<void>((resolve) => {
      const done = () => {
        const latest = this.get(taskId);
        if (latest.result || latest.status === 'waiting_approval') release();
      };
      const release = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', release);
        waiters.delete(done);
        if (!waiters.size) this.waiters.delete(taskId);
        resolve();
      };
      const timer = setTimeout(release, ms);
      signal?.addEventListener('abort', release, { once: true });
      waiters.add(done);
    });
    return this.get(taskId).summary;
  }

  private result(task: TaskRecord, offset: number): unknown {
    if (!task.result) return { task: task.summary, result: null };
    const { text, ...details } = task.result;
    const page = text.slice(offset, offset + RESULT_PAGE);
    const end = offset + page.length;
    return { task: task.summary, result: { ...details, text: page, nextOffset: end < text.length ? end : null } };
  }

  private activity(task: TaskRecord, after: number, limit: number) {
    const through = this.activeTask(task)?.task.throughSeq ?? task.throughSeq;
    const rows = task.fromSeq !== undefined && through !== undefined
      ? this.store.listTaskActivity(task.sessionId, Math.max(task.fromSeq, after), through, limit + 1)
      : [];
    const events = rows.slice(0, limit);
    return { events, nextCursor: events.at(-1)?.seq ?? after, hasMore: rows.length > limit };
  }

  private observe(task: TaskRecord, after: number, limit: number): unknown {
    const { events, ...page } = this.activity(task, after, limit);
    const pendingMessages = (task.messages ?? []).filter(({ status }) =>
      status === 'queued' || status === 'interrupting' || status === 'sending').length;
    return { ...page, task: task.summary, pendingMessages, events: events.map(({ seq, ts, event }) => ({
      seq, ts, type: event.type,
      ...(event.type === 'status' ? { status: event.status } : {}),
      ...(event.type === 'task_progress' ? { text: event.text } : {}),
      ...(event.type === 'plan' ? { entries: event.entries.slice(0, 6).map(({ content, status }) =>
        ({ content: content.slice(0, 200), status })) } : {}),
      ...(event.type === 'tool_start' || event.type === 'tool_update' ?
        { id: event.id, status: event.type === 'tool_start' ? 'started' : event.status } : {}),
      ...(event.type === 'turn_done' ? { stopReason: event.stopReason } : {}),
    })) };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const active of this.active.values()) this.stop(active, 'interrupted', 'Daemon shut down during execution');
    await Promise.allSettled([...this.active.values()].map(({ done }) => done));
    this.unsubscribe();
  }
}
