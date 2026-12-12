// foundry — command line entry: init | serve | submit | status | demo.

import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configPath, dbPath, defaultConfig, detectVerifyCommands, loadConfig, saveConfig,
} from './config.ts';
import { DEMO_ORDERS, createDemoRepo } from './demo.ts';
import { Engine } from './engine.ts';
import { addExclude, branchExists, repoRoot, trackedFoundryFiles } from './git.ts';
import { canonicalPath, isWindows, removePath, resolveCommand, samePath, shellCwdProblem } from './platform.ts';
import { DEFAULT_HOST, DEFAULT_PORT, createServer } from './server.ts';
import { Store } from './store.ts';
import type { FactoryConfig, FactoryEvent, Metrics, WorkOrder } from './types.ts';

const USAGE = `foundry — a software factory: work orders in, verified and reviewed commits out

Usage:
  foundry init [repo] [--force]          write .foundry/factory.json (auto-detects verify commands)
  foundry serve [repo] [--port ${DEFAULT_PORT}] [--host ${DEFAULT_HOST}] [--allow-tracked-config]
                                         run the factory and its dashboard
  foundry submit [repo] --title T (--request R | --file path)
                                         queue a work order (a running server picks it up)
  foundry status [repo] [--json]         orders and metrics
  foundry demo [--port ${DEFAULT_PORT}] [--keep]     sample repo + mock agents + dashboard

  repo defaults to the current directory. "--file -" reads the request from stdin.
`;

/** A mistake in how the command was invoked: printed without a stack, exit code 2. */
class UsageError extends Error {}

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

/** Splits argv into positionals and --flags. `valued` flags take the next argument (or --flag=value). */
function parseArgs(argv: string[], valued: string[], boolean: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    if (valued.includes(name)) {
      const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      flags.set(name, value);
    } else if (boolean.includes(name)) {
      if (eq >= 0) throw new UsageError(`--${name} does not take a value`);
      flags.set(name, true);
    } else {
      throw new UsageError(`unknown option: --${name}`);
    }
  }
  return { positional, flags };
}

function str(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function repoArg(p: Parsed): string {
  if (p.positional.length > 1) throw new UsageError(`unexpected argument: ${p.positional[1]}`);
  return resolve(p.positional[0] ?? '.');
}

function portArg(p: Parsed): number {
  const raw = str(p.flags, 'port');
  if (raw === undefined) return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) throw new UsageError(`--port must be 0-65535, got "${raw}"`);
  return Number(raw);
}

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function urlFor(host: string, port: number): string {
  const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  return `http://${shown}:${port}/`;
}

/**
 * The repository `dir` belongs to: its git top level. Like git itself, the
 * commands work from any subdirectory — a factory always belongs to the whole
 * repository, never to a directory inside it.
 */
async function requireRepo(dir: string): Promise<string> {
  if (!existsSync(dir)) throw new UsageError(`no such directory: ${dir}`);
  // Windows: gates and the Claude Code shim run through cmd.exe, which cannot work in a network path.
  const unc = shellCwdProblem(resolve(dir));
  if (unc) throw new UsageError(unc);
  requireGit();
  const root = await repoRoot(dir);
  if (root === null) throw new UsageError(`${dir} is not a git repository (run "git init" and make a first commit)`);
  // Keep the path as the user gave it when it already is the top level (git reports it
  // symlink-resolved, and on Windows with forward slashes and long names).
  return samePath(dir, root) ? dir : root;
}

/** Foundry drives git as a program; say so plainly when it is not installed (common on a fresh Windows machine). */
function requireGit(): void {
  if (!onPath('git')) {
    throw new UsageError(`git was not found on PATH — install Git${isWindows ? ' for Windows (https://git-scm.com/download/win)' : ''} and try again`);
  }
}

/** True if the program can be started by name (PATH; on Windows PATH x PATHEXT, so claude.cmd counts). */
function onPath(program: string): boolean {
  return resolveCommand(program) !== null;
}

// ------------------------------------------------------------------- init

async function cmdInit(argv: string[]): Promise<number> {
  const p = parseArgs(argv, [], ['force']);
  const repo = await requireRepo(repoArg(p));
  const file = configPath(repo);
  if (existsSync(file) && !p.flags.has('force')) {
    throw new UsageError(`${file} already exists (use --force to overwrite it)`);
  }
  const config = defaultConfig(repo);
  if (!(await branchExists(repo, config.baseBranch))) {
    throw new UsageError(
      `branch "${config.baseBranch}" has no commits yet — make a first commit, then run "foundry init" again`,
    );
  }
  const commands = detectVerifyCommands(repo);
  const verify = config.line.find((s) => s.id === 'verify');
  if (verify) verify.commands = commands;
  saveConfig(config);
  const excluded = await addExclude(repo);

  out(`Wrote ${file}`);
  out(`  base branch   ${config.baseBranch}`);
  out(`  line          ${config.line.map((s) => s.id).join(' -> ')}`);
  out(`  verify gate   ${commands.length ? commands.join(' && ') : '(no commands detected)'}`);
  if (excluded) out('Added .foundry/ to .git/info/exclude');
  if (!commands.length) {
    out();
    out('Warning: the verify gate has no commands, so it passes everything.');
    out(`Add your test/lint commands to "commands" of the verify station in ${file}.`);
  }
  out();
  out('Next:');
  out(`  foundry serve ${p.positional[0] ?? ''}`.trimEnd());
  out(`  foundry submit ${p.positional[0] ? `${p.positional[0]} ` : ''}--title "..." --request "..."`);
  return 0;
}

// ---------------------------------------------------------- serve + demo

interface Factory {
  url: string;
  port: number;
  shutdown(): Promise<void>;
}

/** Starts engine + server over `config` and returns once it is listening. */
async function startFactory(config: FactoryConfig, host: string | undefined, port: number): Promise<Factory> {
  const store = new Store(dbPath(config.repo));
  let engine: Engine;
  try {
    engine = new Engine(config, store);
  } catch (err) {
    store.close();
    throw err;
  }
  engine.on('event', (ev: FactoryEvent) => {
    const line = describeEvent(ev);
    if (line) out(`${new Date(ev.ts).toLocaleTimeString([], { hour12: false })}  ${line}`);
  });
  const server = createServer(engine, { port, host });
  let listening: { port: number };
  try {
    listening = await server.listen();
  } catch (err) {
    store.close();
    throw err;
  }
  try {
    engine.start();   // refuses when another engine already owns this repository's database
  } catch (err) {
    await server.close();
    store.close();
    throw err;
  }
  return {
    url: urlFor(host ?? DEFAULT_HOST, listening.port),
    port: listening.port,
    async shutdown(): Promise<void> {
      await server.close();
      await engine.stop();
      store.close();
    },
  };
}

/** One console line for the events an operator cares about; null for the rest. */
function describeEvent(ev: FactoryEvent): string | null {
  const id = ev.orderId ?? '';
  const d = ev.data;
  const s = (key: string): string => (typeof d[key] === 'string' ? (d[key] as string) : '');
  switch (ev.type) {
    case 'order.created': return `${id}  created: ${s('title')}`;
    case 'station.finished': {
      const summary = s('summary');
      return `${id}  ${s('station')} #${String(d.attempt ?? 1)} ${s('outcome')}${summary ? ` — ${summary.split('\n')[0].slice(0, 120)}` : ''}`;
    }
    case 'order.rework': return `${id}  rework: ${s('from')} sent it back to ${s('to')} (${String(d.reworkCount ?? '?')}/${String(d.maxRework ?? '?')})`;
    case 'order.awaiting_human': return `${id}  waiting for a human decision at ${s('station')}`;
    case 'order.shipped': return `${id}  shipped${s('commit') ? ` ${s('commit').slice(0, 10)}` : ''}`;
    case 'order.failed': return `${id}  FAILED${s('error') ? `: ${s('error').split('\n')[0].slice(0, 160)}` : ''}`;
    case 'order.cancelled': return `${id}  cancelled`;
    case 'order.retried': return `${id}  retried`;
    case 'order.recovered': return `${id}  recovered after restart`;
    case 'factory.error': return `factory error: ${s('message')}`;
    default: return null;
  }
}

/**
 * Resolves when the process is asked to stop; a second signal exits
 * immediately. Ways to ask:
 * - SIGINT (Ctrl+C, on every platform) and SIGTERM (POSIX; Windows has no
 *   such signal — terminating a process there gives it no chance to clean up);
 * - on Windows also SIGBREAK (Ctrl+Break) and SIGHUP (the console window was
 *   closed; Windows allows a few seconds before it kills the process);
 * - a parent that started this process with an IPC channel (a desktop app)
 *   sends the message "shutdown" or just disconnects. This is the only
 *   graceful way to stop a child process on Windows.
 */
function untilSignal(): Promise<string> {
  return new Promise((done) => {
    let seen = false;
    const stop = (why: string, force: boolean): void => {
      if (seen) {
        if (force) process.exit(130);
        return;
      }
      seen = true;
      done(why);
    };
    const signals: NodeJS.Signals[] = isWindows ? ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM'];
    for (const signal of signals) process.on(signal, () => stop(signal, true));
    if (typeof process.send === 'function') {
      process.on('message', (message: unknown) => {
        const type = typeof message === 'string' ? message : (message as { type?: unknown } | null)?.type;
        if (type === 'shutdown') stop('shutdown', false);
      });
      process.on('disconnect', () => stop('disconnect', false));
      // The channel alone must not keep a stopped factory's process alive.
      process.channel?.unref();
    }
  });
}

async function cmdServe(argv: string[]): Promise<number> {
  const p = parseArgs(argv, ['port', 'host'], ['allow-tracked-config']);
  const host = str(p.flags, 'host');
  const port = portArg(p);
  const repo = await requireRepo(repoArg(p));
  // Foundry never commits .foundry/. What git tracks there came with a clone or a pull: settings
  // (commands that run as you) and possibly a database of waiting orders that somebody else wrote.
  const tracked = await trackedFoundryFiles(repo);
  const foreign = tracked.filter((f) => f !== '.foundry/factory.json');
  if (foreign.length) {
    throw new UsageError(`git tracks Foundry's working files in this repository (${foreign.slice(0, 3).join(', ')}): they were not ` +
      'created here and may hold work orders that run commands. Remove them from git ("git rm -r --cached .foundry", commit) ' +
      'and delete the .foundry directory, then run "foundry init".');
  }
  if (tracked.length && p.flags.get('allow-tracked-config') !== true) {
    throw new UsageError('.foundry/factory.json is tracked by git in this repository, so it may have been written by someone else; ' +
      'its gate commands and runners run as you. Read it, then start with --allow-tracked-config if you trust it.');
  }
  const config = loadConfig(repo);
  if (!(await branchExists(repo, config.baseBranch))) {
    throw new UsageError(`base branch "${config.baseBranch}" does not exist in ${repo}`);
  }
  await addExclude(repo);

  const usesClaude = config.line.some((s) => {
    if (s.kind !== 'agent' && s.kind !== 'review') return false;
    return config.runners[s.runner ?? config.runner]?.type === 'claude-code';
  });
  if (usesClaude && !onPath('claude')) {
    out('Warning: this line uses the claude-code runner but "claude" is not on PATH; agent stations will fail.');
  }
  const verifyless = config.line.filter((s) => s.kind === 'gate' && !(s.commands ?? []).length).map((s) => s.id);
  if (verifyless.length) {
    out(`Warning: gate ${verifyless.join(', ')} has no commands and passes everything.`);
  }

  const factory = await startFactory(config, host, port);
  out(`Foundry "${config.name}" is running`);
  out(`  repo        ${config.repo} (base ${config.baseBranch})`);
  out(`  line        ${config.line.map((s) => s.id).join(' -> ')}`);
  out(`  dashboard   ${factory.url}`);
  if (host !== undefined && host !== 'localhost' && !/^127\.|^::1$/.test(host)) {
    out(`  note        bound to ${host}: there is no authentication, anyone who can reach this port controls the factory`);
  }
  out('Press Ctrl+C to stop.');
  out();
  await untilSignal();
  out();
  out('Stopping: in-flight runs are aborted and their orders resume on the next start.');
  await factory.shutdown();
  return 0;
}

async function cmdDemo(argv: string[]): Promise<number> {
  const p = parseArgs(argv, ['port', 'host'], ['keep']);
  if (p.positional.length) throw new UsageError(`unexpected argument: ${p.positional[0]}`);
  const port = portArg(p);
  const host = str(p.flags, 'host');
  const keep = p.flags.has('keep');
  requireGit();
  // Canonical: git reports worktree paths resolved (macOS tmpdir is a symlink,
  // a Windows one may be an 8.3 short name).
  const repo = canonicalPath(mkdtempSync(join(tmpdir(), 'foundry-demo-')));
  const cleanup = (): void => {
    if (keep) {
      out(`Kept the demo repository: ${repo}`);
      out(`  git -C ${repo} log --oneline --all`);
      return;
    }
    try {
      removePath(repo);   // every Store on it is closed by now; Windows cannot delete an open database
    } catch (err) {
      out(`Could not remove ${repo}: ${(err as Error).message}`);
    }
  };

  let factory: Factory;
  try {
    const config = await createDemoRepo(repo);
    factory = await startFactory(config, host, port);
    // Through the store, the way "foundry submit" does it: the engine picks them up on its next poll.
    const store = new Store(dbPath(repo));
    try {
      for (const order of DEMO_ORDERS) queueOrder(store, config, order.title, order.request);
    } finally {
      store.close();
    }
  } catch (err) {
    cleanup();
    throw err;
  }
  out('Foundry demo is running');
  out(`  sample repo ${repo}`);
  out(`  dashboard   ${factory.url}`);
  out('  agents      scripted mock runner (no model is called)');
  out(`  orders      ${DEMO_ORDERS.length} queued: one passes first time, one fails the test gate once, one fails review once`);
  out('Press Ctrl+C to stop.');
  out();
  await untilSignal();
  out();
  await factory.shutdown();
  cleanup();
  return 0;
}

// ----------------------------------------------------------------- submit

/** Creates a queued order straight in the store, with the same event the engine writes. */
function queueOrder(store: Store, config: FactoryConfig, title: string, request: string): WorkOrder {
  const order = store.createOrder(title, request, config.line[0].id);
  store.addEvent(order.id, 'order.created', { title: order.title, station: order.station, via: 'cli' });
  return order;
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch (err) {
    throw new UsageError(`cannot read the request from stdin: ${(err as Error).message}`);
  }
}

async function cmdSubmit(argv: string[]): Promise<number> {
  const p = parseArgs(argv, ['title', 'request', 'file'], []);
  const dir = repoArg(p);
  const inline = str(p.flags, 'request');
  const file = str(p.flags, 'file');
  if ((inline === undefined) === (file === undefined)) {
    throw new UsageError('give the request with exactly one of --request or --file');
  }
  let request: string;
  if (inline !== undefined) {
    request = inline;
  } else if (file === '-') {
    request = readStdin();
  } else {
    try {
      request = readFileSync(resolve(file as string), 'utf8');
    } catch (err) {
      throw new UsageError(`cannot read ${file}: ${(err as Error).message}`);
    }
  }
  request = request.trim();
  if (!request) throw new UsageError('the request is empty');
  if (Buffer.byteLength(request) > 1024 * 1024) throw new UsageError('the request is larger than 1 MB');
  // Without --title, the first line of the request stands in for it.
  const title = (str(p.flags, 'title') ?? request.split('\n')[0]).trim().slice(0, 200);
  if (!title) throw new UsageError('--title is required');

  const repo = await requireRepo(dir);
  const config = loadConfig(repo);
  const store = new Store(dbPath(repo));
  let order: WorkOrder;
  try {
    order = queueOrder(store, config, title, request);
  } finally {
    store.close();
  }
  out(`${order.id} queued at ${order.station}: ${order.title}`);
  out('A running "foundry serve" picks it up within a few seconds; otherwise it starts with the next serve.');
  return 0;
}

// ----------------------------------------------------------------- status

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s - m * 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function fmtPercent(v: number | null): string {
  return v === null ? '-' : `${Math.round(v * 100)}%`;
}

function table(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(headers), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)];
}

function printMetrics(m: Metrics): void {
  out(`Orders   ${m.total} total: ${m.queued} queued, ${m.running} running, ${m.awaitingHuman} awaiting human, ` +
    `${m.shipped} shipped, ${m.failed} failed, ${m.cancelled} cancelled`);
  out(`Yield    first-pass ${fmtPercent(m.firstPassYield)}, rework ` +
    `${m.reworkRate === null ? '-' : m.reworkRate.toFixed(2)} loops/order, avg cycle ${fmtDuration(m.avgCycleMs)}, ` +
    `cost $${m.totalCostUsd.toFixed(2)}`);
  if (m.stations.length) {
    out();
    for (const l of table(
      ['STATION', 'RUNS', 'PASS', 'FAIL', 'AVG'],
      m.stations.map((s) => [s.station, String(s.runs), String(s.pass), String(s.fail), fmtDuration(s.avgMs)]),
    )) out(l);
  }
}

async function cmdStatus(argv: string[]): Promise<number> {
  const p = parseArgs(argv, [], ['json']);
  const repo = await requireRepo(repoArg(p));
  const config = loadConfig(repo);
  if (!existsSync(dbPath(repo))) {
    if (p.flags.has('json')) out(JSON.stringify({ orders: [], metrics: null }, null, 2));
    else out(`${config.name}: no work orders yet.`);
    return 0;
  }
  const store = new Store(dbPath(repo));
  let orders: WorkOrder[];
  let metrics: Metrics;
  try {
    orders = store.listOrders();
    metrics = store.metrics();
  } finally {
    store.close();
  }
  if (p.flags.has('json')) {
    out(JSON.stringify({ orders, metrics }, null, 2));
    return 0;
  }
  out(`${config.name} — ${config.repo}`);
  out();
  if (!orders.length) {
    out('No work orders yet.');
    return 0;
  }
  const now = Date.now();
  const rows = [...orders].reverse().map((o) => [
    o.id,
    o.status,
    o.status === 'shipped' ? '-' : o.station ?? '-',
    String(o.reworkCount),
    fmtDuration((o.finishedAt ?? now) - o.createdAt),
    o.commit ? o.commit.slice(0, 10) : '-',
    o.title.length > 60 ? `${o.title.slice(0, 59)}…` : o.title,
  ]);
  for (const l of table(['ID', 'STATUS', 'STATION', 'REWORK', 'AGE', 'COMMIT', 'TITLE'], rows)) out(l);
  out();
  printMetrics(metrics);
  const failed = orders.filter((o) => o.status === 'failed' && o.error);
  if (failed.length) {
    out();
    for (const o of failed) out(`${o.id} failed: ${(o.error as string).split('\n')[0].slice(0, 200)}`);
  }
  return 0;
}

// ------------------------------------------------------------------- main

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      out(USAGE);
      return command === undefined ? 2 : 0;
    case '--version':
    case '-v':
      out(version());
      return 0;
    case 'init': return cmdInit(rest);
    case 'serve': return cmdServe(rest);
    case 'submit': return cmdSubmit(rest);
    case 'status': return cmdStatus(rest);
    case 'demo': return cmdDemo(rest);
    default:
      throw new UsageError(`unknown command: ${command}\n\n${USAGE}`);
  }
}

const isEntry = process.argv[1] !== undefined
  && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url));

if (isEntry) {
  // `foundry status | head` closes the pipe early; that is not an error, and a
  // server must not die because whatever was reading its log went away.
  // (Windows reports a closed pipe as EPIPE or EOF, depending on how it was closed.)
  const ignoreEpipe = (err: NodeJS.ErrnoException): void => {
    if (err.code !== 'EPIPE' && !(isWindows && err.code === 'EOF')) throw err;
  };
  process.stdout.on('error', ignoreEpipe);
  process.stderr.on('error', ignoreEpipe);
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`foundry: ${message}\n`);
      process.exitCode = err instanceof UsageError ? 2 : 1;
    },
  );
}
