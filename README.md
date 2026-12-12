# Foundry

Foundry is a software factory. You submit a **work order** (a plain-language
request against a git repository) and it moves down a **line** of **stations**:
agents write the spec, plan and code; shell-command gates and an independent
review decide whether the order advances, goes back for rework, or fails. What
leaves the line is a commit that passed every gate, with a full audit trail.

What it adds over running one agent in a terminal:

- **The process is config.** The line lives in `.foundry/factory.json`.
- **Isolation.** Each order gets its own git worktree and branch (`foundry/wo-0001`).
- **Gates are exit codes.** An agent cannot argue its way past `npm test`.
- **Bounded rework.** A failed gate or review feeds its output back to an earlier
  station, up to `maxRework` loops per order.
- **Independent review.** A separate agent run that sees only the request and the diff.
- **Durability.** All state is in SQLite; a restarted factory resumes where it stopped.
- **Human control.** Optional approval stations; cancel and retry at any time.

Two ways to run it:

- **Windows app**: download the installer, double-click, a window opens. See
  [Windows app](#windows-app).
- **Command line** (Linux, macOS, Windows): requires Node >= 22.18 and git, no
  npm dependencies at runtime. On Windows it runs natively from PowerShell or
  cmd: no WSL and no Git Bash needed (see [Windows](#windows)).

## Windows app

1. Open the repository's **Releases** page on GitHub
   (<https://github.com/bikkulas/factsoft/releases>) and download
   `Foundry-Setup-<version>.exe` from the latest release.
2. Double-click it. It installs for your user only (no administrator rights
   are asked for), adds Foundry to the Start menu and the desktop, and starts
   it. To remove it later: Windows Settings > Apps > Foundry > Uninstall.
3. **"Windows protected your PC".** The installer is not code-signed (signing
   needs a paid certificate, and there is none), so Windows SmartScreen does
   not know the publisher and may show this blue warning. Choose **More
   info**, then **Run anyway**. Your browser may also ask whether to keep the
   download; keep it.

The first screen offers:

- **Try the demo** — a factory working on a small sample project with scripted
  agents. No account, and nothing on your computer is changed (the sample
  lives in a temporary folder that is deleted when you close the demo). It
  needs only Git.
- **Open a repository…** — choose a project folder. If it is a git repository
  without a factory, Foundry shows what it would create (the settings file
  `.foundry\factory.json`, with the test commands it detected, and one line in
  `.git\info\exclude`) and asks before doing it.
  If the repository already has a factory that this copy of Foundry has not
  opened before (you cloned or copied it, or its settings file has changed
  since), Foundry first shows the commands those settings would run and how
  many work orders are already waiting in it, and opens it only after
  **Trust and open**. A repository whose git history contains Foundry's own
  working files (its database) is not opened at all.
- **Recent factories** — the repositories you opened before.
- **This computer** — whether Git and Claude Code were found, and where to get
  them if not.

What to install for real work:

- **[Git for Windows](https://git-scm.com/download/win)** — needed for
  everything, the demo included. The installer's default options are fine.
- **[Claude Code](https://claude.com/claude-code)**, signed in — the agent
  that writes and reviews the code. After installing it, open a terminal, run
  `claude` once and follow the sign-in. The demo does not need it.

If you install either while Foundry is open, press **Check again**; if it is
still not found, close Foundry and open it again.

**All factories** (top of the dashboard) or File > Close Factory goes back to
the first screen. Closing the window, or switching to another factory, stops
the factory; if work orders are in progress Foundry asks first, and they
continue from the same station the next time you open that repository. Foundry
remembers the window's size and position, and only one copy of it runs at a
time.

Everything else in this document (the line, runners, `factory.json`, the
[security notes](#security)) applies to the app as well: it runs the same
factory and shows the same dashboard as `foundry serve`, on a port of
`127.0.0.1` it picks itself. Unlike `foundry serve`, the app's server answers
only its own window: every API request needs a secret that is generated for
each launch and handed to the window as a cookie, so other programs and other
users logged on to the same computer get `401`. The notes in [Windows](#windows) about `cmd.exe`
gate commands and how `claude` is found apply too. The app keeps its own
settings (recent factories, the factories you chose to trust, window position, a log file `main.log`) in
`%APPDATA%\Foundry`; a factory's data stays in its repository's `.foundry`
folder.

## Quick start

### Demo (no model, no setup)

```sh
node --no-warnings src/cli.ts demo          # or: npm run demo
```

This creates a throwaway repository with a small JS library, runs scripted mock
agents, queues three orders and serves the dashboard at http://127.0.0.1:4317/.
One order passes first time, one fails the test gate once, one fails review
once. `--port N` changes the port; `--keep` keeps the repository on exit so you
can inspect the `foundry/wo-*` branches. The demo's test gate runs the sample
library's tests with the same Node executable Foundry runs on, so it needs
neither `node` nor `npm` on PATH.

### A real repository

The default line uses the [Claude Code](https://claude.com/claude-code) CLI
(`claude`), which must be installed and logged in.

```sh
npm link                                    # optional: puts `foundry` on PATH
                                            # (otherwise: node --no-warnings /path/to/foundry/src/cli.ts ...)
cd /path/to/your/repo                       # needs at least one commit
foundry init                                # writes .foundry/factory.json, detects test commands
foundry serve                               # dashboard at http://127.0.0.1:4317/
foundry submit --title "Add --json flag" --request "The export command should accept --json and ..."
foundry status
```

`foundry submit` writes to the store directly; a running `foundry serve` picks
the order up within about two seconds. Orders can also be created from the
dashboard or with `POST /api/orders`.

`repo` defaults to the current directory, and any directory inside the
repository works: the factory always belongs to the repository's top level.

By default a shipped order is a commit on its `foundry/<id>` branch; merging it
is up to you (or use `shipMode: "merge"`, below).

| Command | |
|---|---|
| `foundry init [repo] [--force]` | Write `.foundry/factory.json`, add `.foundry/` to `.git/info/exclude` |
| `foundry serve [repo] [--port 4317] [--host 127.0.0.1] [--allow-tracked-config]` | Run the factory and the dashboard |
| `foundry submit [repo] --title T (--request R \| --file path)` | Queue an order (`--file -` reads stdin) |
| `foundry status [repo] [--json]` | Orders and metrics |
| `foundry demo [--port 4317] [--keep]` | The demo above |

## The line

`.foundry/factory.json` holds the whole process. Stations run in order. Kinds:

| Kind | What it does | Fails when |
|---|---|---|
| `agent` | Renders `prompt`, calls a runner. Its output text is the station's artifact. With `writes: true` it may edit the workspace. | The runner errors (order fails), or a `writes` station changed nothing (it runs again, counted as rework) |
| `gate` | Runs each of `commands` in the workspace through the shell: `sh -c` on Linux/macOS, `cmd.exe /c` on Windows. `env` adds environment variables | Any command exits non-zero or times out |
| `review` | Read-only agent run. The last line `VERDICT: PASS` or `VERDICT: FAIL` decides | Verdict is FAIL or missing |
| `human` | Parks the order until someone approves or rejects it (dashboard or API) | Rejected; the note becomes the feedback |
| `ship` | Commits the workspace on the order branch; `shipMode: "merge"` also merges into the base branch (one order at a time) | Nothing to commit; or, in merge mode, the main checkout is dirty or not on the base branch, or the merge conflicts (the commit stays on the order branch) |

When a `gate`, `review` or `human` station fails and has `reworkTo`, the order
goes back to that station with the failing output as `{{feedback}}`, as long as
it has used fewer than `maxRework` loops. Otherwise the order fails. A failed or
cancelled order can be retried (from any station) with a fresh rework budget.

Prompt placeholders: `{{title}}`, `{{request}}`, `{{orderId}}`, `{{feedback}}`,
`{{diff}}` (workspace against the base branch), `{{artifact:<stationId>}}`
(latest passed output of that station).

Example with a human approval before shipping, and merge mode. Keys you leave
out fall back to the defaults, and `foundry init` writes the full default
prompts, which are a better starting point than these shortened ones:

```json
{
  "name": "my-service",
  "baseBranch": "main",
  "concurrency": 2,
  "maxRework": 3,
  "runner": "claude",
  "runners": {
    "claude": { "type": "claude-code", "model": "sonnet", "maxTurns": 60 }
  },
  "line": [
    { "id": "spec", "kind": "agent",
      "prompt": "Write acceptance criteria for this work order. Do not modify files.\n\n{{title}}\n\n{{request}}" },
    { "id": "build", "kind": "agent", "writes": true, "timeoutSec": 1800,
      "prompt": "Implement the work order in this workspace.\n\n{{title}}\n\n{{request}}\n\nSpec:\n{{artifact:spec}}\n\nFeedback from a previous attempt (fix all of it if present):\n{{feedback}}" },
    { "id": "verify", "kind": "gate", "reworkTo": "build", "timeoutSec": 600,
      "commands": ["npm ci", "npm run lint", "npm test"] },
    { "id": "review", "kind": "review", "reworkTo": "build",
      "prompt": "Review this diff against the request. You did not write it. End with VERDICT: PASS or VERDICT: FAIL.\n\n{{request}}\n\n{{diff}}" },
    { "id": "approve", "kind": "human", "title": "Approve", "reworkTo": "build" },
    { "id": "ship", "kind": "ship", "shipMode": "merge" }
  ]
}
```

The config is read when `foundry serve` starts; restart it after editing.

## Runners

A runner is what an `agent` or `review` station calls. `runner` names the
default; a station can override it with its own `runner`.

| Type | Config | Behaviour |
|---|---|---|
| `claude-code` | `model`, `maxTurns` | Runs `claude -p` in the workspace with the prompt on stdin. `writes: true` stations get Read, Glob, Grep, Edit, Write and Bash with edits auto-accepted; read-only stations (spec, plan, review) get Read, Glob and Grep, and load only your user-level Claude settings (`--setting-sources user --strict-mcp-config`): hooks, settings, `CLAUDE.md` and MCP servers found in the workspace are ignored there, because an agent may have just written them. Cost is recorded per run. |
| `command` | `command` | Runs `<command>` through the shell (`sh -c`; `cmd.exe /c` on Windows) in the workspace; prompt on stdin, answer on stdout. Gets `FOUNDRY_ORDER`, `FOUNDRY_STATION`, `FOUNDRY_WRITES`. Use it to plug in any other agent CLI. |
| `mock` | `script` | A JS module (path relative to `.foundry/`) default-exporting `async (req) => string \| { text, costUsd }`; it may write files in `req.cwd`. Without a script it returns canned answers. For demos and tests. |

All runners and gate commands are killed with everything they started on
cancel and on `timeoutSec` (default 900): the process group on Linux/macOS
(SIGTERM, then SIGKILL after 2 s), the process tree on Windows (`taskkill /T /F`).

## HTTP API

JSON; errors are `{ "error": "..." }`.

| | |
|---|---|
| `GET /api/factory` | `{ config, metrics }` |
| `GET /api/orders` · `POST /api/orders` `{title, request}` | list · create (201) |
| `GET /api/orders/:id` | `{ order, runs, events }` |
| `GET /api/orders/:id/diff` | `{ diff }`: everything the order changed since it forked from the base branch (capped at 2 MB) |
| `POST /api/orders/:id/cancel` | |
| `POST /api/orders/:id/retry` `{fromStation?}` | failed or cancelled orders only |
| `POST /api/orders/:id/decision` `{approve, note?}` | orders waiting at a `human` station |
| `GET /api/events?after=<id>` | event log, 1000 events per page |
| `GET /api/stream` | the same events as server-sent events; honours `Last-Event-ID`, replaying at most the 5000 most recent events. A subscriber that stops reading is disconnected (it reconnects and resumes); at most 64 streams at once |

## Security

- **The `claude-code` runner lets an agent run commands.** A `writes` station
  gives the agent Bash in the order's workspace, with your user's permissions.
  A git worktree is not a sandbox: the agent can read and write outside it and
  use the network. The work order text is part of the prompt, so only accept
  orders from people you would let run commands on that machine, or run Foundry
  inside a container or VM.
- **Gate commands are trusted operator config.** They run through the shell
  (`sh -c`, or `cmd.exe /c` on Windows) as your user, on code an agent just wrote (`npm test` executes that code).
  Anyone who can edit `.foundry/factory.json` can run commands as you. The
  file is never taken from an order, and Foundry keeps `.foundry/` out of git
  through `.git/info/exclude`. That exclusion is local, so a repository you
  clone can still have a `.foundry/` that somebody else committed. Foundry
  does not run it unasked: `foundry serve` refuses a repository in which git
  tracks `.foundry/factory.json` unless you pass `--allow-tracked-config`
  (read the file first), and refuses outright when git tracks anything else
  under `.foundry/` (a database of waiting orders). The Windows app shows the
  commands and asks, as described under [Windows app](#windows-app).
- **`foundry serve` has no authentication.** It binds `127.0.0.1` by default,
  refuses requests whose `Host` header is not a loopback name (DNS rebinding)
  and refuses cross-origin requests to the API: writes always, and reads when
  the browser marks them cross-site (`Origin` / `Sec-Fetch-Site`), so a web
  page you visit can neither drive the factory nor make it do work. With `--host` set to a non-loopback address
  the Host check is off and anyone who can reach the port can submit orders,
  which per the first point means running commands. Put it behind something
  that authenticates if you do that. Even on `127.0.0.1` the port is open to
  every program and every user on the machine, which matters on a shared
  computer (a terminal server); the Windows app closes that with a per-launch
  secret, `foundry serve` does not.
- Order text and agent output are untrusted; the dashboard inserts them as
  text only and makes no external requests.

## Limitations

- One factory per repository, and one `foundry serve` per factory: a second
  server on the same repository refuses to start while the first is running.
  The lock is an operating-system file lock (`.foundry/foundry.db.lock`), so
  after a crash, a forced kill or a Windows logoff it is free as soon as that
  process is gone, whatever process is given the same id afterwards.
- Review is another model run. It catches omissions and obvious mistakes; it is
  not a substitute for the gates or for a human approval station where the
  change matters.
- An empty verify gate passes everything. `foundry init` detects `npm test`,
  `pytest`, `cargo test` and `go test ./...`; anything else you add yourself.
- Merge mode only merges when the main checkout is clean and on the base
  branch, and does not resolve conflicts. Orders worked concurrently on the
  same files can conflict at merge time; the second one fails at `ship` with
  its commit left on the order branch.
- A cancel (or a server stop) that arrives while `ship` is already merging
  cannot undo the merge: the order is recorded as shipped, with a log line
  saying so. A cancel that arrives after the commit but before the merge
  leaves the commit on the order branch.
- Uncommitted workspace changes are lost if a worktree directory disappears;
  recovery restarts that order from its branch.
- Stopping the server aborts in-flight runs; those stations start over on the
  next start (agent work in progress is not checkpointed).
- No pushing, pull requests, or remote workers: the factory works on one local
  repository. Use a `command` gate or your own tooling after `ship` for that.

## Windows

Foundry runs natively on Windows 10/11; the only thing to install besides Node
is [Git for Windows](https://git-scm.com/download/win) (for `git.exe` — its
Bash is not used). What differs from Linux/macOS:

- **Gate commands and the `command` runner use `cmd.exe`** (`cmd.exe /d /s /c
  "<command>"`), so write them in cmd syntax: `npm test`, `a && b`,
  `%VAR%`, quoted paths (`"C:\Program Files\tool\tool.exe" --flag`) all work;
  `sh` syntax (`$VAR`, `;`, `test -f`) does not. A config shared between
  platforms should stick to commands that mean the same in both shells
  (`npm test`, `npm run lint`, `cargo test`, …).
- **`claude` is found the way cmd finds it**: PATH and PATHEXT, so both the
  native `claude.exe` and the npm shim `claude.cmd` work. The shim is a batch
  file and has to go through `cmd.exe`; Foundry quotes every argument itself
  and refuses a `model` value containing `"`, `%`, `!` or control characters
  rather than let cmd interpret it. The prompt always travels on stdin.
  `FOUNDRY_CLAUDE_BIN` overrides the name or path.
- **Programs are never taken from the workspace.** Windows normally looks in
  the current directory before PATH, and an order's workspace holds files an
  agent wrote. Foundry starts `git` and `claude` by the full path it found on
  PATH, and runs every child process with
  `NoDefaultCurrentDirectoryInExePath` set, so `cmd.exe` (gate commands, the
  `command` runner, the `claude.cmd` shim calling `node`) does not pick up a
  `git.exe` or `node.cmd` lying in the workspace either. The consequence for
  your gate commands: a script in the repository has to be named with its
  directory, `.\build.cmd` or `scripts\check.cmd`, not just `build`, the same
  as `./build.sh` on Linux.
- **Network paths.** `cmd.exe` cannot run commands in a UNC directory
  (`\\server\share\…`, `\\wsl.localhost\…`): it silently runs them in the
  Windows directory instead. Foundry therefore refuses a repository on such a
  path and says so; map the share to a drive letter (`net use Z:
  \\server\share`) and open the repository through the drive.
- **Byte order marks.** `factory.json` and `package.json` may start with a
  UTF-8 BOM (PowerShell 5 `Set-Content -Encoding UTF8`, Visual Studio and
  older Notepad write one); it is ignored.
- **Stopping.** Ctrl+C (and Ctrl+Break, or closing the console window) stops
  `foundry serve` gracefully. Windows cannot send a signal to another process:
  ending it from Task Manager or with `taskkill` kills it outright, and its
  in-flight orders resume on the next start (as after any crash). A program
  that starts Foundry as a child process (a desktop shell) should open an IPC
  channel and send the message `"shutdown"`; closing the channel does the
  same. This works on every platform.
- **Long paths.** Worktrees live under `<repo>\.foundry\workspaces\<id>`.
  Foundry runs git with `core.longpaths=true` (through the environment, your
  git config is not changed) and passes that on to gate commands and agents.
  Tools that are themselves limited to 260 characters can still fail in a
  deeply nested repository; keep the repository path short if they do.
- **Line endings** are left to your git configuration (`core.autocrlf`,
  `.gitattributes`): Foundry never rewrites them. Diffs show what git would
  commit.
- **Open files.** Windows cannot delete a file or directory that a program
  still has open. Removing a shipped order's worktree is retried for about a
  second; if an editor or terminal is sitting in it, the order still ships and
  the order's log says the workspace could not be removed.
- A process that outlives the command that started it by detaching itself
  (`start /b …`) after its parent has exited cannot be found by `taskkill /T`
  and is not killed on timeout. (The POSIX equivalent: a process that left
  the process group.)

## Development

```sh
npm install        # typescript and @types/node (development only)
npm test
npm run typecheck
```

The suite runs unchanged on Linux, macOS and Windows; its fixtures are Node
scripts, not shell scripts. CI (`.github/workflows/ci.yml`) runs typecheck and
tests on `ubuntu-latest` and `windows-latest` with Node 22, and on Windows also with Node 24 (the Node inside the desktop app); on Windows, Git
Bash's Unix tools are taken off PATH first so the run proves they are not
needed. When a run fails, each failing test (name, file, first lines of the
error) is published as a GitHub error annotation.

`DESIGN.md` is the contract between the modules in `src/`.

### Desktop app

The Windows app is an Electron shell in `desktop/`, with its own
`package.json` so that the core keeps zero runtime dependencies. It bundles
the core from `src/` into plain JavaScript (esbuild); nothing in the packaged
app relies on TypeScript type stripping.

```sh
npm install                    # in the repository root first (typescript is shared)
cd desktop
npm install                    # electron, electron-builder, esbuild
npm start                      # build and run the app
npm run typecheck
npm run smoke                  # the app tests itself: runs the demo to three shipped orders, then exits
npm run dist                   # Foundry-Setup-<version>.exe in desktop/dist (on Windows)
npm run icon                   # regenerate assets/icon.png and icon.ico
```

On Linux the app needs a display (`xvfb-run -a npm run smoke` on a headless
machine). Building the Windows installer on Linux needs Wine for the last
step (the uninstaller); the authoritative build is the release workflow.

`.github/workflows/release.yml` runs on `windows-latest` when a tag `v1.2.3`
is pushed (the tag is the version), or manually. It typechecks and tests the
core, builds the installer, runs the smoke test against the packaged app,
installs the installer silently and runs the smoke test again against the
installed app (the smoke test runs the demo, checks that the API refuses a
request without the launch secret, and opens a repository with foreign
factory settings through the confirmation dialog), and only then attaches `Foundry-Setup-1.2.3.exe` to the GitHub
Release of the tag. A manual run without a tag builds and tests only; the
installer is a workflow artifact either way. Failures are published as
`::error::` annotations with the reason.
