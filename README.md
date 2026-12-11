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

Requires Node >= 22.18 and git. No npm dependencies at runtime.

## Quick start

### Demo (no model, no setup)

```sh
node --no-warnings src/cli.ts demo          # or: npm run demo
```

This creates a throwaway repository with a small JS library, runs scripted mock
agents, queues three orders and serves the dashboard at http://127.0.0.1:4317/.
One order passes first time, one fails the test gate once, one fails review
once. `--port N` changes the port; `--keep` keeps the repository on exit so you
can inspect the `foundry/wo-*` branches.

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
| `foundry serve [repo] [--port 4317] [--host 127.0.0.1]` | Run the factory and the dashboard |
| `foundry submit [repo] --title T (--request R \| --file path)` | Queue an order (`--file -` reads stdin) |
| `foundry status [repo] [--json]` | Orders and metrics |
| `foundry demo [--port 4317] [--keep]` | The demo above |

## The line

`.foundry/factory.json` holds the whole process. Stations run in order. Kinds:

| Kind | What it does | Fails when |
|---|---|---|
| `agent` | Renders `prompt`, calls a runner. Its output text is the station's artifact. With `writes: true` it may edit the workspace. | The runner errors (order fails), or a `writes` station changed nothing (it runs again, counted as rework) |
| `gate` | Runs each of `commands` with `sh -c` in the workspace | Any command exits non-zero or times out |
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
| `command` | `command` | Runs `sh -c <command>` in the workspace; prompt on stdin, answer on stdout. Gets `FOUNDRY_ORDER`, `FOUNDRY_STATION`, `FOUNDRY_WRITES`. Use it to plug in any other agent CLI. |
| `mock` | `script` | A JS module (path relative to `.foundry/`) default-exporting `async (req) => string \| { text, costUsd }`; it may write files in `req.cwd`. Without a script it returns canned answers. For demos and tests. |

All runners are killed (whole process group) on cancel and on `timeoutSec`
(default 900).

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
- **Gate commands are trusted operator config.** They run through `sh -c` as
  your user, on code an agent just wrote (`npm test` executes that code).
  Anyone who can edit `.foundry/factory.json` can run commands as you. The
  file is local (`.foundry/` is git-ignored) and is never taken from an order.
- **The server has no authentication.** It binds `127.0.0.1` by default,
  refuses requests whose `Host` header is not a loopback name (DNS rebinding)
  and refuses cross-origin requests to the API: writes always, and reads when
  the browser marks them cross-site (`Origin` / `Sec-Fetch-Site`), so a web
  page you visit can neither drive the factory nor make it do work. With `--host` set to a non-loopback address
  the Host check is off and anyone who can reach the port can submit orders,
  which per the first point means running commands. Put it behind something
  that authenticates if you do that.
- Order text and agent output are untrusted; the dashboard inserts them as
  text only and makes no external requests.

## Limitations

- One factory per repository, and one `foundry serve` per factory: a second
  server on the same repository refuses to start while the first is running.
  (After a crash the lock is released as soon as that process is gone.)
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
- Linux and macOS only (process groups, `sh`).

## Development

```sh
npm install        # @types/node; typecheck also needs `tsc` (TypeScript >= 5.8) on PATH
npm test
npm run typecheck
```

`DESIGN.md` is the contract between the modules in `src/`.
