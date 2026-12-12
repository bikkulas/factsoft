// The factory engine: schedules queued work orders (oldest first, up to
// config.concurrency), walks each one down the line, loops failures back for
// rework within a budget, and recovers after a crash. All durable state is in
// the Store; the engine holds only the in-flight jobs.
//
// Concurrency model: everything here runs on one event loop. Public methods
// (submit/cancel/retry/decide/stop) are synchronous up to their return, and a
// worker only touches an order between awaits after checking that its job has
// not been aborted. So a cancel or stop "wins" atomically: once a job is
// aborted, its worker closes its own station run and writes nothing else.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { foundryDir } from './config.ts';
import {
  branchHasCommitsBeyond, commitAll, diffAgainstBase, ensureWorktree, hasChanges, headSha, isAncestor,
  mergeBase, mergeIntoBase, orderDiff, orderDiffSync, removeWorktree,
} from './git.ts';
import type { OrderDiffTarget } from './git.ts';
import { pidAlive } from './platform.ts';
import { createRunner, runShell } from './runners.ts';
import type { EngineLock, Store } from './store.ts';
import type {
  FactoryConfig, FactoryEvent, Runner, RunOutcome, StationConfig, StationRun, WorkOrder,
} from './types.ts';

const DEFAULT_TIMEOUT_SEC = 900;
const DEFAULT_POLL_MS = 2000;
const GATE_OUTPUT_CAP = 200 * 1024;
const FEEDBACK_CAP = 20 * 1024;
const PROMPT_DIFF_CAP = 60 * 1024;
const LOG_LINE_CAP = 2000;
const SUMMARY_CAP = 300;
// Only for a store without an operating-system lock (in-memory): an engine
// whose pid is alive but has not heartbeat for this long is taken to be gone.
const ENGINE_LOCK_STALE_MS = 10 * 60 * 1000;
const NOTHING_BUILT = 'The previous attempt at this station finished without changing any files in the workspace. Make the required changes to the files.';

export interface EngineOptions {
  /** Runner instances by runner name; these win over `config.runners` (tests, embedding). */
  runners?: Record<string, Runner>;
  /** How often the store is polled for orders queued by another process (default 2000 ms). */
  pollMs?: number;
}

/** A request the engine refuses. `status` is the matching HTTP status (404 / 409 / 400). */
export class EngineError extends Error {
  code: 'not_found' | 'invalid_state' | 'invalid';
  status: number;
  constructor(code: 'not_found' | 'invalid_state' | 'invalid', message: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.status = code === 'not_found' ? 404 : code === 'invalid_state' ? 409 : 400;
  }
}

export interface PromptVars {
  title: string;
  request: string;
  orderId: string;
  feedback: string;
  diff: string;
  artifact: (stationId: string) => string;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z]+)(?::([^{}\s]+))?\s*\}\}/g;

/**
 * Fills prompt placeholders in one pass: substituted values are never
 * re-scanned, and unknown placeholders are left exactly as written.
 */
export function renderPrompt(template: string, vars: PromptVars): string {
  return template.replace(PLACEHOLDER, (whole: string, name: string, arg: string | undefined) => {
    if (name === 'artifact') return arg === undefined ? whole : vars.artifact(arg);
    if (arg !== undefined) return whole;
    switch (name) {
      case 'title': return vars.title;
      case 'request': return vars.request;
      case 'orderId': return vars.orderId;
      case 'feedback': return vars.feedback;
      case 'diff': return vars.diff;
      default: return whole;
    }
  });
}

/** Verdict of a review text: the last `VERDICT: PASS|FAIL` line decides; null when there is none. */
export function parseVerdict(text: string): 'pass' | 'fail' | null {
  let verdict: 'pass' | 'fail' | null = null;
  for (const m of text.matchAll(/^VERDICT:\s*(PASS|FAIL)\b/gim)) {
    verdict = m[1].toUpperCase() === 'PASS' ? 'pass' : 'fail';
  }
  return verdict;
}

/** Keeps the last `maxBytes` bytes of `text`, cut at a line boundary where possible. */
function tailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  const nl = buf.indexOf(0x0a, start);
  if (nl !== -1 && nl < buf.length - 1 && nl - start < 4096) start = nl + 1;
  else while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++; // not mid-character
  return `[... earlier output truncated ...]\n${buf.subarray(start).toString('utf8')}`;
}

function oneLine(text: string, fallback: string): string {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? fallback;
  return line.length > SUMMARY_CAP ? `${line.slice(0, SUMMARY_CAP - 1)}…` : line;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

// Engines started in this process, by lock token: a lock held by our own pid
// is live only if its engine is still running here.
const liveEngines = new Set<string>();

/**
 * Whether the engine that wrote `holder` into the store is still running.
 * `osLock` is what Store.holdProcessLock() answered for the engine asking:
 * with the operating-system lock in hand, a holder from another process is
 * gone, whatever now runs under its pid. The pid and heartbeat only decide
 * where there is no such lock.
 */
function lockIsLive(holder: EngineLock, osLock: 'held' | 'busy' | 'none'): boolean {
  if (holder.pid === process.pid) return liveEngines.has(holder.token);
  if (osLock === 'held') return false;
  if (osLock === 'busy') return true;
  return pidAlive(holder.pid) && Date.now() - holder.heartbeatAt < ENGINE_LOCK_STALE_MS;
}

interface Job {
  orderId: string;
  controller: AbortController;
  reason: 'cancel' | 'stop' | null;   // why the job was aborted
  promise: Promise<void>;
}

interface StationResult {
  outcome: Exclude<RunOutcome, 'cancelled'>;
  summary: string;
  output: string;
  costUsd: number;
  feedback?: string;       // what goes back to the rework station on a fail (default: output)
  selfRework?: boolean;    // a fail that loops back to this same station
  commit?: string;         // ship: the shipped commit
  merged?: boolean;        // ship: the commit is in the base branch (merge mode)
}

export class Engine extends EventEmitter {
  readonly config: FactoryConfig;
  readonly store: Store;

  private runnerOverrides: Record<string, Runner>;
  private runnerCache = new Map<string, Runner>();
  private pollMs: number;
  private active = new Map<string, Job>();
  private started = false;
  private stopping: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private idleWaiters: Array<() => void> = [];
  private feedbackFrom = new Map<string, string>();
  private lockToken = randomUUID();
  private ownsProcessLock = false;

  constructor(config: FactoryConfig, store: Store, opts: EngineOptions = {}) {
    super();
    if (!config || !Array.isArray(config.line) || config.line.length === 0) {
      throw new EngineError('invalid', 'factory config has no stations in its line');
    }
    this.config = config;
    this.store = store;
    this.runnerOverrides = opts.runners ?? {};
    this.pollMs = opts.pollMs !== undefined && opts.pollMs > 0 ? opts.pollMs : DEFAULT_POLL_MS;
  }

  // ---------------------------------------------------------------- public

  /**
   * Recovers interrupted orders and begins scheduling. Idempotent. Throws
   * EngineError('invalid_state') when another running engine already owns
   * this database: two engines would recover and re-run each other's orders.
   */
  start(): void {
    if (this.started) return;
    const heldBefore = this.store.hasProcessLock();
    const osLock = this.store.holdProcessLock();
    const refuse = (holder: EngineLock | null): never => {
      if (osLock === 'held' && !heldBefore) this.store.releaseProcessLock();
      const who = !holder ? 'another process'
        : holder.pid === process.pid ? 'another engine in this process' : `process ${holder.pid}`;
      const since = holder ? `, since ${new Date(holder.claimedAt).toISOString()}` : '';
      throw new EngineError('invalid_state',
        `a factory is already running on this repository (${who}${since}); ` +
        'stop it first — only one engine may work a repository at a time');
    };
    // Someone holds the operating-system lock: a live engine, even if its row is not written yet.
    if (osLock === 'busy') refuse(this.store.engineLock());
    const claim = this.store.claimEngine({ pid: process.pid, token: this.lockToken }, (h) => lockIsLive(h, osLock));
    if (!claim.ok) refuse(claim.holder);
    this.ownsProcessLock = osLock === 'held';
    liveEngines.add(this.lockToken);
    this.started = true;
    this.recover();
    this.event(null, 'factory.started', {
      name: this.config.name, concurrency: this.config.concurrency,
    });
    // Orders queued by another process (`foundry submit`) are found by polling.
    this.timer = setInterval(() => {
      try { this.store.heartbeatEngine(this.lockToken); } catch { /* store closed */ }
      this.pump();
    }, this.pollMs);
    this.timer.unref();
    this.pump();
  }

  /**
   * Aborts in-flight runs and waits for them to settle. Orders that were
   * being worked go back to `queued` at their station, so a later `start()`
   * (or another process) resumes them.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const wasStarted = this.started;
    this.started = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const pending: Promise<void>[] = [];
    for (const job of this.active.values()) {
      pending.push(job.promise);
      if (job.controller.signal.aborted) continue;   // already cancelled, just settling
      job.reason = 'stop';
      job.controller.abort();
      try {
        const order = this.store.getOrder(job.orderId);
        if (order && order.status === 'running') {
          this.store.updateOrder(order.id, { status: 'queued' });
          this.event(order.id, 'order.requeued', { station: order.station, reason: 'factory stopped' });
        }
      } catch (err) {
        this.internalError(err);
      }
    }
    this.stopping = Promise.allSettled(pending).then(() => {
      this.stopping = null;
      if (!this.started) {   // not restarted while the jobs were settling
        liveEngines.delete(this.lockToken);
        try { this.store.releaseEngine(this.lockToken); } catch { /* store closed */ }
        if (this.ownsProcessLock) {
          this.ownsProcessLock = false;
          this.store.releaseProcessLock();
        }
      }
      if (wasStarted) this.event(null, 'factory.stopped', {});
      this.checkIdle();
    });
    return this.stopping;
  }

  /** Creates a queued order at the first station. */
  submit(title: string, request: string): WorkOrder {
    if (typeof title !== 'string' || !title.trim()) throw new EngineError('invalid', 'title is required');
    if (typeof request !== 'string' || !request.trim()) throw new EngineError('invalid', 'request is required');
    const order = this.store.createOrder(title, request, this.config.line[0].id);
    this.event(order.id, 'order.created', { title: order.title, station: order.station });
    this.pump();
    return order;   // the queued snapshot; the scheduler may already have picked it up
  }

  /** Cancels a queued, running or awaiting-human order; an in-flight run is aborted. */
  cancel(orderId: string): WorkOrder {
    const order = this.mustGet(orderId);
    if (order.status !== 'queued' && order.status !== 'running' && order.status !== 'awaiting_human') {
      throw new EngineError('invalid_state', `work order ${orderId} is ${order.status} and cannot be cancelled`);
    }
    const job = this.active.get(orderId);
    if (job && !job.controller.signal.aborted) {
      job.reason = 'cancel';
      job.controller.abort();   // the worker closes its own run once the runner settles
    } else {
      // No worker owns the order (queued, or waiting for a human): close what is open here.
      this.closeOpenRuns(orderId, 'cancelled', 'cancelled');
    }
    this.store.updateOrder(orderId, { status: 'cancelled' });
    this.event(orderId, 'order.cancelled', { station: order.station });
    this.checkIdle();
    return this.mustGet(orderId);
  }

  /** Re-queues a failed or cancelled order (at `fromStation` if given) with a fresh rework budget. */
  retry(orderId: string, fromStation?: string): WorkOrder {
    const order = this.mustGet(orderId);
    if (order.status !== 'failed' && order.status !== 'cancelled') {
      throw new EngineError('invalid_state', `work order ${orderId} is ${order.status}; only failed or cancelled orders can be retried`);
    }
    if (fromStation !== undefined && fromStation !== null && typeof fromStation !== 'string') {
      throw new EngineError('invalid', 'fromStation must be a station id');
    }
    let station = fromStation || order.station || this.config.line[0].id;
    if (!this.station(station)) {
      if (fromStation) throw new EngineError('invalid', `unknown station: ${fromStation}`);
      station = this.config.line[0].id;   // the line changed under the order
    }
    const queued = this.store.updateOrder(orderId, { status: 'queued', station, error: null, reworkCount: 0 });
    this.event(orderId, 'order.retried', { station });
    this.pump();
    return queued;
  }

  /** Records the human decision for an order that is `awaiting_human`. */
  decide(orderId: string, approve: boolean, note?: string): WorkOrder {
    const order = this.mustGet(orderId);
    if (order.status !== 'awaiting_human') {
      throw new EngineError('invalid_state', `work order ${orderId} is ${order.status}, not awaiting a decision`);
    }
    if (typeof approve !== 'boolean') throw new EngineError('invalid', 'approve must be true or false');
    if (note !== undefined && note !== null && typeof note !== 'string') {
      throw new EngineError('invalid', 'note must be a string');
    }
    const text = (note ?? '').trim();
    const station = order.station ? this.station(order.station) : undefined;
    if (!station) {
      this.failOrder(order, order.station, `station "${order.station ?? ''}" is not in the line`);
      this.checkIdle();
      return this.mustGet(orderId);
    }
    const run = this.store.listRuns(orderId).filter((r) => r.outcome === null && r.station === station.id).pop()
      ?? this.store.startRun(orderId, station.id);

    if (approve) {
      this.finish(run, {
        outcome: 'pass', summary: text ? `approved: ${oneLine(text, '')}` : 'approved', output: text, costUsd: 0,
      });
      const next = this.afterPass(order, station);
      if (next) {
        this.store.updateOrder(orderId, { status: 'queued', station: next.id });
      } else {
        this.complete(this.mustGet(orderId), null);
      }
    } else {
      this.finish(run, {
        outcome: 'fail', summary: text ? `rejected: ${oneLine(text, '')}` : 'rejected', output: text, costUsd: 0,
      });
      const to = this.afterFail(order, station, text ? `rejected: ${oneLine(text, '')}` : 'rejected by human reviewer',
        text || 'Rejected by the human reviewer without a note.', false);
      if (to) this.store.updateOrder(orderId, { status: 'queued' });
    }
    const decided = this.mustGet(orderId);   // snapshot before the scheduler picks it up again
    this.pump();
    this.checkIdle();
    return decided;
  }

  /** Unified diff of the order against the base branch, including uncommitted workspace changes. */
  diff(orderId: string): string {
    return orderDiffSync(this.diffTarget(this.mustGet(orderId)));
  }

  /** `diff()` without blocking the event loop, optionally capped at `maxBytes` (used by the HTTP API). */
  diffAsync(orderId: string, maxBytes?: number): Promise<string> {
    let target: OrderDiffTarget;
    try {
      target = this.diffTarget(this.mustGet(orderId));
    } catch (err) {
      return Promise.reject(err);
    }
    return orderDiff(target, maxBytes);
  }

  private diffTarget(order: WorkOrder): OrderDiffTarget {
    return {
      repo: this.config.repo, workspace: order.workspace, branch: order.branch,
      baseBranch: this.config.baseBranch, commit: order.commit, baseSha: order.baseSha,
    };
  }

  /** Resolves when nothing is queued or running (orders waiting for a human do not count). */
  idle(): Promise<void> {
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
      this.checkIdle();
    });
  }

  // ------------------------------------------------------------- scheduling

  private isIdle(): boolean {
    if (this.active.size > 0) return false;
    if (!this.started) return true;   // nothing will be picked up until start()
    try {
      return !this.store.listOrders().some((o) => o.status === 'queued');
    } catch {
      return true;                    // store closed under us
    }
  }

  private checkIdle(): void {
    if (this.idleWaiters.length === 0 || !this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Starts queued orders, oldest first, while there is a free slot. Safe to call re-entrantly. */
  private pump(): void {
    if (!this.started) return;
    try {
      const limit = Math.max(1, Math.floor(this.config.concurrency) || 1);
      if (this.active.size < limit) {
        const queued = this.store.listOrders().filter((o) => o.status === 'queued').reverse();
        for (const candidate of queued) {
          if (!this.started || this.active.size >= limit) break;
          // An aborted job that is still settling keeps its order (and its
          // workspace) until it is done; it is picked up when the job ends.
          if (this.active.has(candidate.id)) continue;
          // Event listeners may have re-entered: trust only the store.
          const fresh = this.store.getOrder(candidate.id);
          if (!fresh || fresh.status !== 'queued') continue;
          this.launch(fresh);
        }
      }
    } catch (err) {
      this.internalError(err);
    }
    this.checkIdle();
  }

  private launch(order: WorkOrder): void {
    const job: Job = {
      orderId: order.id, controller: new AbortController(), reason: null, promise: Promise.resolve(),
    };
    this.active.set(order.id, job);
    job.promise = this.work(order.id, job)
      .catch((err: unknown) => this.internalError(err))
      .then(() => {
        if (this.active.get(order.id) === job) this.active.delete(order.id);
        this.pump();
        this.checkIdle();
      });
  }

  /** Recovery: nothing is in flight in a fresh engine, so open runs and `running` orders are leftovers of a crash. */
  private recover(): void {
    for (const order of this.store.listOrders().reverse()) {
      if (this.active.has(order.id) || order.status === 'awaiting_human') continue;
      const closed = this.closeOpenRuns(order.id, 'error', 'interrupted');
      if (order.status === 'running') {
        this.store.updateOrder(order.id, { status: 'queued', station: order.station ?? this.config.line[0].id });
        this.event(order.id, 'order.recovered', { station: order.station, interruptedRuns: closed });
      }
    }
  }

  // ------------------------------------------------------------ order worker

  private async work(orderId: string, job: Job): Promise<void> {
    const dead = (): boolean => job.controller.signal.aborted;
    let open: StationRun | null = null;
    try {
      // Compare-and-set: another engine on the same database may have taken it.
      const claimed = this.store.claimOrder(orderId);
      if (!claimed) return;
      let order = claimed;
      this.event(orderId, 'order.started', { station: order.station });

      const workspace = join(foundryDir(this.config.repo), 'workspaces', orderId);
      const { created } = await ensureWorktree(this.config.repo, workspace, order.branch, this.config.baseBranch);
      if (dead()) return;
      if (!order.baseSha) {
        // Where the order branch started. Recorded once: after a merge the
        // branch's merge-base with the base branch is its own tip.
        const fork = await mergeBase(this.config.repo, this.config.baseBranch, order.branch);
        if (dead()) return;
        if (fork) order = this.store.updateOrder(orderId, { baseSha: fork });
      }
      if (order.workspace !== workspace) {
        order = this.store.updateOrder(orderId, { workspace });
      } else if (created) {
        this.event(orderId, 'station.log', {
          station: order.station, line: `workspace was missing; recreated from branch ${order.branch}`,
        });
      }

      for (;;) {
        const current = this.store.getOrder(orderId);
        if (!current || current.status !== 'running') return;   // changed behind our back; hands off
        order = current;
        const station = order.station ? this.station(order.station) : this.config.line[0];
        if (!station) {
          this.failOrder(order, order.station, `station "${order.station ?? ''}" is not in the line`);
          return;
        }
        if (order.station !== station.id) order = this.store.updateOrder(orderId, { station: station.id });

        const run = this.store.startRun(orderId, station.id);
        open = run;
        this.event(orderId, 'station.started', {
          station: station.id, kind: station.kind, attempt: run.attempt, runId: run.id,
        });

        if (station.kind === 'human') {
          // The run stays open until decide(); the slot is released on return.
          open = null;
          this.store.updateOrder(orderId, { status: 'awaiting_human' });
          this.event(orderId, 'order.awaiting_human', { station: station.id, runId: run.id });
          return;
        }

        let result: StationResult;
        try {
          result = await this.execute(order, station, run, job);
        } catch (err) {
          const cost = (err as { costUsd?: unknown } | null)?.costUsd;
          result = {
            outcome: 'error', summary: oneLine(errorMessage(err), 'station failed'), output: errorMessage(err),
            costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : 0,
          };
        }

        if (dead() && result.outcome === 'pass' && result.merged && result.commit) {
          // The cancel/stop arrived after the merge had landed. The base
          // branch has the work, so the truthful record is "shipped".
          open = null;
          this.finish(run, result);
          this.event(orderId, 'station.log', {
            station: station.id,
            line: `${job.reason === 'stop' ? 'the factory was stopped' : 'the order was cancelled'} after ${result.commit} ` +
              `was already merged into ${this.config.baseBranch}; the order is recorded as shipped`,
          });
          const now = this.store.getOrder(orderId);
          if (now && now.status !== 'shipped') await this.completeAndCleanUp(now, result.commit, () => false);
          return;
        }

        if (dead()) {
          open = null;
          this.finish(run, {
            outcome: 'cancelled',
            summary: job.reason === 'stop' ? 'interrupted: factory stopped' : 'cancelled',
            output: result.output, costUsd: result.costUsd,
          });
          if (result.commit) {
            // The abort arrived too late to stop the ship; say so rather than hide a commit.
            this.event(orderId, 'station.log', {
              station: station.id, line: `stopped after the work was committed as ${result.commit} on ${order.branch}`,
            });
          }
          return;
        }

        open = null;
        this.finish(run, result);

        if (result.outcome === 'pass') {
          const next = this.afterPass(order, station);
          if (station.kind === 'ship' || !next) {
            await this.completeAndCleanUp(this.mustGet(orderId), result.commit ?? null, dead);
            return;
          }
          this.store.updateOrder(orderId, { station: next.id });
        } else if (result.outcome === 'fail') {
          const to = this.afterFail(order, station, result.summary, result.feedback ?? result.output,
            result.selfRework === true);
          if (!to) return;
        } else {
          this.failOrder(order, station.id, result.summary);
          return;
        }
      }
    } catch (err) {
      if (dead()) {
        if (open) this.tryFinish(open, 'cancelled', job.reason === 'stop' ? 'interrupted: factory stopped' : 'cancelled');
        return;
      }
      // Anything unexpected (git failure, store error) fails the order rather than wedging it.
      const message = oneLine(errorMessage(err), 'internal error');
      if (open) this.tryFinish(open, 'error', message);
      try {
        const order = this.store.getOrder(orderId);
        if (order && order.status === 'running') this.failOrder(order, order.station, message);
      } catch (inner) {
        this.internalError(inner);
      }
    }
  }

  /** Marks the order shipped; removes the worktree when a commit left the line. */
  private async completeAndCleanUp(order: WorkOrder, commit: string | null, dead: () => boolean): Promise<void> {
    const workspace = order.workspace;
    this.complete(order, commit);
    if (!commit || !workspace) return;   // no ship station: keep the workspace, its changes are uncommitted
    try {
      await removeWorktree(this.config.repo, workspace);
      if (dead()) return;
      const now = this.store.getOrder(order.id);
      if (now && now.status === 'shipped' && now.workspace === workspace) {
        this.store.updateOrder(order.id, { workspace: null });
      }
    } catch (err) {
      this.event(order.id, 'station.log', {
        station: order.station, line: `could not remove workspace: ${oneLine(errorMessage(err), 'error')}`,
      });
    }
  }

  private complete(order: WorkOrder, commit: string | null): void {
    this.feedbackFrom.delete(order.id);
    this.store.updateOrder(order.id, { status: 'shipped', commit, feedback: null, error: null });
    this.event(order.id, 'order.shipped', { commit, branch: order.branch, reworkCount: order.reworkCount });
  }

  /** Bookkeeping after a passed station: clears feedback it produced; returns the next station, if any. */
  private afterPass(order: WorkOrder, station: StationConfig): StationConfig | null {
    if (order.feedback !== null) {
      const from = this.feedbackSource(order.id);
      const producesFeedback = station.kind === 'gate' || station.kind === 'review' || station.kind === 'human';
      if (from === station.id || (from === null && producesFeedback)) {
        this.store.updateOrder(order.id, { feedback: null });
        this.feedbackFrom.delete(order.id);
      }
    }
    const index = this.config.line.findIndex((s) => s.id === station.id);
    return this.config.line[index + 1] ?? null;
  }

  /**
   * A station said no. With a rework target and budget left the order goes
   * back (returns the target station, order status untouched); otherwise the
   * order fails (returns null).
   */
  private afterFail(
    order: WorkOrder, station: StationConfig, summary: string, feedback: string, selfRework: boolean,
  ): StationConfig | null {
    const target = selfRework ? station : station.reworkTo ? this.station(station.reworkTo) : undefined;
    const fb = tailBytes(feedback, FEEDBACK_CAP);
    if (target && order.reworkCount < this.config.maxRework) {
      const reworkCount = order.reworkCount + 1;
      const patch: Partial<WorkOrder> = { reworkCount, station: target.id };
      if (selfRework && order.feedback) {
        // Keep the feedback that sent the order here; just add what went wrong this time.
        if (!order.feedback.endsWith(fb)) patch.feedback = tailBytes(`${order.feedback}\n\n${fb}`, FEEDBACK_CAP);
      } else {
        patch.feedback = fb;
        this.feedbackFrom.set(order.id, station.id);
      }
      this.store.updateOrder(order.id, patch);
      this.event(order.id, 'order.rework', {
        from: station.id, to: target.id, reworkCount, maxRework: this.config.maxRework, summary,
        feedbackFrom: this.feedbackFrom.get(order.id) ?? station.id,
      });
      return target;
    }
    const why = !target
      ? summary
      : `${summary} (rework budget of ${this.config.maxRework} exhausted)`;
    // The feedback stays on the order so a retry from an earlier station can use it.
    if (selfRework && order.feedback) {
      // Same rule as above: what the reviewer/gate asked for must survive a
      // "nothing was built" at the rework station; its source stays as it was.
      if (!order.feedback.endsWith(fb)) {
        this.store.updateOrder(order.id, { feedback: tailBytes(`${order.feedback}\n\n${fb}`, FEEDBACK_CAP) });
      }
      this.failOrder(order, station.id, why, this.feedbackSource(order.id) ?? undefined);
    } else {
      this.feedbackFrom.set(order.id, station.id);
      this.store.updateOrder(order.id, { feedback: fb });
      this.failOrder(order, station.id, why, station.id);
    }
    return null;
  }

  private failOrder(order: WorkOrder, station: string | null, reason: string, feedbackFrom?: string): void {
    const error = station ? `${station}: ${reason}` : reason;
    this.store.updateOrder(order.id, { status: 'failed', error });
    this.event(order.id, 'order.failed', {
      station, error, ...(feedbackFrom ? { feedbackFrom } : {}),
    });
  }

  /** Which station produced the order's current feedback (survives restarts via the event log). */
  private feedbackSource(orderId: string): string | null {
    const cached = this.feedbackFrom.get(orderId);
    if (cached) return cached;
    const events = this.store.listEvents({ orderId, limit: 10000 });
    for (let i = events.length - 1; i >= 0; i--) {
      const from = events[i].data.feedbackFrom;
      if (typeof from === 'string' && from) return from;
    }
    return null;
  }

  // -------------------------------------------------------- station execution

  private execute(order: WorkOrder, station: StationConfig, run: StationRun, job: Job): Promise<StationResult> {
    switch (station.kind) {
      case 'agent': return this.runAgent(order, station, run, job);
      case 'review': return this.runReview(order, station, run, job);
      case 'gate': return this.runGate(order, station, job);
      case 'ship': return this.runShip(order, station, job);
      default: throw new Error(`station "${station.id}" has unsupported kind "${String(station.kind)}"`);
    }
  }

  private runner(station: StationConfig): Runner {
    const name = station.runner ?? this.config.runner;
    const injected = this.runnerOverrides[name];
    if (injected) return injected;
    let runner = this.runnerCache.get(name);
    if (!runner) {
      const cfg = this.config.runners?.[name];
      if (!cfg) throw new Error(`runner "${name}" is not configured`);
      // Relative mock script paths resolve against <repo>/.foundry (next to factory.json).
      runner = createRunner(cfg, foundryDir(this.config.repo));
      this.runnerCache.set(name, runner);
    }
    return runner;
  }

  private async prompt(order: WorkOrder, station: StationConfig): Promise<string> {
    const template = station.prompt ?? '';
    let diff = '';
    if (/\{\{\s*diff\s*\}\}/.test(template) && order.workspace) {
      diff = await diffAgainstBase(order.workspace, this.config.baseBranch, PROMPT_DIFF_CAP, order.baseSha);
    }
    return renderPrompt(template, {
      title: order.title, request: order.request, orderId: order.id,
      feedback: order.feedback ?? '', diff,
      artifact: (id) => this.store.latestOutput(order.id, id) ?? '',
    });
  }

  private async callRunner(
    order: WorkOrder, station: StationConfig, run: StationRun, job: Job, writes: boolean,
  ): Promise<{ text: string; costUsd: number }> {
    const workspace = this.workspaceOf(order);
    const runner = this.runner(station);
    const prompt = await this.prompt(order, station);
    if (job.controller.signal.aborted) return { text: '', costUsd: 0 };
    const result = await runner.run({
      prompt, cwd: workspace, writes,
      timeoutSec: station.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      signal: job.controller.signal,
      onLog: (line) => {
        if (job.controller.signal.aborted) return;
        this.event(order.id, 'station.log', {
          station: station.id, runId: run.id, line: String(line).slice(0, LOG_LINE_CAP),
        });
      },
      meta: { orderId: order.id, station: station.id, attempt: run.attempt, kind: station.kind },
    });
    const text = typeof result?.text === 'string' ? result.text : '';
    const cost = typeof result?.costUsd === 'number' && Number.isFinite(result.costUsd) && result.costUsd > 0
      ? result.costUsd : 0;
    return { text, costUsd: cost };
  }

  private async runAgent(order: WorkOrder, station: StationConfig, run: StationRun, job: Job): Promise<StationResult> {
    const writes = station.writes === true;
    const { text, costUsd } = await this.callRunner(order, station, run, job, writes);
    if (job.controller.signal.aborted) return { outcome: 'pass', summary: '', output: text, costUsd };
    if (writes && !(await hasChanges(this.workspaceOf(order), this.config.baseBranch))) {
      return {
        outcome: 'fail', summary: 'nothing was built: the workspace has no changes', output: text, costUsd,
        feedback: NOTHING_BUILT, selfRework: true,
      };
    }
    return { outcome: 'pass', summary: oneLine(text, 'done'), output: text, costUsd };
  }

  private async runReview(order: WorkOrder, station: StationConfig, run: StationRun, job: Job): Promise<StationResult> {
    const { text, costUsd } = await this.callRunner(order, station, run, job, false);
    const verdict = parseVerdict(text);
    if (verdict === 'pass') return { outcome: 'pass', summary: 'review passed', output: text, costUsd };
    if (verdict === 'fail') {
      const first = text.split('\n').map((l) => l.trim()).find((l) => l && !/^VERDICT:/i.test(l));
      return {
        outcome: 'fail', summary: first ? oneLine(`review failed: ${first}`, '') : 'review failed', output: text, costUsd,
      };
    }
    return {
      outcome: 'fail', summary: 'reviewer gave no verdict', output: text, costUsd,
      feedback: text.trim()
        ? `${text}\n\n(The reviewer gave no VERDICT line, which counts as a failed review.)`
        : 'The reviewer gave no verdict.',
    };
  }

  private async runGate(order: WorkOrder, station: StationConfig, job: Job): Promise<StationResult> {
    const commands = (station.commands ?? []).filter((c) => typeof c === 'string' && c.trim());
    if (commands.length === 0) {
      return { outcome: 'pass', summary: 'no commands configured', output: '', costUsd: 0 };
    }
    const workspace = this.workspaceOf(order);
    const timeoutSec = station.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    let log = '';
    for (const command of commands) {
      if (job.controller.signal.aborted) break;
      this.event(order.id, 'station.log', { station: station.id, line: `$ ${command}`.slice(0, LOG_LINE_CAP) });
      const r = await runShell(command, {
        cwd: workspace,
        env: { ...process.env, ...station.env, FOUNDRY_ORDER: order.id, FOUNDRY_STATION: station.id },
        signal: job.controller.signal, timeoutSec, maxOutputBytes: GATE_OUTPUT_CAP,
      });
      const body = r.combined.endsWith('\n') || r.combined === '' ? r.combined : `${r.combined}\n`;
      if (r.aborted) {
        log = tailBytes(`${log}$ ${command}\n${body}[cancelled]\n`, GATE_OUTPUT_CAP);
        break;
      }
      let failure: string | null = null;
      if (r.timedOut) failure = `timed out after ${timeoutSec}s`;
      else if (r.code !== 0) failure = r.code === null ? `was killed by ${r.signal ?? 'a signal'}` : `exited with code ${r.code}`;
      log = tailBytes(`${log}$ ${command}\n${body}[${failure ?? 'exit 0'}]\n`, GATE_OUTPUT_CAP);
      if (failure) {
        return { outcome: 'fail', summary: oneLine(`\`${command}\` ${failure}`, 'gate failed'), output: log, costUsd: 0 };
      }
    }
    return {
      outcome: 'pass', output: log, costUsd: 0,
      summary: `${commands.length} command${commands.length === 1 ? '' : 's'} passed`,
    };
  }

  private async runShip(order: WorkOrder, station: StationConfig, job: Job): Promise<StationResult> {
    const workspace = this.workspaceOf(order);
    const repo = this.config.repo;
    const base = this.config.baseBranch;
    const aborted: StationResult = { outcome: 'pass', summary: '', output: '', costUsd: 0 };
    if (job.controller.signal.aborted) return aborted;

    const committed = await commitAll(workspace, `${order.title}\n\nWork order ${order.id}`);
    const sha = committed ?? await headSha(workspace);
    const beyond = committed !== null || await branchHasCommitsBeyond(repo, order.branch, base);
    // No commits beyond base means one of two things: the branch never got
    // any (nothing to ship), or its commits are already in base — an earlier
    // ship run merged them and was interrupted before the order was recorded
    // as shipped. The recorded fork point tells them apart.
    const alreadyInBase = !beyond && order.baseSha !== null && sha !== order.baseSha
      && await isAncestor(repo, sha, base);
    if (!beyond && !alreadyInBase) {
      return {
        outcome: 'fail', summary: `nothing to ship: ${order.branch} has no changes beyond ${base}`, output: '', costUsd: 0,
      };
    }
    let output = committed
      ? `Committed ${sha} on ${order.branch}.\n`
      : `Nothing new to commit; ${order.branch} is at ${sha}.\n`;
    if (alreadyInBase) {
      output += `${sha} is already in ${base}.\n`;
      return {
        outcome: 'pass', summary: `${sha.slice(0, 10)} is already merged into ${base}`, output, costUsd: 0,
        commit: sha, merged: true,
      };
    }
    if (job.controller.signal.aborted) return { ...aborted, output, commit: sha };

    if (station.shipMode === 'merge') {
      // mergeIntoBase queues behind other orders' merges. A cancel is honoured
      // until this order's turn comes; a merge that has started is allowed to
      // finish, and the worker then records the order as shipped.
      const merged = await mergeIntoBase(
        repo, order.branch, base, `Merge ${order.branch}: ${order.title}`, job.controller.signal,
      );
      if (!merged.ok) {
        return { outcome: 'fail', summary: oneLine(merged.reason, 'merge refused'), output: `${output}${merged.reason}\n`, costUsd: 0 };
      }
      output += merged.fastForward
        ? `Fast-forwarded ${base} to ${merged.sha}.\n`
        : `Merged into ${base} as ${merged.sha}.\n`;
      return { outcome: 'pass', summary: `merged ${sha.slice(0, 10)} into ${base}`, output, costUsd: 0, commit: sha, merged: true };
    }
    return { outcome: 'pass', summary: `committed ${sha.slice(0, 10)} on ${order.branch}`, output, costUsd: 0, commit: sha };
  }

  // ----------------------------------------------------------------- helpers

  private station(id: string): StationConfig | undefined {
    return this.config.line.find((s) => s.id === id);
  }

  private workspaceOf(order: WorkOrder): string {
    return order.workspace ?? join(foundryDir(this.config.repo), 'workspaces', order.id);
  }

  private mustGet(orderId: string): WorkOrder {
    const order = typeof orderId === 'string' ? this.store.getOrder(orderId) : null;
    if (!order) throw new EngineError('not_found', `unknown work order: ${String(orderId)}`);
    return order;
  }

  /** Closes a run and announces it. First close wins in the store, so a duplicate is not announced. */
  private finish(
    run: StationRun, r: { outcome: RunOutcome; summary: string; output: string; costUsd: number },
  ): StationRun {
    const done = this.store.finishRun(run.id, {
      outcome: r.outcome, summary: r.summary, output: r.output, costUsd: r.costUsd,
    });
    if (done.outcome === r.outcome && done.summary === r.summary) {
      this.event(run.orderId, 'station.finished', {
        station: run.station, attempt: run.attempt, runId: run.id, outcome: done.outcome, summary: done.summary,
        durationMs: (done.finishedAt ?? Date.now()) - done.startedAt, costUsd: done.costUsd,
      });
    }
    return done;
  }

  private tryFinish(run: StationRun, outcome: RunOutcome, summary: string): void {
    try {
      this.finish(run, { outcome, summary, output: '', costUsd: 0 });
    } catch (err) {
      this.internalError(err);
    }
  }

  private closeOpenRuns(orderId: string, outcome: RunOutcome, summary: string): number {
    let closed = 0;
    for (const run of this.store.listRuns(orderId)) {
      if (run.outcome !== null) continue;
      this.finish(run, { outcome, summary, output: '', costUsd: 0 });
      closed++;
    }
    return closed;
  }

  /** Writes an event and re-emits it. Never throws: a broken listener or a closed store must not wedge an order. */
  private event(orderId: string | null, type: string, data: Record<string, unknown>): void {
    let ev: FactoryEvent;
    try {
      ev = this.store.addEvent(orderId, type, data);
    } catch {
      return;   // store closed (shutdown); nothing to announce to
    }
    try {
      this.emit('event', ev);
    } catch (err) {
      this.internalError(err);
    }
  }

  private internalError(err: unknown): void {
    try {
      this.store.addEvent(null, 'factory.error', { message: errorMessage(err) });
    } catch {
      // store closed; nowhere left to report
    }
  }
}
