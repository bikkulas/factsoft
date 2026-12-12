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
vanilla HTML/CSS/JS in `web/` (no build step). `typescript` and `@types/node`
are development dependencies (typecheck only).

Platforms: Linux, macOS and Windows (native: no WSL, no Git Bash). Everything
platform-specific is decided in `src/platform.ts`; other modules call it
(or ask its `isWindows`) and never read `process.platform` themselves.

## Files and owners

| File | Responsibility |
|---|---|
| `src/types.ts` | Shared contracts (already written — source of truth) |
| `src/config.ts` | `defaultConfig(repo)`, `loadConfig(dir)`, `validateConfig(obj)`; config lives at `<repo>/.foundry/factory.json` |
| `src/store.ts` | `Store` class over SQLite at `<repo>/.foundry/foundry.db` |
| `src/git.ts` | worktree create/remove, diff, commit, merge helpers (execFile, never shell) |
| `src/platform.ts` | The Windows/POSIX seam: shell for command lines, program lookup (PATH x PATHEXT, the absolute path of git), no program lookup in the current directory, UNC detection, batch-file spawning, process-tree kill, pid liveness, path comparison, retried removal/rename, git long-path environment |
| `src/runners.ts` | `createRunner(cfg, factoryDir)`: claude-code, command, mock; `runProcess` / `runShell` |
| `src/engine.ts` | `Engine`: scheduler + station execution + rework + resume |
| `src/server.ts` | `createServer(engine, opts)`: REST + SSE + static `web/` |
| `src/cli.ts` | `foundry init|serve|submit|status|demo` |
| `src/demo.ts` | builds a throwaway sample repo + mock script for the demo |
| `bin/foundry.mjs` | shim: spawns `node --no-warnings src/cli.ts` |
| `web/index.html`, `web/app.js`, `web/style.css` | dashboard |
| `test/*.test.ts` | node:test suites; `test/helpers.ts` holds the cross-platform fixtures |
| `scripts/ci-*.mjs`, `.github/workflows/ci.yml` | CI on ubuntu-latest + windows-latest (plus the Windows installer and update test); failing tests become `::error::` annotations |
| `desktop/` | The Windows desktop app: an Electron shell around the same core and dashboard (see Desktop app) |
| `scripts/release-version.mjs`, `.github/workflows/release.yml` | Builds, smoke- and update-tests and publishes the Windows installer and its update feed files |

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
  holdProcessLock(): 'held' | 'busy' | 'none'; hasProcessLock(): boolean; releaseProcessLock(): void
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

**Who owns the database.** `holdProcessLock` takes an exclusive SQLite lock on
`<db>.lock` (a connection of its own with an open `BEGIN EXCLUSIVE`), which
the operating system releases when the process ends, however it ends. That
lock decides whether another engine is alive: `Engine.start()` refuses when it
is `busy`, and takes over whatever row is in `engine_lock` when it gets the
lock itself. The `engine_lock` row (pid, token, heartbeat) names the holder in
the error message, tells two engines in one process apart, and is the only
rule for an in-memory store, which has no lock file (pid alive and heartbeat
younger than 10 minutes). `close()` releases the lock.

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
- **gate**: run each command through the platform shell (`runShell`: `sh -c`,
  or `cmd.exe /d /s /c` on Windows) in the workspace, with the station's
  optional `env` added to the environment; capture combined output (cap
  200 KB, keep tail), timeout → fail. All exit 0 → pass.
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
  On Windows `claude` is resolved through PATH x PATHEXT (never the
  workspace): `claude.exe` is spawned directly, the npm shim `claude.cmd`
  through `cmd.exe` (see Platform layer).
- **command**: the command line through the platform shell (`runShell`) with
  prompt on stdin, stdout is the text.
  Env gets `FOUNDRY_ORDER`, `FOUNDRY_STATION`, `FOUNDRY_WRITES`.
- **mock**: `script` is a JS module path (relative to the factory dir)
  default-exporting `async (req) => string | {text, costUsd}`; it may write
  files in `req.cwd`. Without a script, returns a canned answer per kind
  (review → "VERDICT: PASS").
- All runners honour `signal` and `timeoutSec` and kill the whole process
  tree (`killProcessTree`, see Platform layer).

## Platform layer (`src/platform.ts`)

The decision functions take the platform as a parameter, so the Windows rules
are unit-tested on every machine (`test/platform.test.ts`); CI runs the real
thing on `windows-latest`.

- **Shell** — `shellSpawn(command)`: POSIX `sh -c <command>`; Windows
  `%ComSpec% /d /s /c "<command>"` spawned with `windowsVerbatimArguments`.
  `/s` makes cmd strip exactly the outer quotes, so the operator's own quoting
  (`"C:\Program Files\x.exe" "a b"`) reaches the program intact; `/d` skips
  registry AutoRun. Commands are operator config in the platform's own shell
  syntax; Foundry does not translate between shells.
- **Program lookup** — `resolveCommand(name)`: POSIX PATH; Windows PATH x
  PATHEXT (an extension-less file is not a program there, so npm's `claude`
  sh script is skipped in favour of `claude.cmd`). The current directory and
  relative PATH entries are never searched: runs start in a workspace an
  agent may have written to. Environment names are matched case-insensitively
  on Windows (`Path`).
- **Nothing is started from the workspace by name.** Windows itself looks in
  the child's directory first for a bare program name: libuv when Node
  spawns, cmd.exe for every command. So (1) `gitProgram()` resolves git once
  per PATH value and `git()` / `gitSync()` spawn that absolute path (git
  missing is a `GitError`, never a fallback to the bare name); (2)
  `childEnv(env)` adds `NoDefaultCurrentDirectoryInExePath=1`, the switch
  Windows offers for this, to the environment of every git call and of every
  `runProcess` child (gates, command runner, claude and its batch shim); (3)
  `platform.ts` sets the same variable in `process.env` when it loads, which
  is what libuv's own lookup consults. Operators therefore name a script in
  the repository with its directory (`.\build.cmd`), as on POSIX. Only
  `git.ts`, `runners.ts`, `platform.ts` and the desktop's `prereqs.ts` start
  child processes, always with `windowsHide: true` (a test checks both).
- **UNC paths** — cmd.exe cannot use `\\server\share\…` as its directory and
  runs the command in `%SystemRoot%` instead. `shellCwdProblem(cwd)` says so in
  words; `runShell` and the claude runner (when claude is a batch shim) reject
  with it, and the entry points (`foundry` commands, the desktop's
  `inspectRepo`) refuse such a repository up front, advising a mapped drive.
- **Starting a program** — `commandSpawn(file, args)`: direct spawn (argument
  array, no shell) except for Windows `.cmd`/`.bat`, which CreateProcess
  cannot run and Node refuses without a shell (CVE-2024-27980). Those run as
  `cmd.exe /d /s /v:off /c ""file" "arg" …"` with every argument
  double-quoted by us (trailing backslashes doubled). Inside quotes cmd only
  interprets `"`, `%VAR%` and `!VAR!`, and a batch file re-expands its
  arguments (`%*`), so a value containing `"`, `%`, `!` or a control
  character is refused with an error instead of escaped by guesswork. Prompts
  never go on a command line.
- **Killing** — `killProcessTree(child, signal)`: POSIX children are spawned
  `detached` (own process group) and the group is signalled (SIGTERM, SIGKILL
  after 2 s, give up on the pipes 2 s later). Windows children are *not*
  detached (a detached child has no console and each console program under it
  would open its own window); the tree is terminated with
  `taskkill /pid N /T /F` at once — there is no signal a console program
  could handle — and a child that has already exited is never targeted (pid
  reuse).
- **Engine lock** — an operating-system file lock (see Store API), because a
  pid proves nothing on Windows: pids are recycled quickly, a forced kill, an
  installer upgrade or a logoff runs no handler, and `pidAlive(pid)`
  (`process.kill(pid, 0)`: ESRCH → dead, EPERM → alive) is true for whatever
  process has the number now. `pidAlive` remains the rule for in-memory stores.
- **Paths** — `canonicalPath` / `samePath` (`realpath.native`: symlinks, 8.3
  short names, letter case; compared case-insensitively on Windows) wherever a
  path from git (`C:/Users/…`) is compared with one from Node. Paths handed to
  git are passed as separate arguments and need no conversion.
- **Locked and read-only files** — on Windows `removePath` (worktree
  removal, demo cleanup, scratch index), when its first attempt fails, clears
  the read-only attribute below the path (git's object files have it; in the
  packaged desktop app the demo repository was otherwise left behind) and
  retries for a few seconds while an exiting process lets go; `replaceFile` retries the atomic
  config rename. Every `Store` is closed before its directory is removed:
  an open SQLite file cannot be deleted there.
- **Long paths** — `gitPlatformEnv` adds `core.longpaths=true` through
  `GIT_CONFIG_COUNT/KEY/VALUE` to every git call and to the environment of
  gates and runners; the user's git config is not modified.
- **Line endings** — Foundry never sets `core.autocrlf` on a user's
  repository; diffs come from git's index, which is normalised. The demo
  repository and the test repositories set `core.autocrlf=false` so their
  byte-exact content does not depend on the machine's git defaults; the
  repository's `.gitattributes` pins its own files to LF.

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

`ServerOptions.token` (at least 16 characters): when set, every `/api/*`
request must carry it as the cookie `foundry_token` or the header
`X-Foundry-Token` (compared in constant time), else 401; static files need
none. It is checked after the Host/Origin rules and does not replace them.
The CLI sets no token; the desktop app always does.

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
| GET | `/*` | static files from `web/` (no path traversal; also refuses the names Windows aliases to other files: `:` streams and drives, trailing dots/spaces, device names, 8.3 short names) |

`createServer(engine, {port, host, webDir, token}) → {listen(): Promise<{port}>, close(): Promise<void>}`.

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
foundry serve [repo] [--port 4317] [--host 127.0.0.1] [--allow-tracked-config]
foundry submit [repo] --title T --request R | --file path   (talks to store directly; a running server picks it up by polling the store every 2 s)
foundry status [repo]          table of orders + metrics
foundry demo [--port 4317] [--keep]   temp sample repo + mock runner, submits 3 orders, serves dashboard
```

The engine therefore polls the store for new `queued` orders every 2 s in
addition to in-process `submit()`. `repo` resolves to the git top level, so
commands work from any subdirectory. Only one engine may own a store: a second
`foundry serve` on the same repository exits with an error.

`serve` asks git what it tracks under `.foundry/` (`trackedFoundryFiles`).
Foundry never commits that directory, so a tracked file was written by
whoever made the commit: anything other than `factory.json` (a database with
queued orders) is refused; a tracked `factory.json` is refused unless
`--allow-tracked-config` is given. A repository on a UNC path is refused.

The config file may start with a UTF-8 byte order mark (`parseJson`; also
`package.json` in `detectVerifyCommands`). `loadConfig` asks git for the
checked-out branch only when the file names no `baseBranch`.

Stopping `serve` / `demo`: SIGINT or SIGTERM; on Windows SIGINT (Ctrl+C),
SIGBREAK and SIGHUP (console closed) — there is no SIGTERM, and a process
killed from outside gets no chance to clean up. A parent that spawned the CLI
with an IPC channel sends `"shutdown"` (or `{type: "shutdown"}`), or
disconnects: the graceful stop for a desktop shell on every platform.
`bin/foundry.mjs` passes the channel through and, on Windows, does not
forward console signals (the child receives them itself; forwarding would
terminate it).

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

The demo must work inside a packaged desktop app, where neither `node` nor
`npm` is on PATH: the mock script is loaded in-process, and the verify gate is
`"<process.execPath>" --test` (what the sample's `npm test` runs), with
`ELECTRON_RUN_AS_NODE=1` in the gate's `env` when the host is Electron
(`nodeRunEnv`). The sample repository sets `core.autocrlf=false`.

## Desktop app (`desktop/`)

An Electron shell (Electron 45, bundled Node 24, which has `node:sqlite`), in
its own package so the core keeps zero runtime dependencies. `web/` is shared
with the browser mode and is not changed for the app.

| File | Responsibility |
|---|---|
| `src/main.ts` | Main process: window, menu, IPC, factory lifecycle |
| `src/factories.ts` | `inspectRepo` (incl. what has to be confirmed), `initRepo`, `openFactory`, `startDemo` on the core (no Electron) |
| `src/prereqs.ts` | Looks for git and claude; on Windows also in their installers' directories |
| `src/state.ts` | Recent factories, trusted factories and window bounds as JSON files in `userData` |
| `src/validate.ts` | Checks for every IPC argument and for navigation targets (pure) |
| `src/preload.ts` | The bridge: launcher API, or the dashboard's "All factories" button; the update notice on both |
| `src/updates.ts` | Automatic updates (electron-updater): checks, background download, notice, restart, Help menu |
| `src/update-policy.ts` | Update schedule, feed, preferences file, test-feed override, error wording (pure) |
| `src/smoke.ts` | `FOUNDRY_SMOKE=1` self-test, and its update mode (`FOUNDRY_SMOKE_MODE=update`) |
| `launcher/` | The first screen (static HTML/CSS/JS, same look as the dashboard) |
| `scripts/build.mjs` | esbuild: `build/main.mjs` (ESM, core and electron-updater bundled in) and `build/preload.cjs` |
| `scripts/make-icon.mjs`, `assets/` | The icon, drawn and encoded (PNG, ICO) by the script itself |
| `scripts/smoke.mjs`, `scripts/install-check.mjs` | Run the self-test / the installer and report failures as annotations |
| `scripts/update-test.mjs` | End-to-end update test on Windows: second build, local feed, install, update, checks |
| `electron-builder.yml` | NSIS installer, x64, per user, unsigned; `publish` = GitHub Releases (feed only) |

- **Process model.** The engine and the HTTP server run in the main process:
  `createServer(engine, {host: '127.0.0.1', port: 0, webDir, token})`, and the window
  loads `http://127.0.0.1:<port>/`. `token` is 32 random bytes per opened
  factory; before the page loads, the main process sets it on the session as
  an HttpOnly, SameSite=Strict cookie for that origin (removed when the
  factory stops). Loopback is shared by every process and logged-on user of
  the machine, and the window is the only legitimate client. One factory at a time; opening another, going back
  to the launcher and quitting all go through the same stop: `server.close()`,
  `engine.stop()`, `store.close()` (bounded at 15 s), and for the demo the
  removal of its temp repository. If orders are `running` or `queued` the user
  is asked first; they resume through the engine's normal recovery. Windows
  ending the session (`session-end`: logoff, shutdown) emits no quit events;
  the handler starts the same stop so running process trees are killed, and
  the engine's operating-system lock goes with the process either way.
- **Build.** The packaged app contains plain JavaScript only: `src/*.ts` is
  bundled by esbuild, not type-stripped at run time. The main bundle is an ES
  module (the core uses `import.meta` and loads mock scripts with `import()`).
  `web/` is shipped next to the app archive (`resources/web`) and served from
  disk. The demo's verify gate runs `"<Foundry.exe>" --test` with
  `ELECTRON_RUN_AS_NODE=1` (see Demo), so the app needs no Node installation.
  electron-updater is CommonJS and bundled too (a `devDependency`; the
  bundle gets a `require` from `createRequire`), so the app still ships no
  `node_modules`.
- **Window security.** `contextIsolation`, `sandbox`, no `nodeIntegration`,
  no webview. The window may only show the launcher file or the open
  factory's origin (`navigationAllowed`); other web links open in the default
  browser, `window.open` is always denied, every permission request is
  refused. The launcher has a CSP of its own (`default-src 'none'`).
- **IPC.** `ipcMain.handle` channels `launcher:state`, `launcher:start-demo`,
  `launcher:choose-repo`, `launcher:inspect`, `launcher:open`,
  `launcher:remove-recent`, `launcher:open-link`, and `factory:close`, plus
  `update:state`, `update:restart`, `update:download` and `update:later`
  (no arguments) from either page. Each
  checks the sender (top frame of the window, on the launcher URL or on the
  open factory's origin respectively) and validates its arguments
  (`validate.ts`); `launcher:open` re-inspects the folder instead of trusting
  what the page was shown, and `launcher:open-link` takes a name from a fixed
  table, never a URL. The dashboard page gets no API: the preload script only
  adds the "All factories" button to its header, and on both pages draws the
  update notice (DOM styles, so neither page's CSP or `web/` changes) from
  `update:state`, redrawn on the main process's `update:changed`.
- **Trust.** A factory's settings are commands that run as the user, and a
  cloned or copied repository can bring its own. `inspectRepo` therefore
  (1) refuses a repository in which git tracks anything under `.foundry/`
  other than `factory.json`; (2) for a `ready` repository returns
  `configHash` (SHA-256 of the settings text) and, unless the caller's
  `trusted(root, hash)` says this exact file was confirmed before, a
  `trust` request: the gate commands, runner command lines and mock scripts,
  whether the file is tracked by git, and how many orders are already queued
  in the database (read-only query). The launcher shows that in the
  confirmation dialog ("Trust and open", Cancel focused). `launcher:open`
  opens only when its `trust` option equals the hash of what is on disk at
  that moment, `openFactory(root, webDir, approvedHash)` parses the very
  text it hashed, and the approval is then stored in
  `trusted-factories.json` (one hash per repository; a changed file asks
  again). Settings the app writes itself (`initRepo`, after the init plan
  was confirmed) are recorded the same way. The demo is the app's own.
- **Launcher.** Try the demo (disabled, with the reason, when git is
  missing); Open a repository (native folder picker, then `inspectRepo`:
  `ready`, `needs-init` with the plan that `initRepo` would carry out, or
  `problem` in plain words); recent factories; prerequisites. A program that
  is installed but not on this process's PATH (installed after login, or
  Claude Code's `%USERPROFILE%\.local\bin`) is looked up in its installer's
  directory, which is then appended to the process PATH.
- **State.** `userData` (`%APPDATA%\Foundry`): `recent-factories.json`,
  `trusted-factories.json`, `window-state.json` (a saved position is used only while it is on a
  connected display), `update-settings.json`, `main.log`. `FOUNDRY_DESKTOP_USER_DATA` moves it (tests).
  Single instance: a second start focuses the running window.
- **Menu.** File: Open Repository…, Close Factory, Quit. View: Reload, Toggle
  Developer Tools. Help: Restart to Update to X… (once downloaded), Check for
  Updates…, Download Updates Automatically (checkbox), Foundry on GitHub. The
  window title is `<factory name> — Foundry`.
- **Updates.** electron-updater's NSIS updater, feed set in code
  (`update-policy.ts`: GitHub provider, `bikkulas/factsoft`, `releaseType:
  release`, no token); `electron-builder.yml` has the same `publish` block so
  the build writes `app-update.yml` (cache directory) and `latest.yml` +
  `.blockmap` next to the installer. Enabled only when `app.isPackaged` on
  Windows and not in the ordinary self-test. `autoDownload` is off in the
  updater and done by `updates.ts` itself when the preference
  (`update-settings.json`, default on) says so, so a failed download never
  becomes an unhandled rejection; `allowPrerelease`/`allowDowngrade` off,
  `autoInstallOnAppQuit` on ("Later"). Checks: 10 s after launch, every 6 h,
  and Help > Check for Updates…. Automatic checks only log (`main.log`, first
  lines of an error) and change the status; dialogs belong to the manual
  check (up to date / found / error in words from `describeUpdateError`,
  with a button to the Releases page). "Restart to update" (notice or menu):
  `confirmStop('update')` if orders are in progress, the normal factory stop,
  then `quitAndInstall(isSilent, isForceRunAfter)`. While a factory is being
  opened or closed (`transition`) it is postponed with a short dialog
  (outcome `busy`). electron-updater starts the installer without waiting
  and quits on the next tick, so a failed start would be reported after the
  quit had begun: an `InstallGate` (`update-policy.ts`) makes `before-quit`
  wait `INSTALL_SETTLE_MS` (1.5 s) and then quits itself, unless the start
  failed, in which case the app stays open and says so; a missing installer
  file is caught before anything is stopped. The notice's buttons (drawn by
  the preload in the page's DOM) ignore clicks with `isTrusted` false, so
  the page's own script cannot press "Restart to update" or "Download". No `publisherName` (unsigned):
  integrity rests on the sha512 in `latest.yml` over HTTPS. The feed
  override `FOUNDRY_UPDATE_FEED` (generic provider) needs `FOUNDRY_SMOKE=1`
  and a loopback `http:` URL.
- **Self-test.** With `FOUNDRY_SMOKE=1` the app clicks its own "Try the demo"
  button, waits for the three demo orders to ship (two of them after rework),
  checks what the dashboard shows and that a request without the launch
  secret gets 401, goes back to the launcher, then opens a repository of its
  own making that carries foreign factory settings and a queued order (the
  confirmation dialog must list the gate command, a direct `open` must be
  refused, nothing may run before "Trust and open", and a second open must
  not ask again), writes
  `FOUNDRY_SMOKE_RESULT` (JSON: `ok`, `error`, steps, orders, versions) and
  screenshots, and exits 0 or 1. A packaged Windows app has no console, hence
  the file. `scripts/smoke.mjs` runs it against the development build or any
  `Foundry.exe`. On the way it shows a simulated "ready" update (nothing is
  fetched) and checks the notice on the launcher and the dashboard, that it
  stops warning about running orders once none run, and that "Later" hides it.
  With `FOUNDRY_SMOKE_MODE=update` the app instead runs the automatic check
  against the feed, waits until it settles and writes
  `update-<version>.json` next to `FOUNDRY_SMOKE_RESULT` (outcome, new
  version, dialogs shown, whether the launcher still answers, the recent
  factories, whether it was started with the installer's `--updated`); with
  `FOUNDRY_SMOKE_UPDATE_INSTALL=1` and a downloaded update it then takes the
  "Restart to update" path. `scripts/update-test.mjs` drives it (see
  Packaging).
- **Packaging and release.** electron-builder, NSIS one-click installer for
  x64, per user (no elevation), Start-menu and desktop shortcuts, uninstaller,
  `Foundry-Setup-<version>.exe`, appId `com.foundry.app`. Not code-signed.
  `.github/workflows/release.yml` (tag `v*` or manual, `windows-latest`):
  core typecheck and tests, desktop typecheck, build, smoke test of
  `win-unpacked`, silent install with a check of what it created, smoke test
  of the installed app, the update test, all with a read-only token and
  `persist-credentials: false`; the installer, its `.blockmap` and
  `latest.yml`, logs, smoke results and screenshots are uploaded as workflow
  artifacts. A separate `publish` job (`needs`, `contents: write`, ubuntu,
  no checkout, no npm) downloads the three files and runs `gh release
  create` (`--prerelease --latest=false` for a version with a pre-release
  part, from `release-version.mjs`); it fails if the tag exists at another
  commit than `GITHUB_SHA` or the release already has assets (no
  `--clobber`). The concurrency group is the tag, so a tag push and a manual
  run of the same tag never publish side by side. `latest.yml`'s `path`/`url` must equal the uploaded file name
  (`nsis.artifactName`, `Foundry-Setup-${version}.${ext}`, no spaces), which
  the workflow and the update test check. The update test (also a job of
  `ci.yml`): builds V+1 with `-c.extraMetadata.version` into
  `dist-update-test`, compares both `latest.yml` with their files (name,
  size, sha512), serves V+1 on `127.0.0.1`, installs V silently, writes a
  recent factory into `%APPDATA%\Foundry`, then runs the installed app's
  update mode against a 404 feed and against GitHub (quiet, usable),
  against the local feed with install (downloads, restarts into the
  installer; the self-test records `restart: 'installing'` only once
  `quitAndInstall` ran), waits for `Foundry.exe`'s ProductVersion to become
  V+1 and for the installed exe to run with `--updated` (Win32_Process
  ExecutablePath and CommandLine, helper processes excluded), and runs it
  once more: version V+1, nothing newer, the recent factory still there. The
  ordinary smoke test checks that a scripted `.click()` on the notice's
  "Later" does nothing and a real mouse click (`sendInputEvent`) works.

## Tests (`test/`)

`store.test.ts`, `engine.test.ts` (real git in temp dirs, mock runners
injected: happy path, gate rework, review rework, rework budget exhausted,
human approve/reject, cancel mid-run, retry, crash recovery, concurrency
limit, ship merge mode incl. dirty-main refusal), `server.test.ts` (API,
validation, host/origin checks, static traversal, SSE), `runners.test.ts`
(command runner, timeout + abort kill, mock; claude-code stream-json parsing
tested against a fake `claude` program put first on PATH),
`config.test.ts`.

`platform.test.ts` covers the platform layer (Windows rules as pure
functions, plus the real shell / launcher / tree kill of the machine it runs
on).

`desktop.test.ts` covers the desktop app's Electron-free modules: IPC
argument and navigation checks, remembered state, the Windows install
directory lookup, `inspectRepo` / `initRepo`, `openFactory` (serves, wants the
launch secret, refuses a second engine, stops cleanly), the trust rules against
a clone that brings its own settings and database, `startDemo` (three orders ship, the sample
repository is removed), and the update policy (preference defaults and damaged files, the
schedule and feed, the test-feed override refused without `FOUNDRY_SMOKE=1` or off loopback,
error wording). The Electron parts are covered by the app's self-test and the update test.

The suite is platform-neutral: commands are built from `process.execPath`
(`test/helpers.ts`: `nodeCmd`, `fileExistsCmd`, `sleepCmd`), stand-in
programs are installed as an sh launcher on POSIX and a `.cmd` shim on
Windows (`installProgram`), temp directories are canonical and removed with
retries after their stores are closed. One test is POSIX-only (a child that
ignores SIGTERM) and skipped on Windows with that reason. Four are
Windows-only and skipped elsewhere: a `git.exe` planted in a repository is
not what git calls run (with a control showing an unprotected spawn does run
it), cmd.exe does not run a batch file planted in the workspace by bare
name, a command line in a UNC directory is refused, and `inspectRepo`
refuses a UNC repository. The engine-lock tests start and kill a second
process.

`npm test` and `npm run typecheck` must both pass, on Linux and on Windows.
CI (`.github/workflows/ci.yml`): push and pull_request, `ubuntu-latest` +
`windows-latest`, Node 22 (>= 22.18 checked) plus Node 24 on Windows (what
the desktop app's Electron bundles), `npm ci`, typecheck, tests via
`scripts/ci-run.mjs` (tees a log; on Windows removes Git Bash's Unix tools
from PATH). On failure `scripts/ci-annotate.mjs` emits one short `::error::`
annotation per failing test (recorded by the `scripts/ci-reporter.mjs` test
reporter; capped) plus the error lines of the typecheck/test logs. A third
job, `desktop-windows`, builds the installer, installs it, runs the
installed app's self-test and the update test (see Desktop app, Packaging).
