// Durable factory state in SQLite (node:sqlite). One Store per process; a CLI
// process and the server may open the same file concurrently, so the database
// runs in WAL mode with a busy timeout and every multi-statement write is an
// IMMEDIATE transaction.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  FactoryEvent, Metrics, OrderStatus, RunOutcome, StationRun, WorkOrder,
} from './types.ts';

type Row = Record<string, unknown>;

/** The engine that currently owns a database (see `Store.claimEngine`). */
export interface EngineLock { pid: number; token: string; claimedAt: number; heartbeatAt: number }

const TERMINAL: ReadonlySet<string> = new Set(['shipped', 'failed', 'cancelled']);
const STATUSES: ReadonlySet<string> = new Set([
  'queued', 'running', 'awaiting_human', 'shipped', 'failed', 'cancelled',
]);
const OUTCOMES: ReadonlySet<string> = new Set(['pass', 'fail', 'error', 'cancelled']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS counters (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id           TEXT PRIMARY KEY,
  seq          INTEGER NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  request      TEXT NOT NULL,
  status       TEXT NOT NULL,
  station      TEXT,
  rework_count INTEGER NOT NULL DEFAULT 0,
  feedback     TEXT,
  branch       TEXT NOT NULL,
  workspace    TEXT,
  commit_sha   TEXT,
  base_sha     TEXT,
  error        TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    TEXT NOT NULL REFERENCES orders(id),
  station     TEXT NOT NULL,
  attempt     INTEGER NOT NULL,
  outcome     TEXT,
  summary     TEXT,
  output      TEXT,
  cost_usd    REAL NOT NULL DEFAULT 0,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_order ON runs(order_id, station);
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  order_id TEXT,
  type     TEXT NOT NULL,
  data     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_order ON events(order_id, id);
CREATE TABLE IF NOT EXISTS engine_lock (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  pid          INTEGER NOT NULL,
  token        TEXT NOT NULL,
  claimed_at   INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
`;

// costUsd is derived from the order's runs so it can never drift or be
// double-counted, whoever records the cost.
const ORDER_SELECT = `
SELECT o.*, (SELECT COALESCE(SUM(r.cost_usd), 0) FROM runs r WHERE r.order_id = o.id) AS cost_usd
FROM orders o`;

// WorkOrder field -> column, for the fields updateOrder may change.
const PATCHABLE: Record<string, string> = {
  title: 'title',
  request: 'request',
  status: 'status',
  station: 'station',
  reworkCount: 'rework_count',
  feedback: 'feedback',
  branch: 'branch',
  workspace: 'workspace',
  commit: 'commit_sha',
  baseSha: 'base_sha',
  error: 'error',
  updatedAt: 'updated_at',
  finishedAt: 'finished_at',
};

function num(v: unknown): number {
  return typeof v === 'bigint' ? Number(v) : (v as number);
}
function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}
function numOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : num(v);
}

// SQLite text stops at a NUL byte when read back, which would silently drop
// the rest of a gate log or request; replace NULs before storing.
function clean(text: string): string {
  return text.includes('\u0000') ? text.replaceAll('\u0000', '\uFFFD') : text;
}

function toOrder(r: Row): WorkOrder {
  return {
    id: String(r.id),
    title: String(r.title),
    request: String(r.request),
    status: r.status as OrderStatus,
    station: strOrNull(r.station),
    reworkCount: num(r.rework_count),
    feedback: strOrNull(r.feedback),
    branch: String(r.branch),
    workspace: strOrNull(r.workspace),
    commit: strOrNull(r.commit_sha),
    baseSha: strOrNull(r.base_sha),
    error: strOrNull(r.error),
    costUsd: num(r.cost_usd) || 0,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    finishedAt: numOrNull(r.finished_at),
  };
}

function toRun(r: Row): StationRun {
  return {
    id: num(r.id),
    orderId: String(r.order_id),
    station: String(r.station),
    attempt: num(r.attempt),
    outcome: (strOrNull(r.outcome) as RunOutcome | null),
    summary: strOrNull(r.summary),
    output: strOrNull(r.output),
    costUsd: num(r.cost_usd) || 0,
    startedAt: num(r.started_at),
    finishedAt: numOrNull(r.finished_at),
  };
}

function toEvent(r: Row): FactoryEvent {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(r.data));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    } else {
      data = { value: parsed };
    }
  } catch {
    data = { raw: String(r.data) };
  }
  return {
    id: num(r.id),
    ts: num(r.ts),
    orderId: strOrNull(r.order_id),
    type: String(r.type),
    data,
  };
}

export class Store {
  private db: DatabaseSync;
  private closed = false;
  private lockFile: string | null;
  private processLock: DatabaseSync | null = null;

  /** Opens (and creates, with its parent directory) the database; ':memory:' is allowed. */
  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.lockFile = dbPath === ':memory:' ? null : `${dbPath}.lock`;
    this.db = new DatabaseSync(dbPath);
    try {
      // busy_timeout first: switching to WAL and creating the schema can
      // themselves contend with another process opening the same file.
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec('PRAGMA foreign_keys = ON');
      this.tx(() => {
        this.db.exec(SCHEMA);
        // Databases created before the fork point was recorded.
        const cols = this.db.prepare('PRAGMA table_info(orders)').all() as Row[];
        if (!cols.some((c) => c.name === 'base_sha')) this.db.exec('ALTER TABLE orders ADD COLUMN base_sha TEXT');
      });
    } catch (err) {
      try { this.db.close(); } catch { /* already unusable */ }
      throw err;
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = fn();
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction already gone */ }
      throw err;
    }
    this.db.exec('COMMIT');
    return result;
  }

  /** Creates a queued order at `firstStation` with the next `wo-NNNN` id. */
  createOrder(title: string, request: string, firstStation: string): WorkOrder {
    if (typeof title !== 'string' || !title.trim()) throw new Error('order title is required');
    if (typeof request !== 'string' || !request.trim()) throw new Error('order request is required');
    if (typeof firstStation !== 'string' || !firstStation) throw new Error('first station is required');
    return this.tx(() => {
      this.db.prepare(
        `INSERT INTO counters (name, value) VALUES ('order', 1)
         ON CONFLICT(name) DO UPDATE SET value = value + 1`,
      ).run();
      const seq = num((this.db.prepare(`SELECT value FROM counters WHERE name = 'order'`).get() as Row).value);
      const id = `wo-${String(seq).padStart(4, '0')}`;
      const now = Date.now();
      this.db.prepare(
        `INSERT INTO orders (id, seq, title, request, status, station, branch, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      ).run(id, seq, clean(title.trim()), clean(request), firstStation, `foundry/${id}`, now, now);
      return this.mustGetOrder(id);
    });
  }

  getOrder(id: string): WorkOrder | null {
    const row = this.db.prepare(`${ORDER_SELECT} WHERE o.id = ?`).get(id) as Row | undefined;
    return row ? toOrder(row) : null;
  }

  private mustGetOrder(id: string): WorkOrder {
    const order = this.getOrder(id);
    if (!order) throw new Error(`unknown work order: ${id}`);
    return order;
  }

  /** All orders, newest first. */
  listOrders(): WorkOrder[] {
    return (this.db.prepare(`${ORDER_SELECT} ORDER BY o.seq DESC`).all() as Row[]).map(toOrder);
  }

  /**
   * Applies `patch` and returns the updated order. `updatedAt` is bumped
   * automatically. `finishedAt` follows `status` unless given explicitly: set
   * on entering shipped/failed/cancelled, cleared on leaving them. `id`,
   * `createdAt` and `costUsd` (derived from the order's runs) are ignored.
   */
  updateOrder(id: string, patch: Partial<WorkOrder>): WorkOrder {
    return this.tx(() => {
      const current = this.mustGetOrder(id);
      const now = Date.now();
      const next: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined || !(field in PATCHABLE)) continue;
        next[field] = value;
      }
      if (next.status !== undefined && !STATUSES.has(String(next.status))) {
        throw new Error(`invalid order status: ${String(next.status)}`);
      }
      if (next.reworkCount !== undefined
        && (!Number.isInteger(next.reworkCount) || (next.reworkCount as number) < 0)) {
        throw new Error(`invalid reworkCount: ${String(next.reworkCount)}`);
      }
      for (const field of ['title', 'request', 'branch'] as const) {
        if (field in next && (typeof next[field] !== 'string' || !next[field])) {
          throw new Error(`order ${field} must be a non-empty string`);
        }
      }
      if (next.updatedAt === undefined) next.updatedAt = now;
      if (next.finishedAt === undefined && next.status !== undefined && next.status !== current.status) {
        const terminal = TERMINAL.has(String(next.status));
        if (terminal) next.finishedAt = now;
        else if (current.finishedAt !== null) next.finishedAt = null;
      }
      const fields = Object.keys(next);
      const sets = fields.map((f) => `${PATCHABLE[f]} = ?`).join(', ');
      const values = fields.map((f) => {
        const v = next[f] as string | number | null;
        return typeof v === 'string' ? clean(v) : v;
      });
      this.db.prepare(`UPDATE orders SET ${sets} WHERE id = ?`).run(...values, id);
      return this.mustGetOrder(id);
    });
  }

  /**
   * Takes a queued order for work: `queued` -> `running` as one compare-and-set,
   * so two engines polling the same database cannot both pick it up. Returns
   * the running order, or null if it was not (or no longer) queued.
   */
  claimOrder(id: string): WorkOrder | null {
    const res = this.db.prepare(
      `UPDATE orders SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`,
    ).run(Date.now(), id);
    return num(res.changes) === 1 ? this.getOrder(id) : null;
  }

  /**
   * Claims the single engine slot of this database for `owner`. The claim is
   * refused while another owner holds it and `isLive(holder)` says that owner
   * is still there; a holder that is gone is replaced. Atomic across processes.
   */
  claimEngine(
    owner: { pid: number; token: string },
    isLive: (holder: EngineLock) => boolean,
  ): { ok: true } | { ok: false; holder: EngineLock } {
    return this.tx(() => {
      const holder = this.engineLock();
      if (holder && holder.token !== owner.token && isLive(holder)) return { ok: false as const, holder };
      const now = Date.now();
      this.db.prepare(
        `INSERT INTO engine_lock (id, pid, token, claimed_at, heartbeat_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, token = excluded.token,
           claimed_at = excluded.claimed_at, heartbeat_at = excluded.heartbeat_at`,
      ).run(owner.pid, owner.token, now, now);
      return { ok: true as const };
    });
  }

  /**
   * Takes the operating-system lock that says "a live process runs an engine
   * on this database": an exclusive SQLite lock on `<db>.lock`, held on a
   * connection of its own until releaseProcessLock() or close(). Unlike the
   * pid in `engine_lock`, the system drops it the moment the process dies
   * (crash, forced kill, Windows logoff), and it cannot be mistaken for
   * another process that was given the same pid afterwards.
   * 'held': this store has it. 'busy': another connection has it, in this
   * process or another. 'none': no such lock here (in-memory database, or
   * the lock file cannot be used).
   */
  holdProcessLock(): 'held' | 'busy' | 'none' {
    if (this.processLock) return 'held';
    if (this.lockFile === null || this.closed) return 'none';
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.lockFile, { timeout: 0 });
      db.exec('BEGIN EXCLUSIVE');
      this.processLock = db;
      return 'held';
    } catch (err) {
      try { db?.close(); } catch { /* never opened */ }
      const e = err as { errcode?: number; message?: string };
      const busy = typeof e.errcode === 'number' ? (e.errcode & 0xff) === 5 : /locked|busy/i.test(e.message ?? '');
      return busy ? 'busy' : 'none';
    }
  }

  /** True while this store holds the operating-system lock. */
  hasProcessLock(): boolean {
    return this.processLock !== null;
  }

  /** Gives the operating-system lock back (no-op when this store does not hold it). */
  releaseProcessLock(): void {
    const db = this.processLock;
    this.processLock = null;
    try { db?.close(); } catch { /* the process exit releases it anyway */ }
  }

  /** Who holds the engine slot, if anyone. */
  engineLock(): EngineLock | null {
    const row = this.db.prepare('SELECT * FROM engine_lock WHERE id = 1').get() as Row | undefined;
    if (!row) return null;
    return { pid: num(row.pid), token: String(row.token), claimedAt: num(row.claimed_at), heartbeatAt: num(row.heartbeat_at) };
  }

  /** Marks the claim of `token` as still alive; false if the slot is no longer held by it. */
  heartbeatEngine(token: string): boolean {
    const res = this.db.prepare('UPDATE engine_lock SET heartbeat_at = ? WHERE id = 1 AND token = ?').run(Date.now(), token);
    return num(res.changes) === 1;
  }

  /** Gives the engine slot back (no-op if `token` does not hold it). */
  releaseEngine(token: string): void {
    this.db.prepare('DELETE FROM engine_lock WHERE id = 1 AND token = ?').run(token);
  }

  /** Opens a run for (order, station); `attempt` is 1 + the number of earlier runs there. */
  startRun(orderId: string, station: string): StationRun {
    return this.tx(() => {
      this.mustGetOrder(orderId);
      const prev = this.db.prepare(
        'SELECT COALESCE(MAX(attempt), 0) AS n FROM runs WHERE order_id = ? AND station = ?',
      ).get(orderId, station) as Row;
      const res = this.db.prepare(
        'INSERT INTO runs (order_id, station, attempt, started_at) VALUES (?, ?, ?, ?)',
      ).run(orderId, station, num(prev.n) + 1, Date.now());
      return this.mustGetRun(num(res.lastInsertRowid));
    });
  }

  /**
   * Closes a run. The first close wins: finishing an already finished run
   * returns it unchanged (a cancel and the aborted runner settling can race).
   * The run's cost shows up in its order's `costUsd` automatically.
   */
  finishRun(
    runId: number,
    r: { outcome: RunOutcome; summary: string; output: string; costUsd: number },
  ): StationRun {
    if (!OUTCOMES.has(r.outcome)) throw new Error(`invalid run outcome: ${String(r.outcome)}`);
    const cost = Number.isFinite(r.costUsd) && r.costUsd > 0 ? r.costUsd : 0;
    return this.tx(() => {
      const run = this.mustGetRun(runId);
      if (run.outcome !== null) return run;
      const now = Date.now();
      this.db.prepare(
        'UPDATE runs SET outcome = ?, summary = ?, output = ?, cost_usd = ?, finished_at = ? WHERE id = ?',
      ).run(r.outcome, clean(String(r.summary ?? '')), clean(String(r.output ?? '')), cost, now, runId);
      this.db.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(now, run.orderId);
      return this.mustGetRun(runId);
    });
  }

  private mustGetRun(runId: number): StationRun {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Row | undefined;
    if (!row) throw new Error(`unknown station run: ${runId}`);
    return toRun(row);
  }

  /** Runs of an order, oldest first (unfinished runs have `outcome: null`). */
  listRuns(orderId: string): StationRun[] {
    return (this.db.prepare('SELECT * FROM runs WHERE order_id = ? ORDER BY id ASC').all(orderId) as Row[])
      .map(toRun);
  }

  /** Output of the latest *passed* run of `station` for the order, or null. */
  latestOutput(orderId: string, station: string): string | null {
    const row = this.db.prepare(
      `SELECT output FROM runs WHERE order_id = ? AND station = ? AND outcome = 'pass'
       ORDER BY id DESC LIMIT 1`,
    ).get(orderId, station) as Row | undefined;
    return row ? String(row.output ?? '') : null;
  }

  addEvent(orderId: string | null, type: string, data: object): FactoryEvent {
    if (typeof type !== 'string' || !type) throw new Error('event type is required');
    const json = JSON.stringify(data ?? {}) ?? '{}';
    const ts = Date.now();
    const res = this.db.prepare(
      'INSERT INTO events (ts, order_id, type, data) VALUES (?, ?, ?, ?)',
    ).run(ts, orderId ?? null, type, json);
    return toEvent({ id: res.lastInsertRowid, ts, order_id: orderId ?? null, type, data: json });
  }

  /**
   * Events in ascending id order. With `afterId`, the first `limit` events
   * after it (replay); without it, the most recent `limit` events.
   * `limit` defaults to 1000 and is clamped to 1..10000.
   */
  listEvents(opts: { orderId?: string; afterId?: number; limit?: number } = {}): FactoryEvent[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.orderId !== undefined) { where.push('order_id = ?'); params.push(opts.orderId); }
    const paging = typeof opts.afterId === 'number' && Number.isFinite(opts.afterId);
    if (paging) { where.push('id > ?'); params.push(Math.floor(opts.afterId as number)); }
    const requested = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 1000;
    const limit = Math.min(10000, Math.max(1, requested));
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY id ${paging ? 'ASC' : 'DESC'} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as Row[];
    if (!paging) rows.reverse();
    return rows.map(toEvent);
  }

  metrics(): Metrics {
    const counts: Record<string, number> = {};
    let total = 0;
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all() as Row[]) {
      counts[String(r.status)] = num(r.n);
      total += num(r.n);
    }
    const shipped = this.db.prepare(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN rework_count = 0 THEN 1 ELSE 0 END) AS first_pass,
              AVG(COALESCE(finished_at, updated_at) - created_at) AS cycle
       FROM orders WHERE status = 'shipped'`,
    ).get() as Row;
    const finished = this.db.prepare(
      `SELECT COUNT(*) AS n, AVG(rework_count) AS rework
       FROM orders WHERE status IN ('shipped', 'failed', 'cancelled')`,
    ).get() as Row;
    const cost = this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs').get() as Row;
    const stations = (this.db.prepare(
      `SELECT station,
              COUNT(*) AS runs,
              SUM(CASE WHEN outcome = 'pass' THEN 1 ELSE 0 END) AS pass,
              SUM(CASE WHEN outcome IN ('fail', 'error') THEN 1 ELSE 0 END) AS fail,
              AVG(CASE WHEN finished_at IS NOT NULL THEN finished_at - started_at END) AS avg_ms
       FROM runs GROUP BY station ORDER BY MIN(id)`,
    ).all() as Row[]).map((r) => ({
      station: String(r.station),
      runs: num(r.runs),
      pass: num(r.pass) || 0,
      fail: num(r.fail) || 0,
      avgMs: numOrNull(r.avg_ms),
    }));
    const shippedN = num(shipped.n);
    return {
      total,
      queued: counts.queued ?? 0,
      running: counts.running ?? 0,
      awaitingHuman: counts.awaiting_human ?? 0,
      shipped: counts.shipped ?? 0,
      failed: counts.failed ?? 0,
      cancelled: counts.cancelled ?? 0,
      firstPassYield: shippedN > 0 ? (num(shipped.first_pass) || 0) / shippedN : null,
      reworkRate: num(finished.n) > 0 ? num(finished.rework) : null,
      avgCycleMs: shippedN > 0 ? numOrNull(shipped.cycle) : null,
      totalCostUsd: num(cost.c) || 0,
      stations,
    };
  }

  /** Closes the database; safe to call more than once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseProcessLock();
    this.db.close();
  }
}
