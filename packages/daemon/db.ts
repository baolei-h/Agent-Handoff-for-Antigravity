import { DatabaseSync } from 'node:sqlite';
import { dbPath } from './paths.ts';
import type { SessionRecord, StoredEvent, StreamEvent } from '../shared/types.ts';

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
