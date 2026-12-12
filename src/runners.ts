// Runners execute one agent/review station run: claude-code (the real thing),
// command (any program that reads a prompt on stdin), mock (scripted, for the
// demo and tests). All of them honour req.signal and req.timeoutSec, and
// child processes are killed as a whole tree (process group on POSIX,
// taskkill /T on Windows; see platform.ts).

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  childEnv, commandSpawn, gitPlatformEnv, isWindows, killProcessTree, resolveCommand, shellCwdProblem, shellSpawn, spawnDetached,
} from './platform.ts';
import type { Runner, RunnerConfig, RunnerRequest, RunnerResult } from './types.ts';

const KILL_GRACE_MS = 2000;
const DEFAULT_MAX_OUTPUT = 8 * 1024 * 1024;
const STDERR_TAIL = 16 * 1024;
const LOG_LINE_MAX = 2000;

/** Thrown by runners; `reason` tells cancellation and timeouts apart from real failures. */
export class RunnerError extends Error {
  reason: 'aborted' | 'timeout' | 'failed';
  costUsd: number;
  constructor(message: string, reason: 'aborted' | 'timeout' | 'failed' = 'failed', costUsd = 0) {
    super(message);
    this.name = reason === 'aborted' ? 'AbortError' : 'RunnerError';
    this.reason = reason;
    this.costUsd = costUsd;
  }
}

/** Keeps the last `max` bytes of a stream of chunks. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  private max: number;
  constructor(max: number) { this.max = max; }
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.max && this.chunks.length > 0) {
      const over = this.size - this.max;
      const first = this.chunks[0];
      this.truncated = true;
      if (first.length <= over) { this.chunks.shift(); this.size -= first.length; }
      else { this.chunks[0] = first.subarray(over); this.size -= over; }
    }
  }
  toString(): string {
    const text = Buffer.concat(this.chunks).toString('utf8');
    return this.truncated ? `[... earlier output truncated ...]\n${text}` : text;
  }
}

/** Splits a byte stream into lines (handles multi-byte characters split across chunks). */
class LineSplitter {
  private decoder = new StringDecoder('utf8');
  private pending = '';
  private onLine: (line: string) => void;
  constructor(onLine: (line: string) => void) { this.onLine = onLine; }
  push(chunk: Buffer): void {
    this.pending += this.decoder.write(chunk);
    let nl: number;
    while ((nl = this.pending.indexOf('\n')) !== -1) {
      const line = this.pending.slice(0, nl);
      this.pending = this.pending.slice(nl + 1);
      this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
  }
  end(): void {
    this.pending += this.decoder.end();
    if (this.pending) this.onLine(this.pending);
    this.pending = '';
  }
}

export interface ProcessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;          // full environment (default: process.env)
  stdin?: string;                   // written to the child's stdin, then closed
  signal?: AbortSignal;
  timeoutSec?: number;              // 0/undefined = no timeout
  maxOutputBytes?: number;          // cap per captured stream; the tail is kept (default 8 MB)
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Windows only: `args` are a finished command line (see platform.ts SpawnSpec). */
  windowsVerbatimArguments?: boolean;
}

export interface ProcessResult {
  code: number | null;              // null when killed by a signal
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  combined: string;                 // stdout + stderr interleaved as they arrived
  timedOut: boolean;
  aborted: boolean;
}

/**
 * Spawns a program (argument array, no shell) and captures its output. On
 * abort or timeout the whole process tree is stopped: on POSIX the child's
 * process group gets SIGTERM, then SIGKILL after 2 s; on Windows, where a
 * console program cannot be asked to stop, the tree is terminated at once
 * with taskkill. Resolves with what happened — `timedOut` / `aborted` /
 * exit code — and rejects only if the program cannot be started.
 * For a shell command line use runShell().
 */
export function runProcess(file: string, args: string[], opts: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) {
      resolvePromise({ code: null, signal: null, stdout: '', stderr: '', combined: '', timedOut: false, aborted: true });
      return;
    }
    const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    const out = new Tail(max);
    const err = new Tail(max);
    const both = new Tail(max);
    const outLines = opts.onStdoutLine ? new LineSplitter(opts.onStdoutLine) : null;
    const errLines = opts.onStderrLine ? new LineSplitter(opts.onStderrLine) : null;

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: childEnv(opts.env ?? process.env),   // Windows: never look for programs in cwd
        detached: spawnDetached,      // POSIX: own process group, so we can kill the tree
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: opts.windowsVerbatimArguments === true,
      });
    } catch (e) {
      reject(new RunnerError(`cannot start ${file}: ${(e as Error).message}`));
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let giveUpTimer: NodeJS.Timeout | null = null;

    const killGroup = (sig: NodeJS.Signals): void => killProcessTree(child, sig);
    const terminate = (): void => {
      if (killTimer) return;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
        // A descendant that left the group may still hold our pipes open;
        // do not wait for it.
        giveUpTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, 'SIGKILL');
        }, KILL_GRACE_MS);
      }, KILL_GRACE_MS);
    };
    const onAbort = (): void => { aborted = true; terminate(); };

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (code: number | null, sig: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // The direct child is gone; make sure nothing it started lingers
      // (POSIX: the group outlives its leader. Windows: nothing to address).
      if (timedOut || aborted) killGroup('SIGKILL');
      try { outLines?.end(); errLines?.end(); } catch { /* log callback failure must not mask the result */ }
      resolvePromise({
        code, signal: sig, stdout: out.toString(), stderr: err.toString(), combined: both.toString(),
        timedOut, aborted,
      });
    };

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      const code = (e as NodeJS.ErrnoException).code;
      reject(new RunnerError(code === 'ENOENT'
        ? `cannot start ${file}: command not found (or working directory ${opts.cwd} is missing)`
        : `cannot start ${file}: ${e.message}`));
    });
    child.stdout.on('data', (c: Buffer) => {
      out.push(c); both.push(c);
      try { outLines?.push(c); } catch { /* ignore log callback errors */ }
    });
    child.stderr.on('data', (c: Buffer) => {
      err.push(c); both.push(c);
      try { errLines?.push(c); } catch { /* ignore log callback errors */ }
    });
    child.on('close', (code, sig) => finish(code, sig));

    // The child may exit without reading its stdin; that is not an error.
    child.stdin.on('error', () => {});
    child.stdin.end(opts.stdin ?? '');

    if (opts.timeoutSec && opts.timeoutSec > 0) {
      timer = setTimeout(() => { timedOut = true; terminate(); }, opts.timeoutSec * 1000);
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs a command line through the platform's shell (`sh -c` on POSIX,
 * `cmd.exe /d /s /c` on Windows) with runProcess. Used for gate commands and
 * the command runner. On Windows the environment also carries git's
 * long-path setting, so git commands inside deep worktrees work.
 */
export function runShell(command: string, opts: ProcessOptions): Promise<ProcessResult> {
  const problem = shellCwdProblem(opts.cwd);
  if (problem) return Promise.reject(new RunnerError(problem));
  const spec = shellSpawn(command);
  return runProcess(spec.file, spec.args, {
    ...opts,
    env: gitPlatformEnv(opts.env ?? process.env),
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
}

function tail(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

function clip(line: string): string {
  return line.length > LOG_LINE_MAX ? `${line.slice(0, LOG_LINE_MAX)}…` : line;
}

function safeLog(req: RunnerRequest, line: string): void {
  try { req.onLog(clip(line)); } catch { /* a broken log sink must not fail the run */ }
}

function throwIfStopped(res: ProcessResult, what: string, timeoutSec: number, costUsd = 0): void {
  if (res.aborted) throw new RunnerError(`${what} was cancelled`, 'aborted', costUsd);
  if (res.timedOut) throw new RunnerError(`${what} timed out after ${timeoutSec}s`, 'timeout', costUsd);
}

// ---------------------------------------------------------------- claude-code

const WRITE_TOOLS = 'Read,Glob,Grep,Edit,Write,Bash';
const READ_TOOLS = 'Read,Glob,Grep';

/** Arguments for `claude` (checked against `claude --help`, v2.1). Exported for tests. */
export function claudeArgs(cfg: RunnerConfig, writes: boolean): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (writes) {
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', WRITE_TOOLS);
  } else {
    // --allowedTools only pre-approves; --tools also removes every other
    // built-in tool, so a read-only station cannot even attempt a write.
    args.push('--tools', READ_TOOLS, '--allowedTools', READ_TOOLS);
    // The workspace was just written by an agent working from an untrusted
    // request. A read-only station (spec, plan, review) must not take
    // settings, hooks, CLAUDE.md or MCP servers from it: hooks would run
    // shell commands inside the "read-only" process, and a planted CLAUDE.md
    // could steer the independent reviewer. Only the operator's own user
    // settings are loaded.
    args.push('--setting-sources', 'user', '--strict-mcp-config');
  }
  if (cfg.model) args.push('--model', cfg.model);
  if (cfg.maxTurns) args.push('--max-turns', String(cfg.maxTurns));
  return args;
}

function describeToolUse(block: Record<string, unknown>): string {
  const name = typeof block.name === 'string' ? block.name : 'tool';
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
  const detail = [input.file_path, input.path, input.pattern, input.command, input.description]
    .find((v) => typeof v === 'string' && v) as string | undefined;
  return detail ? `[tool] ${name}: ${detail.split('\n')[0].slice(0, 200)}` : `[tool] ${name}`;
}

interface ClaudeStreamState {
  result: Record<string, unknown> | null;
  lastAssistantText: string;
}

/** Handles one stream-json line from `claude -p`; non-JSON lines are ignored. Exported for tests. */
export function handleClaudeLine(line: string, state: ClaudeStreamState, onLog: (line: string) => void): void {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let msg: unknown;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const m = msg as Record<string, unknown>;
  if (m.type === 'assistant') {
    const message = m.message as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.content) ? message.content as unknown[] : [];
    const texts: string[] = [];
    for (const raw of content) {
      if (!raw || typeof raw !== 'object') continue;
      const block = raw as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text);
        for (const l of block.text.split('\n')) if (l.trim()) onLog(l);
      } else if (block.type === 'tool_use') {
        onLog(describeToolUse(block));
      }
    }
    // Only top-level assistant turns count as the fallback answer, not subagents'.
    if (texts.length && !m.parent_tool_use_id) state.lastAssistantText = texts.join('\n');
  } else if (m.type === 'result') {
    state.result = m;
  }
}

function claudeRunner(cfg: RunnerConfig): Runner {
  return {
    async run(req: RunnerRequest): Promise<RunnerResult> {
      const bin = process.env.FOUNDRY_CLAUDE_BIN || 'claude';
      const env: NodeJS.ProcessEnv = gitPlatformEnv({ ...process.env });
      // Foundry may itself be started from a Claude Code session; the child
      // must not think it is a nested interactive session.
      delete env.CLAUDECODE;
      delete env.CLAUDE_CODE_ENTRYPOINT;
      const state: ClaudeStreamState = { result: null, lastAssistantText: '' };
      // POSIX: spawn looks the name up on PATH itself. Windows: `claude` may
      // be claude.exe (native install) or claude.cmd (npm shim), which has to
      // be found via PATH x PATHEXT and, for the shim, started through
      // cmd.exe with safely quoted arguments. The prompt is never an argument.
      let spec = { file: bin, args: claudeArgs(cfg, req.writes) } as ReturnType<typeof commandSpawn>;
      if (isWindows) {
        const found = resolveCommand(bin);
        if (!found) {
          throw new RunnerError(`cannot start ${bin}: command not found (is Claude Code installed and on PATH?)`);
        }
        try {
          spec = commandSpawn(found, spec.args);
          // The npm shim is a batch file: cmd.exe would start it in the Windows directory.
          const problem = spec.file === found ? null : shellCwdProblem(req.cwd);
          if (problem) throw new Error(problem);
        } catch (e) {
          throw new RunnerError(`cannot start ${found}: ${(e as Error).message}`);
        }
      }
      const res = await runProcess(spec.file, spec.args, {
        cwd: req.cwd,
        env,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdin: req.prompt,
        signal: req.signal,
        timeoutSec: req.timeoutSec,
        onStdoutLine: (line) => handleClaudeLine(line, state, (l) => safeLog(req, l)),
      });
      const result = state.result;
      const cost = typeof result?.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd)
        ? result.total_cost_usd : 0;
      throwIfStopped(res, 'claude', req.timeoutSec, cost);

      const resultText = typeof result?.result === 'string' ? result.result : '';
      if (res.code !== 0 || !result || result.is_error === true
        || (typeof result.subtype === 'string' && result.subtype !== 'success')) {
        const why = [
          result && typeof result.subtype === 'string' && result.subtype !== 'success' ? result.subtype : '',
          resultText,
          !result ? 'no result message in output' : '',
          tail(res.stderr, 2000),
        ].filter(Boolean).join(': ');
        const exit = res.code !== 0 ? ` (exit ${res.code ?? res.signal})` : '';
        throw new RunnerError(`claude failed${exit}: ${why || 'unknown error'}`, 'failed', cost);
      }
      const text = resultText.trim() ? resultText : state.lastAssistantText;
      return { text, costUsd: cost };
    },
  };
}

// -------------------------------------------------------------------- command

function commandRunner(cfg: RunnerConfig): Runner {
  const command = cfg.command;
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('command runner needs a "command"');
  }
  return {
    async run(req: RunnerRequest): Promise<RunnerResult> {
      const res = await runShell(command, {
        cwd: req.cwd,
        env: {
          ...process.env,
          FOUNDRY_ORDER: req.meta.orderId,
          FOUNDRY_STATION: req.meta.station,
          FOUNDRY_WRITES: req.writes ? '1' : '0',
          FOUNDRY_ATTEMPT: String(req.meta.attempt),
          FOUNDRY_KIND: req.meta.kind,
        },
        stdin: req.prompt,
        signal: req.signal,
        timeoutSec: req.timeoutSec,
        onStderrLine: (line) => { if (line.trim()) safeLog(req, line); },
      });
      throwIfStopped(res, 'command runner', req.timeoutSec);
      if (res.code !== 0) {
        const detail = tail(res.stderr, STDERR_TAIL) || tail(res.stdout, 2000);
        throw new RunnerError(
          `command runner exited with ${res.code ?? res.signal}${detail ? `: ${detail}` : ''}`,
        );
      }
      return { text: res.stdout, costUsd: 0 };
    },
  };
}

// ----------------------------------------------------------------------- mock

type MockFn = (req: RunnerRequest) => unknown;

function cannedAnswer(req: RunnerRequest): string {
  switch (req.meta.kind) {
    case 'review':
      return 'Mock review: the change matches the request.\n\nVERDICT: PASS';
    case 'agent':
      return req.writes
        ? `Mock build for ${req.meta.orderId}: no files were changed (configure a mock script to make edits).`
        : `Mock ${req.meta.station} output for ${req.meta.orderId}.`;
    default:
      return `Mock ${req.meta.station} output for ${req.meta.orderId}.`;
  }
}

function mockRunner(cfg: RunnerConfig, factoryDir: string): Runner {
  let loaded: Promise<MockFn> | null = null;
  const load = (): Promise<MockFn> => {
    if (!cfg.script) return Promise.resolve(cannedAnswer);
    if (!loaded) {
      const path = isAbsolute(cfg.script) ? cfg.script : resolve(factoryDir, cfg.script);
      loaded = import(pathToFileURL(path).href).then((mod: { default?: unknown }) => {
        if (typeof mod.default !== 'function') {
          throw new RunnerError(`mock script ${path} must default-export a function`);
        }
        return mod.default as MockFn;
      }, (e: unknown) => {
        if (e instanceof RunnerError) throw e;
        throw new RunnerError(`cannot load mock script ${path}: ${(e as Error).message}`);
      });
      // A failed load is retried on the next run (the file may be fixed).
      loaded.catch(() => { loaded = null; });
    }
    return loaded;
  };

  return {
    async run(req: RunnerRequest): Promise<RunnerResult> {
      if (req.signal.aborted) throw new RunnerError('mock runner was cancelled', 'aborted');
      let timer: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;
      // The script cannot be killed, but the run stops waiting for it; scripts
      // that take long should watch req.signal themselves.
      const stopped = new Promise<never>((_, reject) => {
        onAbort = () => reject(new RunnerError('mock runner was cancelled', 'aborted'));
        req.signal.addEventListener('abort', onAbort, { once: true });
        if (req.timeoutSec > 0) {
          timer = setTimeout(
            () => reject(new RunnerError(`mock runner timed out after ${req.timeoutSec}s`, 'timeout')),
            req.timeoutSec * 1000,
          );
        }
      });
      const work = (async (): Promise<RunnerResult> => {
        const fn = await load();
        let out: unknown;
        try {
          out = await fn(req);
        } catch (e) {
          if (e instanceof RunnerError) throw e;
          throw new RunnerError(`mock script failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (typeof out === 'string') return { text: out, costUsd: 0 };
        if (out && typeof out === 'object' && typeof (out as { text?: unknown }).text === 'string') {
          const o = out as { text: string; costUsd?: unknown };
          const cost = typeof o.costUsd === 'number' && Number.isFinite(o.costUsd) && o.costUsd > 0 ? o.costUsd : 0;
          return { text: o.text, costUsd: cost };
        }
        throw new RunnerError('mock script must return a string or { text, costUsd }');
      })();
      work.catch(() => {}); // if we stop waiting, a late rejection must not be unhandled
      try {
        return await Promise.race([work, stopped]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) req.signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

/** Builds the runner for a RunnerConfig. `factoryDir` anchors relative mock script paths. */
export function createRunner(cfg: RunnerConfig, factoryDir: string): Runner {
  switch (cfg?.type) {
    case 'claude-code': return claudeRunner(cfg);
    case 'command': return commandRunner(cfg);
    case 'mock': return mockRunner(cfg, factoryDir);
    default: throw new Error(`unknown runner type: ${String((cfg as { type?: unknown } | undefined)?.type)}`);
  }
}
