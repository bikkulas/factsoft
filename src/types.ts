// Shared contracts. Every module codes against these; do not change shapes
// without updating DESIGN.md and all consumers. Erasable TS only (no enums,
// no parameter properties, no namespaces): files run directly under Node 22.

export type StationKind = 'agent' | 'gate' | 'review' | 'human' | 'ship';

export interface StationConfig {
  id: string;                 // unique within the line, e.g. "build"
  kind: StationKind;
  title?: string;
  // agent + review: prompt template. Placeholders: {{title}} {{request}}
  // {{artifact:<stationId>}} {{feedback}} {{diff}} {{orderId}}
  prompt?: string;
  writes?: boolean;           // agent may modify the workspace (default false)
  runner?: string;            // runner name override; default factory.runner
  // gate: shell commands run in the workspace (sh -c on POSIX, cmd.exe /c on
  // Windows); all must exit 0
  commands?: string[];
  env?: Record<string, string>;   // gate: extra environment variables for its commands
  timeoutSec?: number;        // per command / per agent run (default 900)
  // gate + review: on failure, send the order back to this station with feedback
  reworkTo?: string;
  // ship: 'branch' leaves the commit on the order branch, 'merge' also
  // merges into the base branch (fast-forward or merge commit)
  shipMode?: 'branch' | 'merge';
}

export interface RunnerConfig {
  type: 'claude-code' | 'command' | 'mock';
  model?: string;             // claude-code
  command?: string;           // command runner: shell command (sh / cmd.exe); prompt on stdin, answer on stdout
  maxTurns?: number;          // claude-code
  script?: string;            // mock: path to a JS module (see DESIGN.md)
}

export interface FactoryConfig {
  name: string;
  repo: string;               // absolute path to the target git repository
  baseBranch: string;
  concurrency: number;        // orders worked at once
  maxRework: number;          // total rework loops allowed per order before it fails
  runner: string;             // default runner name
  runners: Record<string, RunnerConfig>;
  line: StationConfig[];      // ordered stations
}

export type OrderStatus =
  | 'queued' | 'running' | 'awaiting_human' | 'shipped' | 'failed' | 'cancelled';

export interface WorkOrder {
  id: string;                 // short id, e.g. "wo-0007"
  title: string;
  request: string;            // what the requester asked for, free text
  status: OrderStatus;
  station: string | null;     // station the order is at (or will resume at)
  reworkCount: number;
  feedback: string | null;    // latest gate/review/human feedback for the rework station
  branch: string;             // foundry/<id>
  workspace: string | null;   // absolute path of its git worktree
  commit: string | null;      // shipped commit sha
  baseSha: string | null;     // commit the order branch forked from (set at first pickup)
  error: string | null;
  costUsd: number;
  createdAt: number; updatedAt: number; finishedAt: number | null;
}

export type RunOutcome = 'pass' | 'fail' | 'error' | 'cancelled';

export interface StationRun {
  id: number;
  orderId: string;
  station: string;
  attempt: number;            // 1-based per (order, station)
  outcome: RunOutcome | null; // null while running
  summary: string | null;     // one line: why it passed/failed
  output: string | null;      // artifact text / gate log / review findings
  costUsd: number;
  startedAt: number; finishedAt: number | null;
}

export interface FactoryEvent {
  id: number;
  ts: number;
  orderId: string | null;
  type: string;               // order.created, station.started, station.finished,
                              // station.log, order.rework, order.awaiting_human,
                              // order.shipped, order.failed, order.cancelled, factory.*
  data: Record<string, unknown>;
}

export interface RunnerRequest {
  prompt: string;
  cwd: string;
  writes: boolean;
  timeoutSec: number;
  signal: AbortSignal;
  onLog: (line: string) => void;
  // context for mock/scripted runners
  meta: { orderId: string; station: string; attempt: number; kind: StationKind };
}
export interface RunnerResult { text: string; costUsd: number }
export interface Runner { run(req: RunnerRequest): Promise<RunnerResult> }

export interface Metrics {
  total: number; queued: number; running: number; awaitingHuman: number;
  shipped: number; failed: number; cancelled: number;
  firstPassYield: number | null;   // shipped with reworkCount 0 / shipped
  reworkRate: number | null;       // avg rework loops per finished order
  avgCycleMs: number | null;       // created -> shipped
  totalCostUsd: number;
  stations: Array<{ station: string; runs: number; pass: number; fail: number; avgMs: number | null }>;
}
