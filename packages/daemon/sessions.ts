import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentDescriptor,
  Bootstrap,
  ModelPrefs,
  PermissionMode,
  PushMessage,
  QueuedPrompt,
  SessionRecord,
  SessionStatus,
  StoredEvent,
  StreamEvent,
  UpdateStatus,
} from '../shared/types.ts';
import type { Store } from './db.ts';
import type { Discovery } from './discovery.ts';
import { listNativeSessions } from './handoff.ts';
import { parseRawModelAndEffort } from './models.ts';
import type { Runner } from './runners/base.ts';

export interface AgentsUpdatedMessage {
  cursor: number;
  type: 'agents_updated';
  agents: AgentDescriptor[];
}

export interface UpdateStatusMessage {
  cursor: number;
  type: 'update_status';
  update: UpdateStatus;
}

export type BusMessage = PushMessage | AgentsUpdatedMessage | UpdateStatusMessage;

export interface CreateSessionInput {
  cwd: string;
  agentId: string;
  modelId?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  title?: string;
  initialPrompt?: string;
  sourceNativeConversationId?: string;
}

export interface ChangeModelInput {
  modelId?: string;
  effort?: string;
  cancelPending?: boolean;
}

export interface ChangeModelResult {
  status: 'applied' | 'queued' | 'cleared';
  session: SessionRecord;
}

export type PromptMode = 'auto' | 'queue' | 'interrupt';

export interface SendPromptResult {
  status: 'sent' | 'queued' | 'interrupted';
  session: SessionRecord;
  queuedPrompt?: QueuedPrompt;
}

const VALID_PERMISSIONS = new Set<PermissionMode>(['ask', 'auto-edit', 'yolo']);
const MAX_RING_SIZE = 500;
const MAX_WORKSPACES = 20;
const MAX_RECENTS_PER_AGENT = 12;
const MAX_QUEUED_PROMPTS = 20;

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function normPathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function defaultTitle(agentName: string, cwd: string, initialPrompt?: string): string {
  const firstLine = (initialPrompt ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (firstLine) return firstLine.length > 64 ? firstLine.slice(0, 64) + ' …' : firstLine;
  return `${agentName} · ${path.basename(cwd) || cwd}`;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export class SessionManager {
  private cursor = 0;
  private ring: BusMessage[] = [];
  private wsSubscribers = new Set<(msg: BusMessage) => void>();
  private pollWaiters = new Set<() => void>();

  private runners = new Map<string, Runner>();
  private startPromises = new Map<string, Promise<Runner>>();
  private runningTurns = new Set<string>();
  private manualCancelSessions = new Set<string>();
  private interruptCancelSessions = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly discovery: Discovery,
  ) {
    // Normalize any sessions left mid-flight from a previous daemon run.
    for (const s of this.store.listSessions()) {
      if (s.status === 'starting' || s.status === 'running' || s.status === 'waiting_approval') {
        this.store.upsertSession({ ...s, status: 'stopped', updatedAt: Date.now() });
      }
    }
  }

  get currentCursor(): number {
    return this.cursor;
  }

  // ---- live event bus ----

  subscribe(fn: (msg: BusMessage) => void): () => void {
    this.wsSubscribers.add(fn);
    return () => {
      this.wsSubscribers.delete(fn);
    };
  }

  private publish(msg: BusMessage): void {
    this.ring.push(msg);
    if (this.ring.length > MAX_RING_SIZE) {
      this.ring.splice(0, this.ring.length - MAX_RING_SIZE);
    }
    for (const fn of this.wsSubscribers) {
      try {
        fn(msg);
      } catch {
        /* ignore subscriber errors */
      }
    }
    this.wakePollers();
  }

  private wakePollers(): void {
    if (!this.pollWaiters.size) return;
    const waiters = [...this.pollWaiters];
    this.pollWaiters.clear();
    for (const w of waiters) {
      try {
        w();
      } catch {
        /* ignore */
      }
    }
  }

  pollEvents(after: number, timeoutMs = 15_000): Promise<{ cursor: number; items: BusMessage[] }> {
    const safeAfter = Number.isFinite(after) && after >= 0 ? Math.floor(after) : 0;
    const safeTimeout = Math.max(0, Math.min(30_000, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 15_000));
    const immediate = this.ring.filter((m) => m.cursor > safeAfter);
    if (immediate.length > 0 || safeTimeout <= 0) {
      return Promise.resolve({ cursor: this.cursor, items: immediate });
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pollWaiters.delete(done);
        resolve({ cursor: this.cursor, items: this.ring.filter((m) => m.cursor > safeAfter) });
      };
      const timer = setTimeout(done, safeTimeout);
      this.pollWaiters.add(done);
    });
  }

  broadcastAgentsUpdated(agents: AgentDescriptor[]): void {
    this.cursor += 1;
    this.publish({ cursor: this.cursor, type: 'agents_updated', agents });
  }

  broadcastUpdateStatus(update: UpdateStatus): void {
    this.cursor += 1;
    this.publish({ cursor: this.cursor, type: 'update_status', update });
  }

  private emitEvent(sessionId: string, event: StreamEvent): void {
    const { seq, offset } = this.store.appendEvent(sessionId, event);
    const ts = Date.now();
    this.cursor += 1;
    this.publish({ cursor: this.cursor, sessionId, seq, ts, event, ...(offset !== undefined ? { offset } : {}) });
  }

  private updateSession(sessionId: string, patch: Partial<SessionRecord>): SessionRecord | undefined {
    const cur = this.store.getSession(sessionId);
    if (!cur) return undefined;
    const next: SessionRecord = { ...cur, ...patch, updatedAt: Date.now() };
    this.store.upsertSession(next);
    this.cursor += 1;
    this.publish({ cursor: this.cursor, sessionId, patch: next });
    return next;
  }

  // ---- workspaces ----

  getWorkspaces(): string[] {
    const saved = this.store.getKv<string[]>('workspaces', []);
    return Array.isArray(saved) ? saved.filter((w) => typeof w === 'string' && w.trim()) : [];
  }

  trackWorkspace(cwd: string): void {
    const resolved = path.resolve(cwd);
    const key = normPathKey(resolved);
    const prev = this.getWorkspaces().filter((w) => normPathKey(w) !== key);
    this.store.setKv('workspaces', [resolved, ...prev].slice(0, MAX_WORKSPACES));
  }

  defaultCwd(): string {
    for (const w of this.getWorkspaces()) {
      if (isExistingDir(w)) return w;
    }
    const cwd = process.cwd();
    if (isExistingDir(cwd)) return cwd;
    return os.homedir();
  }

  // ---- model preferences (favorites & recents) ----

  getModelPrefs(): ModelPrefs {
    const raw = this.store.getKv<Partial<ModelPrefs>>('model_prefs', {});
    const favorites: Record<string, string[]> = {};
    const recents: Record<string, string[]> = {};
    if (raw?.favorites && typeof raw.favorites === 'object') {
      for (const [k, v] of Object.entries(raw.favorites)) {
        if (Array.isArray(v)) favorites[k] = v.filter((x): x is string => typeof x === 'string' && !!x.trim());
      }
    }
    if (raw?.recents && typeof raw.recents === 'object') {
      for (const [k, v] of Object.entries(raw.recents)) {
        if (Array.isArray(v)) recents[k] = v.filter((x): x is string => typeof x === 'string' && !!x.trim());
      }
    }
    return { favorites, recents };
  }

  setFavoriteModel(agentId: string, modelId: string, favorite: boolean): ModelPrefs {
    const aId = agentId.trim();
    const mId = parseRawModelAndEffort(modelId).baseId || modelId.trim();
    if (!aId || !mId || mId === 'default') throw new HttpError(400, 'agentId and valid modelId are required');
    const prefs = this.getModelPrefs();
    const list = (prefs.favorites[aId] ?? []).filter((x) => x !== mId);
    if (favorite) list.unshift(mId);
    prefs.favorites[aId] = list;
    this.store.setKv('model_prefs', prefs);
    return prefs;
  }

  recordRecentModel(agentId: string, modelId: string): ModelPrefs {
    const aId = agentId.trim();
    const mId = parseRawModelAndEffort(modelId).baseId || modelId.trim();
    const prefs = this.getModelPrefs();
    if (!aId || !mId || mId === 'default') return prefs;
    const list = (prefs.recents[aId] ?? []).filter((x) => x !== mId);
    list.unshift(mId);
    prefs.recents[aId] = list.slice(0, MAX_RECENTS_PER_AGENT);
    this.store.setKv('model_prefs', prefs);
    return prefs;
  }

  // ---- drafts ----

  getDrafts(): Record<string, string> {
    const raw = this.store.getKv<Record<string, unknown>>('drafts', {});
    const out: Record<string, string> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof k === 'string' && k && typeof v === 'string' && v.length > 0) {
          out[k] = v;
        }
      }
    }
    return out;
  }

  setDraft(key: string, text: string): void {
    const cleanKey = key.trim();
    if (!cleanKey) throw new HttpError(400, 'Draft key is required');
    const drafts = this.getDrafts();
    if (!text) {
      delete drafts[cleanKey];
    } else {
      drafts[cleanKey] = text.slice(0, 200_000);
    }
    this.store.setKv('drafts', drafts);
  }

  // ---- read APIs ----

  listSessions(): SessionRecord[] {
    return this.store.listSessions();
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.store.getSession(sessionId);
  }

  getSessionEvents(sessionId: string, after = 0): { session: SessionRecord; events: StoredEvent[] } {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const safeAfter = Number.isFinite(after) && after >= 0 ? Math.floor(after) : 0;
    return { session, events: this.store.listEvents(sessionId, safeAfter) };
  }

  async getBootstrap(version: string, update: UpdateStatus): Promise<Bootstrap> {
    const [agents, native] = await Promise.all([this.discovery.list(), listNativeSessions()]);
    return {
      agents,
      sessions: this.listSessions(),
      native,
      workspaces: this.getWorkspaces(),
      defaultCwd: this.defaultCwd(),
      cursor: this.cursor,
      version,
      modelPrefs: this.getModelPrefs(),
      customAgents: this.discovery.listCustomAgentsSanitized(),
      drafts: this.getDrafts(),
      update,
    };
  }

  // ---- runner lifecycle ----

  private startRunner(sessionId: string): Promise<Runner> {
    const existing = this.runners.get(sessionId);
    if (existing?.alive) return Promise.resolve(existing);

    const inflight = this.startPromises.get(sessionId);
    if (inflight) return inflight;

    const p = (async () => {
      const session = this.store.getSession(sessionId);
      if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

      this.updateSession(sessionId, { status: 'starting', lastError: undefined });
      this.emitEvent(sessionId, { type: 'status', status: 'starting' });

      let runner!: Runner;
      runner = this.discovery.createRunner(session.agentId, {
        emit: (ev) => {
          if (!this.store.getSession(sessionId)) return;
          if (ev.type === 'approval_request') {
            this.updateSession(sessionId, { status: 'waiting_approval' });
            this.emitEvent(sessionId, ev);
            return;
          }
          if (ev.type === 'approval_resolved') {
            this.emitEvent(sessionId, ev);
            const cur = this.store.getSession(sessionId);
            if (cur?.status === 'waiting_approval' && this.runningTurns.has(sessionId)) {
              this.updateSession(sessionId, { status: 'running' });
            }
            return;
          }
          this.emitEvent(sessionId, ev);
        },
        onExternalSessionId: (extId) => {
          this.updateSession(sessionId, { externalSessionId: extId });
        },
        onEffectiveModel: (model, effort) => {
          const parsed = parseRawModelAndEffort(model);
          const nextEffort = effort ?? parsed.effort;
          this.updateSession(sessionId, {
            effectiveModel: parsed.baseId || model,
            ...(nextEffort !== undefined ? { effectiveEffort: nextEffort } : {}),
          });
        },
        onExit: (code, stderrTail) => {
          if (this.runners.get(sessionId) !== runner) return;
          this.runners.delete(sessionId);
          const cur = this.store.getSession(sessionId);
          if (!cur) return;
          const failed = code !== 0 && code !== null;
          const nextStatus: SessionStatus = failed ? 'error' : 'stopped';
          const lastError = failed
            ? stderrTail.trim().slice(-400) || `Agent exited with code ${code}`
            : cur.lastError;
          this.updateSession(sessionId, { status: nextStatus, lastError });
          this.emitEvent(sessionId, { type: 'status', status: nextStatus });
        },
      });

      this.runners.set(sessionId, runner);

      try {
        const resolved = this.discovery.resolveModelSelection(session.agentId, session.modelId, session.effort);
        const info = await runner.start({
          cwd: session.cwd,
          modelId: session.modelId,
          rawModelId: resolved.rawModelId,
          effort: resolved.effortValue ?? session.effort,
          effortConfigId: resolved.effortConfigId,
          permissionMode: session.permissionMode,
          resumeId: session.externalSessionId,
        });

        // Session might have been deleted while starting.
        if (!this.store.getSession(sessionId)) {
          runner.dispose();
          this.runners.delete(sessionId);
          throw new HttpError(404, 'Session was deleted while starting');
        }

        const latest = this.store.getSession(sessionId)!;
        const effectiveEffort = info.currentEffort ?? latest.effectiveEffort;
        this.updateSession(sessionId, {
          externalSessionId: info.externalSessionId ?? latest.externalSessionId,
          effectiveModel: info.currentModelId ?? latest.effectiveModel,
          ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
          status: 'ready',
          lastError: undefined,
        });
        this.emitEvent(sessionId, { type: 'status', status: 'ready' });
        if (info.commands.length) {
          this.emitEvent(sessionId, { type: 'commands', commands: info.commands });
        }
        return runner;
      } catch (e) {
        if (this.runners.get(sessionId) === runner) {
          this.runners.delete(sessionId);
        }
        runner.dispose();
        throw e;
      }
    })();

    this.startPromises.set(sessionId, p);
    p.finally(() => {
      if (this.startPromises.get(sessionId) === p) {
        this.startPromises.delete(sessionId);
      }
    }).catch(() => undefined);

    return p;
  }

  // ---- model switching ----

  private async applyModelChange(sessionId: string, modelId: string, effort?: string): Promise<SessionRecord> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

    const resolved = this.discovery.resolveModelSelection(session.agentId, modelId, effort);
    const runner = this.runners.get(sessionId);

    if (runner?.alive) {
      let res: { effectiveModel?: string; effectiveEffort?: string };
      try {
        res = await runner.setModel({
          modelId,
          rawModelId: resolved.rawModelId,
          effort: resolved.effortValue,
          effortConfigId: resolved.effortConfigId,
        });
      } catch (e) {
        throw new HttpError(400, (e as Error).message || String(e));
      }

      const latest = this.store.getSession(sessionId);
      if (!latest) throw new HttpError(404, `Session not found: ${sessionId}`);

      const updated = this.updateSession(sessionId, {
        modelId,
        effort: resolved.effortValue,
        effectiveModel: res.effectiveModel ?? (modelId === 'default' ? latest.effectiveModel : modelId),
        effectiveEffort: res.effectiveEffort ?? resolved.effortValue,
        pendingModelId: undefined,
        pendingEffort: undefined,
      })!;

      if (modelId !== 'default') this.recordRecentModel(session.agentId, modelId);
      const effLabel = updated.effectiveEffort ? ` (${updated.effectiveEffort})` : '';
      this.emitEvent(sessionId, {
        type: 'info',
        message: `Model switched to ${updated.effectiveModel ?? modelId}${effLabel}.`,
      });
      return updated;
    }

    // Runner is stopped / not alive: persist choice for next resume.
    const updated = this.updateSession(sessionId, {
      modelId,
      effort: resolved.effortValue,
      effectiveModel: modelId === 'default' ? undefined : modelId,
      effectiveEffort: resolved.effortValue,
      pendingModelId: undefined,
      pendingEffort: undefined,
    })!;
    if (modelId !== 'default') this.recordRecentModel(session.agentId, modelId);
    const effLabel = resolved.effortValue ? ` (${resolved.effortValue})` : '';
    this.emitEvent(sessionId, {
      type: 'info',
      message: `Model set to ${modelId}${effLabel} (will take effect on next resume).`,
    });
    return updated;
  }

  private async flushPendingModel(sessionId: string): Promise<void> {
    if (this.runningTurns.has(sessionId) || this.startPromises.has(sessionId)) return;
    const latest = this.store.getSession(sessionId);
    if (!latest?.pendingModelId) return;
    const { pendingModelId, pendingEffort } = latest;
    try {
      await this.applyModelChange(sessionId, pendingModelId, pendingEffort);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (this.store.getSession(sessionId)) {
        this.updateSession(sessionId, { pendingModelId: undefined, pendingEffort: undefined });
        this.emitEvent(sessionId, {
          type: 'error',
          message: `Queued model switch to "${pendingModelId}" failed: ${msg}`,
        });
      }
    }
  }

  async changeModel(sessionId: string, opts: ChangeModelInput): Promise<ChangeModelResult> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

    if (opts.cancelPending) {
      const updated = this.updateSession(sessionId, { pendingModelId: undefined, pendingEffort: undefined })!;
      return { status: 'cleared', session: updated };
    }

    const rawInputModel =
      typeof opts.modelId === 'string' && opts.modelId.trim() ? opts.modelId.trim() : session.modelId;
    const parsed = rawInputModel === 'default' ? { baseId: 'default', effort: undefined } : parseRawModelAndEffort(rawInputModel);
    const baseModelId = parsed.baseId || rawInputModel;
    const requestedEffort =
      typeof opts.effort === 'string' && opts.effort.trim() ? opts.effort.trim() : parsed.effort;

    const busy =
      this.runningTurns.has(sessionId) ||
      this.startPromises.has(sessionId) ||
      session.status === 'running' ||
      session.status === 'starting' ||
      session.status === 'waiting_approval';

    if (busy) {
      const resolved = this.discovery.resolveModelSelection(session.agentId, baseModelId, requestedEffort);
      const updated = this.updateSession(sessionId, {
        pendingModelId: baseModelId,
        pendingEffort: resolved.effortValue ?? requestedEffort,
      })!;
      return { status: 'queued', session: updated };
    }

    const updated = await this.applyModelChange(sessionId, baseModelId, requestedEffort);
    return { status: 'applied', session: updated };
  }

  // ---- mutations ----

  updateSessionMeta(sessionId: string, patch: { title?: string; archived?: boolean }): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

    const nextPatch: Partial<SessionRecord> = {};
    if (patch.title !== undefined) {
      const t = typeof patch.title === 'string' ? patch.title.trim() : '';
      if (!t) throw new HttpError(400, 'title cannot be empty');
      nextPatch.title = t.slice(0, 120);
    }
    if (patch.archived !== undefined) {
      nextPatch.archived = Boolean(patch.archived);
    }
    return this.updateSession(sessionId, nextPatch)!;
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (!rawCwd) throw new HttpError(400, 'cwd is required');
    const cwd = path.resolve(rawCwd);
    if (!isExistingDir(cwd)) {
      throw new HttpError(400, `Working directory does not exist or is not a directory: ${cwd}`);
    }

    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
    const def = this.discovery.def(agentId);
    if (!def) throw new HttpError(400, `Unknown agentId: ${agentId}`);
    if (!this.discovery.spec(agentId)) {
      throw new HttpError(400, `Agent "${agentId}" is not installed or not found on PATH.`);
    }

    const permissionMode: PermissionMode =
      input.permissionMode && VALID_PERMISSIONS.has(input.permissionMode)
        ? input.permissionMode
        : def.defaultPermissionMode && VALID_PERMISSIONS.has(def.defaultPermissionMode)
          ? def.defaultPermissionMode
          : 'ask';

    const rawModelId = typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim() : 'default';
    const parsedModel = rawModelId === 'default' ? { baseId: 'default', effort: undefined } : parseRawModelAndEffort(rawModelId);
    const modelId = parsedModel.baseId || rawModelId;
    const effort =
      typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : parsedModel.effort;

    const initialPrompt = typeof input.initialPrompt === 'string' ? input.initialPrompt.trim() : '';
    const title =
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, 120)
        : defaultTitle(def.name, cwd, initialPrompt);

    const now = Date.now();
    const rec: SessionRecord = {
      id: randomUUID(),
      title,
      cwd,
      agentId,
      modelId,
      ...(effort ? { effort } : {}),
      permissionMode,
      status: 'starting',
      createdAt: now,
      updatedAt: now,
      ...(input.sourceNativeConversationId ? { sourceNativeConversationId: input.sourceNativeConversationId } : {}),
    };

    this.store.upsertSession(rec);
    this.trackWorkspace(cwd);
    if (modelId !== 'default') this.recordRecentModel(agentId, modelId);
    this.cursor += 1;
    this.publish({ cursor: this.cursor, sessionId: rec.id, patch: rec });

    if (initialPrompt) {
      void this.sendPrompt(rec.id, initialPrompt);
    } else {
      void this.startRunner(rec.id)
        .then(() => this.flushPendingModel(rec.id))
        .catch((e) => {
          const msg = (e as Error).message || String(e);
          if (this.store.getSession(rec.id)) {
            this.emitEvent(rec.id, { type: 'error', message: msg });
            this.updateSession(rec.id, { status: 'error', lastError: msg });
            this.emitEvent(rec.id, { type: 'status', status: 'error' });
          }
        });
    }

    return rec;
  }

  private isTurnActive(sessionId: string, session: SessionRecord): boolean {
    return (
      this.runningTurns.has(sessionId) ||
      session.status === 'running' ||
      session.status === 'waiting_approval'
    );
  }

  private startTurn(sessionId: string, promptText: string): void {
    this.runningTurns.add(sessionId);
    this.manualCancelSessions.delete(sessionId);
    const turnId = randomUUID();
    this.emitEvent(sessionId, { type: 'turn_start', turnId, text: promptText });

    void (async () => {
      try {
        const runner = await this.startRunner(sessionId);
        if (!this.store.getSession(sessionId)) return;

        this.updateSession(sessionId, { status: 'running', lastError: undefined });
        this.emitEvent(sessionId, { type: 'status', status: 'running' });

        await runner.prompt(promptText);

        if (this.store.getSession(sessionId)) {
          const nextStatus: SessionStatus = runner.alive ? 'ready' : 'stopped';
          this.updateSession(sessionId, { status: nextStatus });
          this.emitEvent(sessionId, { type: 'status', status: nextStatus });
        }
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if (this.store.getSession(sessionId)) {
          this.emitEvent(sessionId, { type: 'error', message: msg });
          this.emitEvent(sessionId, { type: 'turn_done', stopReason: 'error' });
          const r = this.runners.get(sessionId);
          const nextStatus: SessionStatus = r?.alive ? 'ready' : 'error';
          this.updateSession(sessionId, { status: nextStatus, lastError: msg });
          this.emitEvent(sessionId, { type: 'status', status: nextStatus });
        }
      } finally {
        const wasManualCancel = this.manualCancelSessions.delete(sessionId);
        const wasInterruptCancel = this.interruptCancelSessions.delete(sessionId);
        if (wasInterruptCancel && !wasManualCancel) {
          // Allow ACP servers (e.g. codebuddy --acp) to finish tearing down internal abort state after session/cancel.
          await new Promise((r) => setTimeout(r, 750));
        }
        this.runningTurns.delete(sessionId);
        await this.flushPendingModel(sessionId);
        if (!wasManualCancel && !this.manualCancelSessions.has(sessionId) && this.store.getSession(sessionId)) {
          this.flushNextQueuedPrompt(sessionId);
        }
      }
    })();
  }

  private flushNextQueuedPrompt(sessionId: string): void {
    if (this.runningTurns.has(sessionId)) return;
    const latest = this.store.getSession(sessionId);
    if (!latest?.queuedPrompts?.length) return;
    const [next, ...rest] = latest.queuedPrompts;
    this.updateSession(sessionId, { queuedPrompts: rest.length ? rest : undefined });
    this.startTurn(sessionId, next.text);
  }

  async sendPrompt(sessionId: string, text: string, mode: PromptMode = 'auto'): Promise<SendPromptResult> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const promptText = typeof text === 'string' ? text.trim() : '';
    if (!promptText) throw new HttpError(400, 'Prompt text cannot be empty');

    if (!this.isTurnActive(sessionId, session)) {
      this.startTurn(sessionId, promptText);
      return {
        status: 'sent',
        session: this.store.getSession(sessionId) ?? session,
      };
    }

    const curQueue = session.queuedPrompts ?? [];
    if (curQueue.length >= MAX_QUEUED_PROMPTS) {
      throw new HttpError(400, `待发送队列已满（最多 ${MAX_QUEUED_PROMPTS} 条），请先处理或清空队列。`);
    }

    const item: QueuedPrompt = {
      id: randomUUID(),
      text: promptText,
      createdAt: Date.now(),
    };

    if (mode === 'interrupt') {
      const updated = this.updateSession(sessionId, { queuedPrompts: [item, ...curQueue] })!;
      this.manualCancelSessions.delete(sessionId);
      await this.cancel(sessionId, { forInterrupt: true });
      if (!this.runningTurns.has(sessionId)) {
        this.flushNextQueuedPrompt(sessionId);
      }
      return {
        status: 'interrupted',
        session: this.store.getSession(sessionId) ?? updated,
        queuedPrompt: item,
      };
    }

    const updated = this.updateSession(sessionId, { queuedPrompts: [...curQueue, item] })!;
    return {
      status: 'queued',
      session: updated,
      queuedPrompt: item,
    };
  }

  removeQueuedPrompt(sessionId: string, promptId: string): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const curQueue = session.queuedPrompts ?? [];
    const nextQueue = curQueue.filter((q) => q.id !== promptId);
    if (nextQueue.length === curQueue.length) {
      throw new HttpError(404, `Queued prompt not found: ${promptId}`);
    }
    return this.updateSession(sessionId, {
      queuedPrompts: nextQueue.length ? nextQueue : undefined,
    })!;
  }

  clearQueuedPrompts(sessionId: string): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    return this.updateSession(sessionId, { queuedPrompts: undefined })!;
  }

  async sendQueuedPromptNow(sessionId: string, promptId: string): Promise<SendPromptResult> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const curQueue = session.queuedPrompts ?? [];
    const item = curQueue.find((q) => q.id === promptId);
    if (!item) throw new HttpError(404, `Queued prompt not found: ${promptId}`);
    const rest = curQueue.filter((q) => q.id !== promptId);

    if (!this.isTurnActive(sessionId, session)) {
      const updated = this.updateSession(sessionId, { queuedPrompts: rest.length ? rest : undefined })!;
      this.startTurn(sessionId, item.text);
      return {
        status: 'sent',
        session: this.store.getSession(sessionId) ?? updated,
        queuedPrompt: item,
      };
    }

    const updated = this.updateSession(sessionId, { queuedPrompts: [item, ...rest] })!;
    this.manualCancelSessions.delete(sessionId);
    await this.cancel(sessionId, { forInterrupt: true });
    if (!this.runningTurns.has(sessionId)) {
      this.flushNextQueuedPrompt(sessionId);
    }
    return {
      status: 'interrupted',
      session: this.store.getSession(sessionId) ?? updated,
      queuedPrompt: item,
    };
  }

  async cancel(sessionId: string, opts?: { forInterrupt?: boolean }): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (opts?.forInterrupt) {
      this.manualCancelSessions.delete(sessionId);
      this.interruptCancelSessions.add(sessionId);
    } else {
      this.interruptCancelSessions.delete(sessionId);
      this.manualCancelSessions.add(sessionId);
    }
    const runner = this.runners.get(sessionId);
    if (runner?.alive) {
      await runner.cancel();
      this.emitEvent(sessionId, {
        type: 'info',
        message: opts?.forInterrupt ? 'Interrupting current turn for priority message…' : 'Turn cancellation requested.',
      });
    }
  }

  approve(sessionId: string, approvalId: string, optionId: string | null): void {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (!approvalId) throw new HttpError(400, 'approvalId is required');
    const runner = this.runners.get(sessionId);
    if (!runner?.alive) throw new HttpError(409, 'Session runner is not active');
    runner.resolveApproval(approvalId, optionId ?? null);
  }

  deleteSession(sessionId: string): void {
    const runner = this.runners.get(sessionId);
    if (runner) {
      this.runners.delete(sessionId);
      runner.dispose();
    }
    this.startPromises.delete(sessionId);
    this.runningTurns.delete(sessionId);
    this.manualCancelSessions.delete(sessionId);
    this.interruptCancelSessions.delete(sessionId);
    this.store.deleteSession(sessionId);
    const drafts = this.getDrafts();
    if (sessionId in drafts) {
      delete drafts[sessionId];
      this.store.setKv('drafts', drafts);
    }
  }

  disposeAll(): void {
    for (const [id, runner] of this.runners) {
      this.runners.delete(id);
      try {
        runner.dispose();
      } catch {
        /* ignore */
      }
    }
    this.startPromises.clear();
    this.runningTurns.clear();
    this.manualCancelSessions.clear();
    this.interruptCancelSessions.clear();
    this.wakePollers();
  }
}
