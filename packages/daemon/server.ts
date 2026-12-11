import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { Store } from './db.ts';
import type { Discovery } from './discovery.ts';
import { buildBrief, listNativeSessions } from './handoff.ts';
import { atomicWriteJson, daemonInfoPath, readJson } from './paths.ts';
import { HttpError, type SessionManager } from './sessions.ts';
import type { Updater } from './updater.ts';
import { browseDir, gitDiff, gitStatus, listDir, makeDir, readFileContent } from './workspace.ts';
import { APP_VERSION } from '../shared/types.ts';
import { isTaskTool } from '../shared/task-tools.ts';
import type { TaskScheduler } from './task-scheduler.ts';
import { Collaboration } from './collaboration.ts';
import { isRunTool } from '../shared/run-types.ts';

export const DAEMON_VERSION = APP_VERSION;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  wsToken?: string;
  startedAt: number;
  version: string;
}

export interface DaemonServerHandle {
  info: DaemonInfo;
  close(): Promise<void>;
}

function timingSafeMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function bearerTokenFromHeader(header: string | undefined): string {
  if (!header) return '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export async function startDaemonServer(deps: {
  store: Store;
  discovery: Discovery;
  sessions: SessionManager;
  updater: Updater;
  tasks: TaskScheduler;
  port?: number;
}): Promise<DaemonServerHandle> {
  const { store, discovery, sessions, updater, tasks } = deps;
  const collaboration = new Collaboration(store, tasks);
  const token = crypto.randomBytes(32).toString('hex');
  const wsToken = crypto.randomBytes(32).toString('hex');
  const desiredPort = deps.port ?? (process.env.AHA_PORT ? Number(process.env.AHA_PORT) : 0);

  const onProbeDone = () => {
    void discovery.list().then((agents) => sessions.broadcastAgentsUpdated(agents));
  };

  let listenPort = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, pid: process.pid, port: listenPort, version: DAEMON_VERSION });
        return;
      }

      const provided = bearerTokenFromHeader(req.headers.authorization);
      if (!provided || !timingSafeMatch(provided, token)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (method === 'GET' && pathname === '/api/tasks') {
        const before = Number(url.searchParams.get('before') ?? 0);
        if (!Number.isSafeInteger(before) || before < 0) throw new HttpError(400, 'Invalid task cursor');
        sendJson(res, 200, tasks.list(before));
        return;
      }
      if (method === 'GET' && pathname === '/api/runs') {
        sendJson(res, 200, { runs: collaboration.list() });
        return;
      }
      const runTool = pathname.match(/^\/api\/runs\/([a-z_]+)$/)?.[1];
      if (method === 'POST' && runTool && isRunTool(runTool)) {
        sendJson(res, 200, await collaboration.call(runTool, await readJsonBody(req)));
        return;
      }
      if (method === 'POST' && (pathname === '/api/runs/start' || pathname === '/api/runs/retry')) {
        const name = pathname.endsWith('/start') ? 'aha_run_start' : 'aha_run_retry';
        sendJson(res, 200, await collaboration.call(name, await readJsonBody(req), true));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/session') {
        const payload = await readJsonBody(req);
        tasks.manageSession(payload?.sessionId, payload?.action);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/delegate') {
        sendJson(res, 200, tasks.delegateLocally(await readJsonBody(req)));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/continue') {
        sendJson(res, 200, tasks.continueLocally(await readJsonBody(req)));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/message') {
        sendJson(res, 200, tasks.messageLocally(await readJsonBody(req)));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/activity') {
        sendJson(res, 200, tasks.activityLocally(await readJsonBody(req)));
        return;
      }
      if (method === 'PATCH' && pathname === '/api/tasks/model') {
        sendJson(res, 200, tasks.changeModel(await readJsonBody(req)));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/workspace') {
        sendJson(res, 200, tasks.allowWorkspace((await readJsonBody(req))?.cwd));
        return;
      }
      const tool = pathname.match(/^\/api\/tasks\/([a-z_]+)$/)?.[1];
      if (method === 'POST' && tool && isTaskTool(tool)) {
        const disconnect = new AbortController();
        res.once('close', () => disconnect.abort());
        const result = await tasks.call(tool, await readJsonBody(req), disconnect.signal);
        if (!disconnect.signal.aborted) sendJson(res, 200, result);
        return;
      }

      // ---- bootstrap & agents ----
      if (method === 'GET' && pathname === '/api/bootstrap') {
        sendJson(res, 200, await sessions.getBootstrap(DAEMON_VERSION, updater.getStatus()));
        return;
      }

      // ---- auto-update ----
      if (method === 'GET' && pathname === '/api/update/status') {
        sendJson(res, 200, { update: updater.getStatus() });
        return;
      }

      if (method === 'POST' && pathname === '/api/update/check') {
        const update = await updater.check(true);
        sendJson(res, 200, { update });
        return;
      }

      if (method === 'POST' && pathname === '/api/update/prefs') {
        const body = await readJsonBody(req);
        if (typeof body?.autoCheck !== 'boolean') {
          throw new HttpError(400, 'autoCheck boolean is required');
        }
        const update = updater.setPrefs({ autoCheck: body.autoCheck });
        sendJson(res, 200, { update });
        return;
      }

      if (method === 'POST' && pathname === '/api/update/apply') {
        const result = await updater.applyUpdate();
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/agents') {
        sendJson(res, 200, { agents: await discovery.list() });
        return;
      }
      const launchDefaultsAgent = pathname.match(/^\/api\/agents\/([^/]+)\/launch-defaults$/)?.[1];
      if (method === 'PUT' && launchDefaultsAgent) {
        discovery.saveLaunchDefaults(decodeSegment(launchDefaultsAgent), await readJsonBody(req));
        const agents = await discovery.list();
        sessions.broadcastAgentsUpdated(agents);
        sendJson(res, 200, { agents });
        return;
      }

      const probeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/probe$/);
      if (method === 'POST' && probeMatch) {
        const id = decodeSegment(probeMatch[1]);
        if (id === 'all') {
          discovery.probeAll(true, onProbeDone);
          onProbeDone();
        } else {
          const def = discovery.def(id);
          if (!def) throw new HttpError(404, `Unknown agent: ${id}`);
          if (def.protocol === 'acp') discovery.probe(id, true, onProbeDone);
          else onProbeDone();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---- custom ACP agents ----
      if (method === 'POST' && pathname === '/api/custom-agents/test') {
        const body = await readJsonBody(req);
        const result = await discovery.testCustomAgent(body ?? {});
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/custom-agents') {
        sendJson(res, 200, { customAgents: discovery.listCustomAgentsSanitized() });
        return;
      }

      if (method === 'POST' && pathname === '/api/custom-agents') {
        const body = await readJsonBody(req);
        const customAgent = discovery.saveCustomAgent(body ?? {});
        if (customAgent.enabled !== false && discovery.spec(customAgent.id)) {
          discovery.probe(customAgent.id, true, onProbeDone);
        }
        const agents = await discovery.list();
        sessions.broadcastAgentsUpdated(agents);
        sendJson(res, 200, { customAgent, agents });
        return;
      }

      const customAgentDeleteMatch = pathname.match(/^\/api\/custom-agents\/([^/]+)$/);
      if (method === 'DELETE' && customAgentDeleteMatch) {
        const id = decodeSegment(customAgentDeleteMatch[1]);
        discovery.deleteCustomAgent(id);
        const agents = await discovery.list();
        sessions.broadcastAgentsUpdated(agents);
        sendJson(res, 200, { ok: true, agents });
        return;
      }

      // ---- model preferences & drafts ----
      if (method === 'POST' && pathname === '/api/model-prefs/favorite') {
        const body = await readJsonBody(req);
        const agentId = typeof body?.agentId === 'string' ? body.agentId : '';
        const modelId = typeof body?.modelId === 'string' ? body.modelId : '';
        const favorite = Boolean(body?.favorite);
        const modelPrefs = sessions.setFavoriteModel(agentId, modelId, favorite);
        sendJson(res, 200, { modelPrefs });
        return;
      }

      if (method === 'POST' && pathname === '/api/model-prefs/recent') {
        const body = await readJsonBody(req);
        const agentId = typeof body?.agentId === 'string' ? body.agentId : '';
        const modelId = typeof body?.modelId === 'string' ? body.modelId : '';
        if (!agentId.trim() || !modelId.trim()) throw new HttpError(400, 'agentId and modelId are required');
        const modelPrefs = sessions.recordRecentModel(agentId, modelId);
        sendJson(res, 200, { modelPrefs });
        return;
      }

      if (method === 'GET' && pathname === '/api/drafts') {
        sendJson(res, 200, { drafts: sessions.getDrafts() });
        return;
      }

      if (method === 'PUT' && pathname === '/api/drafts') {
        const body = await readJsonBody(req);
        const key = typeof body?.key === 'string' ? body.key : '';
        const text = typeof body?.text === 'string' ? body.text : '';
        sessions.setDraft(key, text);
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---- sessions ----
      if (method === 'POST' && pathname === '/api/attachments') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { attachment: sessions.attachments.begin(body ?? {}) });
        return;
      }

      const attachmentMatch = pathname.match(/^\/api\/attachments\/([^/]+)(?:\/(chunks|complete|preview))?$/);
      if (attachmentMatch) {
        const id = decodeSegment(attachmentMatch[1]);
        const action = attachmentMatch[2];
        if (method === 'PUT' && action === 'chunks') {
          const body = await readJsonBody(req);
          sendJson(res, 200, sessions.attachments.append(id, body?.offset, body?.data));
          return;
        }
        if (method === 'POST' && action === 'complete') {
          const body = await readJsonBody(req);
          sendJson(res, 200, { attachment: sessions.attachments.complete(id, body?.preview) });
          return;
        }
        if (method === 'GET' && action === 'preview') {
          sendJson(res, 200, sessions.attachments.preview(id));
          return;
        }
        if (method === 'GET' && !action) {
          sendJson(res, 200, sessions.attachments.read(id, Number(url.searchParams.get('offset') ?? '0')));
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/attachment-drafts') {
        sendJson(res, 200, { attachments: sessions.getAttachmentDraft(url.searchParams.get('key') ?? '') });
        return;
      }
      if (method === 'PUT' && pathname === '/api/attachment-drafts') {
        const body = await readJsonBody(req);
        if (typeof body?.key !== 'string') throw new HttpError(400, '草稿标识无效');
        sendJson(res, 200, { attachments: sessions.setAttachmentDraft(body.key, body.attachmentIds) });
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        sendJson(res, 200, { sessions: sessions.listSessions() });
        return;
      }

      if (method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const session = sessions.createSession(body ?? {});
        sendJson(res, 200, { session });
        return;
      }

      const sessEventsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
      if (method === 'GET' && sessEventsMatch) {
        const id = decodeSegment(sessEventsMatch[1]);
        const after = Number(url.searchParams.get('after') ?? '0');
        sendJson(res, 200, sessions.getSessionEvents(id, after));
        return;
      }

      const sessPromptMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
      if (method === 'POST' && sessPromptMatch) {
        const id = decodeSegment(sessPromptMatch[1]);
        const body = await readJsonBody(req);
        const mode =
          body?.mode === 'queue' || body?.mode === 'interrupt'
            ? body.mode
            : 'auto';
        const result = await sessions.sendPrompt(id, body?.text, mode, body?.attachmentIds);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const sessQueueClearMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/queue$/);
      if (method === 'DELETE' && sessQueueClearMatch) {
        const id = decodeSegment(sessQueueClearMatch[1]);
        const session = sessions.clearQueuedPrompts(id);
        sendJson(res, 200, { ok: true, session });
        return;
      }

      const sessQueueSendNowMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)\/send-now$/);
      if (method === 'POST' && sessQueueSendNowMatch) {
        const id = decodeSegment(sessQueueSendNowMatch[1]);
        const promptId = decodeSegment(sessQueueSendNowMatch[2]);
        const result = await sessions.sendQueuedPromptNow(id, promptId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const sessQueueItemMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/);
      if (method === 'DELETE' && sessQueueItemMatch) {
        const id = decodeSegment(sessQueueItemMatch[1]);
        const promptId = decodeSegment(sessQueueItemMatch[2]);
        const session = sessions.removeQueuedPrompt(id, promptId);
        sendJson(res, 200, { ok: true, session });
        return;
      }

      const sessModelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/model$/);
      if (method === 'POST' && sessModelMatch) {
        const id = decodeSegment(sessModelMatch[1]);
        const body = await readJsonBody(req);
        const result = await sessions.changeModel(id, {
          modelId: typeof body?.modelId === 'string' ? body.modelId : undefined,
          effort: typeof body?.effort === 'string' ? body.effort : undefined,
          cancelPending: Boolean(body?.cancelPending),
        });
        sendJson(res, 200, result);
        return;
      }

      const sessCancelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
      if (method === 'POST' && sessCancelMatch) {
        const id = decodeSegment(sessCancelMatch[1]);
        if (sessions.getSession(id)?.scheduled) tasks.cancelSession(id);
        else await sessions.cancel(id);
        sendJson(res, 200, { ok: true });
        return;
      }

      const sessApproveMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/approve$/);
      if (method === 'POST' && sessApproveMatch) {
        const id = decodeSegment(sessApproveMatch[1]);
        const body = await readJsonBody(req);
        const approvalId = typeof body?.approvalId === 'string' ? body.approvalId : String(body?.approvalId ?? '');
        const optionId = body?.optionId === null || body?.optionId === undefined ? null : String(body.optionId);
        sessions.approve(id, approvalId, optionId);
        sendJson(res, 200, { ok: true });
        return;
      }

      const sessReleaseMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/release$/);
      if (method === 'POST' && sessReleaseMatch) {
        const id = decodeSegment(sessReleaseMatch[1]);
        const result = sessions.releaseSession(id, { reason: 'manual' });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/processes/release-idle') {
        const result = sessions.releaseIdleSessions({ minIdleMs: 0, reason: 'manual' });
        sendJson(res, 200, { ok: true, ...result, sessions: sessions.listSessions() });
        return;
      }

      if (method === 'GET' && pathname === '/api/settings/process') {
        sendJson(res, 200, {
          processSettings: sessions.getProcessSettings(),
          activeRunnerCount: sessions.getActiveRunnerCount(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/process') {
        const body = await readJsonBody(req);
        const processSettings = sessions.setProcessSettings(body ?? {});
        sendJson(res, 200, {
          processSettings,
          activeRunnerCount: sessions.getActiveRunnerCount(),
        });
        return;
      }

      const sessIdMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === 'PATCH' && sessIdMatch) {
        const id = decodeSegment(sessIdMatch[1]);
        const body = await readJsonBody(req);
        const session = sessions.updateSessionMeta(id, {
          ...(body?.title !== undefined ? { title: body.title } : {}),
          ...(body?.archived !== undefined ? { archived: body.archived } : {}),
        });
        sendJson(res, 200, { session });
        return;
      }

      if (method === 'DELETE' && sessIdMatch) {
        const id = decodeSegment(sessIdMatch[1]);
        sessions.deleteSession(id);
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---- native Antigravity handoff ----
      if (method === 'GET' && pathname === '/api/native') {
        sendJson(res, 200, { native: await listNativeSessions() });
        return;
      }

      if (method === 'POST' && pathname === '/api/native/brief') {
        const body = await readJsonBody(req);
        const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!conversationId) throw new HttpError(400, 'conversationId is required');
        const cwd = typeof body?.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
        const recent = typeof body?.recent === 'number' && Number.isFinite(body.recent) ? Math.max(1, Math.min(40, body.recent)) : 8;
        const brief = await buildBrief(conversationId, cwd, recent);
        sendJson(res, 200, brief);
        return;
      }

      // ---- workspace filesystem & git ----
      if (method === 'GET' && pathname === '/api/fs/browse') {
        const dirPath = url.searchParams.get('path') || undefined;
        sendJson(res, 200, browseDir(dirPath, sessions.getWorkspaces()));
        return;
      }

      if (method === 'POST' && pathname === '/api/fs/mkdir') {
        const body = await readJsonBody(req);
        const parentPath = typeof body?.parentPath === 'string' ? body.parentPath : '';
        const name = typeof body?.name === 'string' ? body.name : '';
        const created = makeDir(parentPath, name);
        sendJson(res, 200, { path: created });
        return;
      }

      if (method === 'GET' && pathname === '/api/fs/list') {
        const cwd = url.searchParams.get('cwd') || '';
        const rel = url.searchParams.get('rel') || '';
        if (!cwd) throw new HttpError(400, 'cwd is required');
        sendJson(res, 200, { nodes: listDir(cwd, rel) });
        return;
      }

      if (method === 'GET' && pathname === '/api/fs/file') {
        const cwd = url.searchParams.get('cwd') || '';
        const rel = url.searchParams.get('rel') || '';
        if (!cwd || !rel) throw new HttpError(400, 'cwd and rel are required');
        sendJson(res, 200, readFileContent(cwd, rel));
        return;
      }

      if (method === 'GET' && pathname === '/api/git/status') {
        const cwd = url.searchParams.get('cwd') || '';
        if (!cwd) throw new HttpError(400, 'cwd is required');
        sendJson(res, 200, await gitStatus(cwd));
        return;
      }

      if (method === 'GET' && pathname === '/api/git/diff') {
        const cwd = url.searchParams.get('cwd') || '';
        const rel = url.searchParams.get('rel') || '';
        if (!cwd || !rel) throw new HttpError(400, 'cwd and rel are required');
        sendJson(res, 200, { diff: await gitDiff(cwd, rel) });
        return;
      }

      // ---- long-poll event feed ----
      if (method === 'GET' && pathname === '/api/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        const timeoutMs = Number(url.searchParams.get('timeoutMs') ?? '15000');
        sendJson(res, 200, await sessions.pollEvents(after, timeoutMs));
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (e) {
      if (e instanceof HttpError) {
        sendJson(res, e.statusCode, { error: e.message });
        return;
      }
      const statusCode = (e as { statusCode?: unknown })?.statusCode;
      if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 600) {
        sendJson(res, statusCode, { error: (e as Error)?.message || String(e) });
        return;
      }
      const msg = (e as Error)?.message || String(e);
      const code = (e as NodeJS.ErrnoException)?.code;
      const status =
        code === 'ENOENT'
          ? 404
          : code === 'EEXIST'
            ? 409
            : /escapes the workspace|invalid folder name|is required|is too long|does not exist/i.test(msg)
              ? 400
              : 500;
      sendJson(res, status, { error: msg });
    }
  });

  // ---- WebSocket server at /ws?token=<token> ----
  const wss = new WebSocketServer({ noServer: true });
  const unsubscribers = new Map<WebSocket, () => void>();

  wss.on('connection', (ws) => {
    const unsub = sessions.subscribe((msg) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          /* ignore */
        }
      }
    });
    unsubscribers.set(ws, unsub);
    const cleanup = () => {
      const fn = unsubscribers.get(ws);
      if (fn) {
        unsubscribers.delete(ws);
        fn();
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const qToken = url.searchParams.get('token') || bearerTokenFromHeader(req.headers.authorization);
      if (!qToken || (!timingSafeMatch(qToken, wsToken) && !timingSafeMatch(qToken, token))) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      socket.destroy();
    }
  });

  const pingTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          /* ignore */
        }
      }
    }
  }, 25_000);
  pingTimer.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(desiredPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  listenPort = addr.port;

  const info: DaemonInfo = {
    pid: process.pid,
    port: listenPort,
    token,
    wsToken,
    startedAt: Date.now(),
    version: DAEMON_VERSION,
  };
  atomicWriteJson(daemonInfoPath(), info);
  collaboration.schedule();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    updater.dispose();
    for (const [ws, unsub] of unsubscribers) {
      unsub();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    unsubscribers.clear();
    collaboration.close();
    await tasks.close();
    await sessions.disposeAll();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
    store.releaseScheduler();
    store.close();
    try {
      const current = readJson<DaemonInfo | null>(daemonInfoPath(), null);
      if (current && current.pid === process.pid) {
        fs.unlinkSync(daemonInfoPath());
      }
    } catch {
      /* ignore */
    }
  };

  return { info, close };
}
