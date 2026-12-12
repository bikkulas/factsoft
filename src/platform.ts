// Everything that differs between Windows and POSIX lives here: which shell
// runs a command line, how a program on PATH is found and started, how a
// process tree is killed, how paths are compared and directories removed.
// The decision functions take the platform as a parameter so the Windows
// behaviour can be unit-tested on any machine.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, chmodSync, constants, lstatSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

export const isWindows = process.platform === 'win32';

type Env = NodeJS.ProcessEnv;

/** Reads an environment variable; names are case-insensitive on Windows (`Path` / `PATH`). */
export function envGet(env: Env, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env[name] !== undefined || platform !== 'win32') return env[name];
  const wanted = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === wanted) return env[key];
  }
  return undefined;
}

/** How to start something with child_process.spawn. */
export interface SpawnSpec {
  file: string;
  args: string[];
  /** Windows: `args` are already a finished command line; Node must not re-quote them. */
  windowsVerbatimArguments?: boolean;
}

function comspec(env: Env): string {
  return envGet(env, 'ComSpec', 'win32') || 'cmd.exe';
}

/**
 * Windows looks in the current directory before PATH when a program is
 * started by a bare name: cmd.exe does it for every command it runs, and
 * libuv does it for the program Node spawns. Children are started in a
 * workspace an agent may have written to, so a `git.exe` or `node.cmd`
 * planted there would be run in place of the real one. Windows turns that
 * lookup off for a process that has this variable in its environment
 * (NeedCurrentDirectoryForExePath); any value counts.
 */
export const NO_CWD_SEARCH = 'NoDefaultCurrentDirectoryInExePath';

/** `env` with the current-directory program lookup turned off (Windows; elsewhere `env` unchanged). */
export function childEnv(env: Env, platform: NodeJS.Platform = process.platform): Env {
  if (platform !== 'win32' || envGet(env, NO_CWD_SEARCH, 'win32') !== undefined) return env;
  return { ...env, [NO_CWD_SEARCH]: '1' };
}

// For this process too: libuv consults the variable when it resolves the
// program of a spawn, and every child that inherits process.env gets it.
if (isWindows && envGet(process.env, NO_CWD_SEARCH) === undefined) process.env[NO_CWD_SEARCH] = '1';

/** True for a Windows UNC path (`\\server\share\…`, `\\wsl.localhost\…`, `\\?\UNC\…`); drive paths, also `\\?\C:\…`, are not. */
export function isUncPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  const p = path.replace(/\//g, '\\');
  if (/^\\\\[?.]\\UNC\\/i.test(p)) return true;
  return /^\\\\[^\\?.]/.test(p);
}

/**
 * Why a command line cannot be run in `cwd`, or null. cmd.exe cannot have a
 * UNC path as its current directory: it prints a warning and runs the
 * command in the Windows directory instead, so a gate would test nothing (or
 * the wrong thing) and an agent started through a batch shim would work
 * outside its workspace.
 */
export function shellCwdProblem(cwd: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!isUncPath(cwd, platform)) return null;
  return `${cwd} is a network path (it starts with \\\\), and the Windows command shell cannot run commands there. ` +
    'Map the share to a drive letter (for example "net use Z: \\\\server\\share") and open the repository through that drive.';
}

/**
 * The shell that runs a command line (gate commands, the command runner):
 * `sh -c <command>` on POSIX, `cmd.exe /d /s /c "<command>"` on Windows.
 * With /s cmd strips exactly the outer pair of quotes and runs the rest
 * verbatim, so quotes inside the command (`"C:\Program Files\x" --flag`)
 * survive; /d skips AutoRun commands from the registry.
 */
export function shellSpawn(command: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): SpawnSpec {
  if (platform !== 'win32') return { file: 'sh', args: ['-c', command] };
  return { file: comspec(env), args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
}

/**
 * Quotes one argument for the platform's shell, for building command lines
 * (the demo's verify command). Throws for values the Windows shell cannot
 * carry inside quotes.
 */
export function shellQuote(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return `'${arg.replace(/'/g, `'\\''`)}'`;
  return quoteForCmd(arg, 'argument');
}

// Inside double quotes cmd.exe treats everything literally except the quote
// itself, %VAR% expansion and (when a batch file enables it) !VAR! expansion.
// None of them can be escaped reliably once a batch file re-expands its
// arguments with %*, so such values are refused rather than guessed at.
const CMD_UNSAFE = /["%!\r\n\0]|[\x01-\x1f]/;

function quoteForCmd(value: string, what: string): string {
  if (CMD_UNSAFE.test(value)) {
    throw new Error(`${what} ${JSON.stringify(value)} contains a character (" % ! or a control character) that cannot be passed safely through cmd.exe`);
  }
  // A trailing backslash would escape the closing quote for the program that
  // finally parses the command line (CommandLineToArgvW rules).
  return `"${value.replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * How to start `file` (a resolved path) with `args`. Windows refuses to
 * create a process from a .cmd/.bat file directly (and Node refuses to try
 * without a shell since CVE-2024-27980), so batch files go through cmd.exe
 * with every argument quoted by us; anything that is not safe inside those
 * quotes throws. Everything else is started directly, no shell involved.
 */
export function commandSpawn(
  file: string, args: string[], platform: NodeJS.Platform = process.platform, env: Env = process.env,
): SpawnSpec {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  const line = [quoteForCmd(file, 'program path'), ...args.map((a) => quoteForCmd(a, 'argument'))].join(' ');
  return { file: comspec(env), args: ['/d', '/s', '/v:off', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

function isFileDefault(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isExecutableDefault(path: string): boolean {
  if (!isFileDefault(path)) return false;
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

export interface ResolveOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  /** Test seam: does this path name a runnable file? */
  isFile?: (path: string) => boolean;
}

/**
 * Finds the file a program name refers to, the way the platform's shell
 * would: PATH on POSIX; PATH x PATHEXT on Windows (`claude` -> `claude.exe`
 * or the npm shim `claude.cmd`; an extension-less file is never a program
 * there). A name containing a path separator is checked as given (plus
 * PATHEXT on Windows). The current directory and relative PATH entries are
 * never searched: runs start in a workspace an agent may have written to.
 * Returns null when not found.
 */
export function resolveCommand(name: string, opts: ResolveOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (!name) return null;
  if (platform !== 'win32') {
    const ok = opts.isFile ?? isExecutableDefault;
    if (name.includes('/')) return ok(name) ? name : null;
    for (const dir of (env.PATH ?? '').split(posix.delimiter)) {
      if (!dir || !posix.isAbsolute(dir)) continue;
      const candidate = posix.join(dir, name);
      if (ok(candidate)) return candidate;
    }
    return null;
  }
  const ok = opts.isFile ?? isFileDefault;
  const exts = (envGet(env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD')
    .split(';').map((e) => e.trim()).filter((e) => e.startsWith('.'));
  const ownExt = win32.extname(name).toLowerCase();
  const names = [
    ...(ownExt && exts.some((e) => e.toLowerCase() === ownExt) ? [name] : []),
    ...exts.map((e) => name + e.toLowerCase()),
  ];
  const hasDir = /[\\/]/.test(name) || /^[A-Za-z]:/.test(name);
  const dirs = hasDir
    ? ['']
    : (envGet(env, 'PATH', 'win32') ?? '').split(win32.delimiter)
      .map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => d && win32.isAbsolute(d));
  for (const dir of dirs) {
    for (const n of names) {
      const candidate = dir ? win32.join(dir, n) : n;
      // A relative name is made absolute: the program is started in another directory.
      if (ok(candidate)) return dir || process.platform !== 'win32' ? candidate : win32.resolve(candidate);
    }
  }
  return null;
}

let gitCache: { key: string; path: string | null } | null = null;

/**
 * The absolute path of git, found once per PATH value with resolveCommand, so
 * that a `git` sitting in the directory a command runs in (an order's
 * workspace) is never what gets started. Null when git is not installed.
 */
export function gitProgram(env: Env = process.env): string | null {
  const key = `${envGet(env, 'PATH') ?? ''}\0${envGet(env, 'PATHEXT') ?? ''}`;
  if (gitCache?.key !== key) gitCache = { key, path: resolveCommand('git', { env }) };
  return gitCache.path;
}

function taskkillPath(): string {
  const rootDir = envGet(process.env, 'SystemRoot') || envGet(process.env, 'windir');
  return rootDir ? win32.join(rootDir, 'System32', 'taskkill.exe') : 'taskkill.exe';
}

/**
 * Whether child processes get their own process group. POSIX: yes, so the
 * group can be signalled. Windows: no — a detached child gets no console, and
 * every console program it starts would then open a window of its own.
 */
export const spawnDetached = !isWindows;

/**
 * Stops `child` and everything it started. POSIX: `signal` goes to the
 * child's process group (it must have been spawned with `detached: true`).
 * Windows: there are no signals a console program could handle, so this is
 * always `taskkill /pid N /T /F`, which walks the tree by parent pid and
 * terminates it. A child that has already exited is left alone there: its
 * pid may belong to another process by now.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  const direct = (): void => { try { child.kill(isWindows ? undefined : signal); } catch { /* already gone */ } };
  if (!isWindows) {
    try { process.kill(-pid, signal); } catch { direct(); }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    const killer = spawn(taskkillPath(), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', direct);
    killer.on('exit', (code) => { if (code !== 0) direct(); });
  } catch {
    direct();
  }
}

/** True if a process with this pid exists (same answer on Windows and POSIX: signal 0 only probes). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';   // exists, just not ours to signal
  }
}

/**
 * The canonical spelling of an existing path: symlinks resolved and, on
 * Windows, 8.3 short names (`RUNNER~1`) expanded and the on-disk letter case
 * restored — the form git reports. Falls back to the input if it does not exist.
 */
export function canonicalPath(path: string): string {
  try { return realpathSync.native(path); } catch { return path; }
}

/** True if two paths name the same existing file or directory (case-insensitive on Windows). */
export function samePath(a: string, b: string): boolean {
  const ca = canonicalPath(a);
  const cb = canonicalPath(b);
  return isWindows ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

/**
 * Removes a file or directory tree. Two things make that fail on Windows:
 * - a read-only file (everything under `.git/objects`) cannot be deleted
 *   until the attribute is cleared. Node's own `rmSync` did that in the CI
 *   runs on Node 22 and 24, but inside the packaged desktop app (Electron's
 *   build of Node 24) the demo repository was left behind until this
 *   function cleared the attribute itself;
 * - a file that is still open (a process that is just exiting, a virus
 *   scanner, the search indexer) cannot be deleted either.
 * So when the first attempt fails there, the tree is made writable and the
 * removal is retried for a few seconds.
 */
export function removePath(path: string): void {
  if (!isWindows) {
    rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    return;
  }
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    makeWritable(path);
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Clears the read-only attribute on `path` and everything below it. Best effort; links are not followed. */
export function makeWritable(path: string): void {
  let stat;
  try { stat = lstatSync(path); } catch { return; }
  if (stat.isSymbolicLink()) return;
  try { chmodSync(path, stat.isDirectory() ? 0o777 : 0o666); } catch { /* the removal reports what is left */ }
  if (!stat.isDirectory()) return;
  let names: string[];
  try { names = readdirSync(path); } catch { return; }
  for (const name of names) makeWritable(join(path, name));
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `rename` that replaces the target; retried briefly on Windows, where a scanner holding the target makes it fail. */
export function replaceFile(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!isWindows || attempt >= 10 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      sleepSync(50);
    }
  }
}

/**
 * Environment additions for git on Windows: `core.longpaths`, so worktrees
 * nested under `<repo>\.foundry\workspaces\<id>` are not limited to 260
 * characters. Passed through the environment (not written to the user's
 * config) so it also reaches git commands that gates and agents run.
 */
export function gitPlatformEnv(env: Env, platform: NodeJS.Platform = process.platform): Env {
  if (platform !== 'win32') return env;
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  for (let i = 0; i < n; i++) {
    if ((env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase() === 'core.longpaths') return env;
  }
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: 'core.longpaths',
    [`GIT_CONFIG_VALUE_${n}`]: 'true',
  };
}

/**
 * Extra environment for running this process's own executable as plain Node
 * (`process.execPath --test`, …): inside Electron the executable only
 * behaves like `node` with ELECTRON_RUN_AS_NODE set.
 */
export function nodeRunEnv(): Record<string, string> {
  return process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
}
