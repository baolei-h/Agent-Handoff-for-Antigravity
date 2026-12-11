import { DatabaseSync } from 'node:sqlite';
import { dbPath } from './paths.ts';
import type { SessionRecord, StoredEvent, StreamEvent } from '../shared/types.ts';
import type { TaskRecord } from './task-types.ts';
import type { RunRecord } from '../shared/run-types.ts';

export class Store {
  private db: DatabaseSync;

  constructor(file = dbPath()) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS scheduled_tasks_status ON scheduled_tasks(status);
      CREATE INDEX IF NOT EXISTS scheduled_tasks_session ON scheduled_tasks(session_id, status);
      CREATE TABLE IF NOT EXISTS collaboration_runs (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        json TEXT NOT NULL
      );
    `);
  }

  // ---- sessions ----
  upsertSession(s: SessionRecord): void {
    this.db
      .prepare('INSERT INTO sessions (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
      .run(s.id, JSON.stringify(s), s.updatedAt);
  }

  listSessions(): SessionRecord[] {
    const rows = this.db.prepare('SELECT json FROM sessions ORDER BY updated_at DESC').all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionRecord);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT json FROM sessions WHERE id = ?').get(id) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as SessionRecord) : undefined;
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
  }

  // ---- events (text/thought deltas are coalesced into the previous row) ----
  private lastRow(sessionId: string): { seq: number; type: string; json: string } | undefined {
    return this.db
      .prepare('SELECT seq, type, json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1')
      .get(sessionId) as { seq: number; type: string; json: string } | undefined;
  }

  appendEvent(sessionId: string, ev: StreamEvent): { seq: number; offset?: number } {
    const last = this.lastRow(sessionId);
    if ((ev.type === 'text_delta' || ev.type === 'thought_delta') && last && last.type === ev.type) {
      const prev = JSON.parse(last.json) as { text: string };
      const offset = prev.text.length;
      prev.text += ev.text;
      this.db
        .prepare('UPDATE events SET json = ?, ts = ? WHERE session_id = ? AND seq = ?')
        .run(JSON.stringify({ ...ev, text: prev.text }), Date.now(), sessionId, last.seq);
      return { seq: last.seq, offset };
    }
    const seq = (last?.seq ?? 0) + 1;
    this.db
      .prepare('INSERT INTO events (session_id, seq, ts, type, json) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, seq, Date.now(), ev.type, JSON.stringify(ev));
    return ev.type === 'text_delta' || ev.type === 'thought_delta' ? { seq, offset: 0 } : { seq };
  }

  listEvents(sessionId: string, after = 0): StoredEvent[] {
    const rows = this.db
      .prepare('SELECT seq, ts, json FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC')
      .all(sessionId, after) as { seq: number; ts: number; json: string }[];
    return rows.map((r) => ({ seq: r.seq, ts: r.ts, event: JSON.parse(r.json) as StreamEvent }));
  }

  lastEventSeq(sessionId: string): number {
    return this.lastRow(sessionId)?.seq ?? 0;
  }

  listTaskActivity(sessionId: string, after: number, through: number, limit: number): StoredEvent[] {
    const rows = this.db.prepare(`
      SELECT seq, ts, json FROM events
      WHERE session_id = ? AND seq > ? AND seq <= ?
        AND type IN ('turn_start', 'status', 'tool_start', 'tool_update', 'plan', 'task_progress',
          'approval_request', 'approval_resolved', 'turn_done', 'error')
      ORDER BY seq LIMIT ?
    `).all(sessionId, after, through, limit) as { seq: number; ts: number; json: string }[];
    return rows.map((row) => ({ seq: row.seq, ts: row.ts, event: JSON.parse(row.json) as StreamEvent }));
  }

  saveTask(task: TaskRecord): void {
    this.db.prepare(`
      INSERT INTO scheduled_tasks (id, request_id, session_id, status, json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json
    `).run(task.taskId, task.requestId, task.sessionId, task.status, JSON.stringify(task));
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT json FROM scheduled_tasks WHERE id = ?').get(id) as { json: string } | undefined;
    return row && JSON.parse(row.json) as TaskRecord;
  }

  findTaskByRequest(requestId: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT json FROM scheduled_tasks WHERE request_id = ?').get(requestId) as { json: string } | undefined;
    return row && JSON.parse(row.json) as TaskRecord;
  }

  pendingTasks(sessionId?: string): TaskRecord[] {
    const sql = "SELECT json FROM scheduled_tasks WHERE status IN ('queued', 'running', 'waiting_approval', 'cancelling')";
    const rows = (sessionId
      ? this.db.prepare(`${sql} AND session_id = ? ORDER BY rowid`).all(sessionId)
      : this.db.prepare(`${sql} ORDER BY rowid`).all()) as { json: string }[];
    return rows.map(({ json }) => JSON.parse(json) as TaskRecord);
  }

  recentTasks(before = 0): Array<{ position: number; task: TaskRecord; latestForSession: boolean }> {
    const rows = this.db.prepare(`
      SELECT t.rowid AS position, t.json,
        NOT EXISTS(SELECT 1 FROM scheduled_tasks n WHERE n.session_id = t.session_id AND n.rowid > t.rowid) AS latest
      FROM scheduled_tasks t
      WHERE (? = 0 OR t.rowid < ?)
      ORDER BY t.rowid DESC LIMIT 80
    `).all(before, before) as { position: number; json: string; latest: number }[];
    return rows.map(({ position, json, latest }) => ({ position, task: JSON.parse(json), latestForSession: Boolean(latest) }));
  }

  saveRun(run: RunRecord): void {
    this.db.prepare(`INSERT INTO collaboration_runs (id,request_id,status,json) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,json=excluded.json`)
      .run(run.runId, run.requestId, run.status, JSON.stringify(run));
  }

  findRun(key: string, byRequest = false): RunRecord | undefined {
    const row = this.db.prepare(byRequest ? 'SELECT json FROM collaboration_runs WHERE request_id=?' :
      'SELECT json FROM collaboration_runs WHERE id=?').get(key) as { json: string } | undefined;
    return row && JSON.parse(row.json);
  }

  listRuns(active = false): RunRecord[] {
    const rows = this.db.prepare(active
      ? "SELECT json FROM collaboration_runs WHERE status IN ('running','cancelling') ORDER BY rowid"
      : 'SELECT json FROM collaboration_runs ORDER BY rowid DESC LIMIT 80').all() as { json: string }[];
    return rows.map(({ json }) => JSON.parse(json));
  }

  isLatestTask(task: TaskRecord): boolean {
    const row = this.db.prepare('SELECT id FROM scheduled_tasks WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(task.sessionId) as { id: string } | undefined;
    return row?.id === task.taskId;
  }

  hasTaskSession(sessionId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM scheduled_tasks WHERE session_id=? LIMIT 1').get(sessionId));
  }

  claimScheduler(): void {
    // Simultaneous MCP clients can both start a daemon before daemon.json exists.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.getKv<number>('scheduler_pid', 0);
      if (owner > 0) {
        let alive = true;
        try {
          process.kill(owner, 0);
        } catch (error) {
          alive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
        }
        if (alive) throw new Error('AHA data directory already has an active task scheduler');
      }
      this.setKv('scheduler_pid', process.pid);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseScheduler(): void {
    this.db.prepare('DELETE FROM kv WHERE k = ? AND v = ?').run('scheduler_pid', String(process.pid));
  }

  // ---- kv ----
  getKv<T>(k: string, fallback: T): T {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.v) as T;
    } catch {
      return fallback;
    }
  }

  setKv(k: string, v: unknown): void {
    this.db
      .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, JSON.stringify(v));
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}
