# Foundry — design contract

Foundry is a software factory. A requester submits a **work order** (a plain
language request against a git repository). The order moves down a **line** of
**stations**. Agents do the work; deterministic gates and independent review
decide whether it advances, loops back for rework, or fails. What leaves the
line is a commit that passed every gate, with a full audit trail.

The thing that makes a factory (vs. one agent in a terminal) is:

1. **A fixed, inspectable process** — the line is config, not vibes.
2. **Isolation** — every order gets its own git worktree + branch.
3. **Gates that agents cannot talk their way past** — shell commands with exit codes.
4. **Rework loops with a budget** — failure feeds back as input, bounded.
5. **Independent review** — a separate agent run that only sees request + diff.
6. **Durability** — all state in SQLite; the factory resumes after a crash.
7. **Observability** — event log, per-station metrics, yield, cost.
8. **Human control points** — optional approval station; cancel/retry anytime.

## Stack

Node >= 22.18, TypeScript run directly (type stripping; erasable syntax only),
**zero npm dependencies**. `node:sqlite`, `node:http`, `node:child_process`,
`node:test`. Imports use explicit `.ts` extensions. Frontend is static
vanilla HTML/CSS/JS in `web/` (no build step).

## Files and owners

| File | Responsibility |
|---|---|
| `src/types.ts` | Shared contracts (already written — source of truth) |
| `src/config.ts` | `defaultConfig(repo)`, `loadConfig(dir)`, `validateConfig(obj)`; config lives at `<repo>/.foundry/factory.json` |
| `src/store.ts` | `Store` class over SQLite at `<repo>/.foundry/foundry.db` |
| `src/git.ts` | worktree create/remove, diff, commit, merge helpers (execFile, never shell) |
| `src/runners.ts` | `createRunner(cfg, factoryDir)`: claude-code, command, mock |
| `src/engine.ts` | `Engine`: scheduler + station execution + rework + resume |
| `src/server.ts` | `createServer(engine, opts)`: REST + SSE + static `web/` |
| `src/cli.ts` | `foundry init|serve|submit|status|demo` |
| `src/demo.ts` | builds a throwaway sample repo + mock script for the demo |
| `bin/foundry.mjs` | shim: spawns `node --no-warnings src/cli.ts` |
| `web/index.html`, `web/app.js`, `web/style.css` | dashboard |
| `test/*.test.ts` | node:test suites |

## Store API (`src/store.ts`)

```ts
class Store {
  constructor(dbPath: string)            // creates schema; ':memory:' allowed
  createOrder(title: string, request: string, firstStation: string): WorkOrder
  getOrder(id: string): WorkOrder | null
  listOrders(): WorkOrder[]              // newest first
  updateOrder(id: string, patch: Partial<WorkOrder>): WorkOrder
  claimOrder(id: string): WorkOrder | null   // queued -> running, compare-and-set
  claimEngine(owner: {pid, token}, isLive: (holder) => boolean): {ok: true} | {ok: false; holder}
  heartbeatEngine(token: string): boolean; releaseEngine(token: string): void; engineLock(): EngineLock | null
  startRun(orderId: string, station: string): StationRun   // computes attempt
  finishRun(runId: number, r: {outcome: RunOutcome; summary: string; output: string; costUsd: number}): StationRun
  listRuns(orderId: string): StationRun[]                  // oldest first
  latestOutput(orderId: string, station: string): string | null  // latest *passed* run output
  addEvent(orderId: string | null, type: string, data: object): FactoryEvent
  listEvents(opts: {orderId?: string; afterId?: number; limit?: number}): FactoryEvent[]
  metrics(): Metrics
  close(): void
}
```

Order ids are `wo-0001`, `wo-0002`, … (monotonic, from a counter table).
Timestamps are `Date.now()` ms.

## Engine API (`src/engine.ts`)

```ts
class Engine extends EventEmitter {       // emits 'event' (FactoryEvent) for every store event
  constructor(config: FactoryConfig, store: Store, opts?: { runners?: Record<string, Runner> })
  readonly config: FactoryConfig; readonly store: Store
  start(): void                // claim the store's engine slot, recover, begin scheduling (idempotent);
                               // throws EngineError('invalid_state') if another live engine owns the store
  stop(): Promise<void>        // abort in-flight runs, wait for them to settle
  submit(title: string, request: string): WorkOrder
  cancel(orderId: string): WorkOrder
  retry(orderId: string, fromStation?: string): WorkOrder   // failed/cancelled -> queued
  decide(orderId: string, approve: boolean, note?: string): WorkOrder  // awaiting_human only
  diff(orderId: string): string           // fork point..order branch, including uncommitted
  diffAsync(orderId: string, maxBytes?: number): Promise<string>   // same, non-blocking (HTTP API)
  idle(): Promise<void>        // resolves when nothing is queued or running (tests)
}
```

### Order lifecycle

- `submit` → status `queued`, station = first station. Scheduler picks queued
  orders oldest-first up to `config.concurrency`.
- On first pickup create the worktree: `<repo>/.foundry/workspaces/<id>` on
  branch `foundry/<id>` from `baseBranch`; the fork point is recorded as
  `order.baseSha` (diffs and "already merged" detection use it). `.foundry/` must be ignored by the
  target repo: `foundry init` appends `.foundry/` to `.git/info/exclude`.
- Run stations in order from `order.station`. For each: `startRun`, emit
  `station.started`, execute, `finishRun`, emit `station.finished`.
- **agent**: render prompt, call runner. Output text is the station artifact.
  If `writes`, the agent edits files in the workspace. Runner throws → outcome
  `error` → order `failed` (with `error`). Empty workspace diff after a
  `writes` station is a `fail` (nothing was built) and counts as rework to
  itself.
- **gate**: run each command with `sh -c` in the workspace, capture combined
  output (cap 200 KB, keep tail), timeout → fail. All exit 0 → pass.
- **review**: runner with `writes:false`. Verdict parsing: the last line
  matching `/^VERDICT:\s*(PASS|FAIL)\b/im` decides; no verdict line → `fail`
  with summary "reviewer gave no verdict".
- **human**: set status `awaiting_human`, release the slot. `decide(true)`
  → run recorded `pass`, order re-queued at the next station.
  `decide(false, note)` → treated as a fail with `note` as feedback.
- **ship**: `git add -A && git commit` in the workspace (author
  `Foundry <foundry@localhost>`, message `<title>\n\nWork order <id>`); if
  nothing to commit and branch has no commits beyond base → fail. `merge`
  mode then merges the branch into `baseBranch` in the main repo **only if the
  main checkout is on baseBranch and clean**, otherwise the ship run fails with a
  clear summary (the order branch still holds the commit). Merges into the
  main checkout are serialized. Ship is re-runnable: if the branch has commits
  since `baseSha` that are already in `baseBranch` (an earlier ship merged and
  was interrupted) the run passes. If a cancel/stop arrives after the merge
  landed, the order is still recorded `shipped`. On success: status
  `shipped`, `commit` set, worktree removed (branch kept).
- **Failure of gate/review/human-reject**: if the station has `reworkTo` and
  `order.reworkCount < config.maxRework`: increment `reworkCount`, set
  `feedback` to the failing output (cap 20 KB tail), emit `order.rework`,
  continue from `reworkTo`. Otherwise order → `failed`.
- `feedback` is cleared once the order passes the station that produced it.
- **cancel**: abort the in-flight run (AbortSignal; runners must kill their
  child process tree), status `cancelled`. Workspace kept for inspection.
- **retry**: only from `failed`/`cancelled`; resets `error`, re-queues at
  `fromStation ?? order.station`; does not reset `reworkCount` budget — it
  adds a fresh budget by setting `reworkCount` to 0.
- **Recovery** (`start()`): orders left `running` become `queued` at the same
  station; their unfinished runs are closed as `error` "interrupted". Missing
  worktrees are recreated from the order branch if it exists.
- Every state change writes an event; the engine re-emits it.

### Prompt placeholders

`{{title}}`, `{{request}}`, `{{orderId}}`, `{{feedback}}` (empty string when
none), `{{diff}}` (cap 60 KB), `{{artifact:<stationId>}}` (latest passed
output of that station, or empty). Unknown placeholders are left as-is.
Substitution is single-pass (values are never re-scanned for placeholders).

### Default line (`defaultConfig`)

`spec` (agent, read-only: turn request into acceptance criteria) →
`plan` (agent, read-only) → `build` (agent, writes) →
`verify` (gate, commands default `[]` filled by init auto-detect:
`npm test` if package.json has a test script, `pytest` if pyproject/pytest.ini,
`cargo test`, `go test ./...`; reworkTo build) →
`review` (review, reworkTo build) → `ship` (ship, branch mode).
`concurrency: 2`, `maxRework: 3`, runner `claude` = `{type:'claude-code'}`.
A `human` approval station is not in the default line; README shows how to add one.

## Runners (`src/runners.ts`)

- **claude-code**: spawn `claude -p --output-format stream-json --verbose`
  with prompt on stdin, `cwd` = workspace. `writes:true` →
  `--permission-mode acceptEdits --allowedTools "Read,Glob,Grep,Edit,Write,Bash"`;
  `writes:false` → `--tools "Read,Glob,Grep" --allowedTools "Read,Glob,Grep"
  --setting-sources user --strict-mcp-config` (no settings, hooks, CLAUDE.md
  or MCP servers from the agent-written workspace). Pass `--model` /
  `--max-turns` when configured. Parse stream-json lines: forward assistant
  text and tool-use names to `onLog`; final `result` message gives `result`
  text and `total_cost_usd`. Non-zero exit or `is_error` → throw.
  Check `claude --help` in this environment for the exact flags before coding.
- **command**: `sh -c <command>` with prompt on stdin, stdout is the text.
  Env gets `FOUNDRY_ORDER`, `FOUNDRY_STATION`, `FOUNDRY_WRITES`.
- **mock**: `script` is a JS module path (relative to the factory dir)
  default-exporting `async (req) => string | {text, costUsd}`; it may write
  files in `req.cwd`. Without a script, returns a canned answer per kind
  (review → "VERDICT: PASS").
- All runners honour `signal` and `timeoutSec` (kill process group: spawn
  with `detached:true`, `process.kill(-pid)`).

## HTTP API (`src/server.ts`)

Binds `127.0.0.1` by default. JSON everywhere. Errors: `{error: string}` with
4xx/5xx. Reject non-JSON content types on POST and bodies > 1 MB. Reject
requests whose `Host` header is not localhost/127.0.0.1/[::1] (DNS rebinding)
unless `--host` was set explicitly; reject cross-origin POSTs (Origin header
present and not same-origin) and cross-site GETs of `/api/*` (Origin not
same-origin, or `Sec-Fetch-Site` other than `same-origin`/`none`). The diff
route is async and capped (2 MB). SSE: replay is paged with backpressure and
limited to the newest 5000 events; a subscriber whose unsent backlog exceeds
1 MB is dropped; at most 64 concurrent streams (503 beyond).

| Method | Path | Body / result |
|---|---|---|
| GET | `/api/factory` | `{config, metrics}` |
| GET | `/api/orders` | `WorkOrder[]` |
| POST | `/api/orders` | `{title, request}` → `WorkOrder` (201) |
| GET | `/api/orders/:id` | `{order, runs, events}` |
| GET | `/api/orders/:id/diff` | `{diff}` |
| POST | `/api/orders/:id/cancel` | → `WorkOrder` |
| POST | `/api/orders/:id/retry` | `{fromStation?}` → `WorkOrder` |
| POST | `/api/orders/:id/decision` | `{approve, note?}` → `WorkOrder` |
| GET | `/api/events?after=<id>` | `FactoryEvent[]` |
| GET | `/api/stream` | SSE; each message `data: <FactoryEvent JSON>`; honours `Last-Event-ID` |
| GET | `/*` | static files from `web/` (no path traversal) |

`createServer(engine, {port, host}) → {listen(): Promise<{port}>, close(): Promise<void>}`.

## Dashboard (`web/`)

Single page, no framework, no external requests (no CDNs, no web fonts).
Must work light and dark (`prefers-color-scheme`), responsive to 380 px.
All dynamic text inserted with `textContent` (order text is untrusted).

- **Header**: factory name, repo, live connection indicator, "New work order".
- **Metrics strip**: shipped, in progress, first-pass yield, avg cycle time,
  rework rate, cost.
- **Line board**: one column per station in order, plus Done (shipped) and
  Stopped (failed/cancelled). Order cards show id, title, status, rework
  count, a running indicator. Station header shows pass/fail counts.
- **Order drawer** (click a card; deep link `#/orders/wo-0001`): request,
  status, actions (Cancel / Retry / Approve / Reject with note — shown only
  when valid), station timeline (each run: attempt, outcome, duration,
  summary, expandable output), Diff tab (monospace, +/- coloured), Events tab.
- **New order dialog**: title + request, submit.
- Live via `EventSource('/api/stream')`; on any event refetch affected data
  (debounced). Reconnects automatically.

## CLI (`src/cli.ts`)

```
foundry init [repo]            write .foundry/factory.json (auto-detect verify commands)
foundry serve [repo] [--port 4317] [--host 127.0.0.1]
foundry submit [repo] --title T --request R | --file path   (talks to store directly; a running server picks it up by polling the store every 2 s)
foundry status [repo]          table of orders + metrics
foundry demo [--port 4317] [--keep]   temp sample repo + mock runner, submits 3 orders, serves dashboard
```

The engine therefore polls the store for new `queued` orders every 2 s in
addition to in-process `submit()`. `repo` resolves to the git top level, so
commands work from any subdirectory. Only one engine may own a store: a second
`foundry serve` on the same repository exits with an error.

## Demo (`src/demo.ts`)

Creates a temp git repo with a tiny JS library (`src/slug.js`,
`test/slug.test.js` using node:test, `package.json` test script). Mock script
behaviour, keyed on order title, so the demo shows every path:

1. "Add truncate helper" — build writes correct code + test; passes first time.
2. "Add titleCase helper" — first build attempt has a bug (test fails at
   `verify` → rework), second attempt fixes it.
3. "Add reverse helper" — build passes tests, review returns VERDICT: FAIL
   once ("no test added"), rework adds the test, then passes.

Mock runs sleep ~600–1500 ms so the board visibly moves.

## Tests (`test/`)

`store.test.ts`, `engine.test.ts` (real git in temp dirs, mock runners
injected: happy path, gate rework, review rework, rework budget exhausted,
human approve/reject, cancel mid-run, retry, crash recovery, concurrency
limit, ship merge mode incl. dirty-main refusal), `server.test.ts` (API,
validation, host/origin checks, static traversal, SSE), `runners.test.ts`
(command runner, timeout + abort kill, mock; claude-code stream-json parsing
tested against a fake `claude` executable put first on PATH),
`config.test.ts`.

`npm test` and `npm run typecheck` must both pass.
