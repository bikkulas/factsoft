// Opening, initialising and running factories for the desktop app, on top of
// the same core modules the CLI uses. No Electron in here.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  configPath, dbPath, defaultConfig, detectVerifyCommands, loadConfig, parseConfig, readConfigText, saveConfig,
} from '../../src/config.ts';
import { DEMO_ORDERS, createDemoRepo } from '../../src/demo.ts';
import { Engine } from '../../src/engine.ts';
import { addExclude, branchExists, repoRoot, trackedFoundryFiles } from '../../src/git.ts';
import { canonicalPath, removePath, resolveCommand, samePath, shellCwdProblem } from '../../src/platform.ts';
import { createServer } from '../../src/server.ts';
import { Store } from '../../src/store.ts';
import type { FactoryConfig, FactoryEvent, WorkOrder } from '../../src/types.ts';

/** What "Open a repository…" found in a folder, in terms the launcher can show. */
export interface Inspection {
  /** The folder that was chosen. */
  path: string;
  /** The repository it belongs to (its top level), when it is one. */
  root: string | null;
  /** ready: has a factory. needs-init: a repository without one. problem: cannot be opened. */
  status: 'ready' | 'needs-init' | 'problem';
  name: string | null;
  /** Why it cannot be opened, in plain words (status "problem"). */
  problem: string | null;
  /** What initialising would create (status "needs-init"). */
  plan: InitPlan | null;
  /** Things that will not stop the factory from opening but will bite later. */
  warnings: string[];
  /** Identifies the exact settings file that was inspected (status "ready"); `openFactory` opens no other. */
  configHash: string | null;
  /** What the user has to confirm before this factory is opened; null when nothing (already confirmed, or not "ready"). */
  trust: TrustRequest | null;
}

/**
 * A factory's settings decide which commands run on this computer, as the
 * user. A repository that was cloned or copied can bring settings (and
 * waiting work orders) written by someone else, so the first time a
 * repository is opened here, and whenever its settings file has changed
 * since, the user is shown this and asked.
 */
export interface TrustRequest {
  /** The settings file is in the repository's git history: it came with the repository. */
  tracked: boolean;
  /** Gate commands, in line order. */
  commands: Array<{ station: string; command: string }>;
  /** Programs that runners start: `command` runner command lines and `mock` runner scripts. */
  programs: string[];
  /** Work orders already in this repository's database that would start at once; null when it cannot be read. */
  pendingOrders: number | null;
}

export interface InspectOptions {
  /** True when the user already confirmed this settings file (by hash) for this repository. */
  trusted?: (root: string, configHash: string) => boolean;
}

export interface InitPlan {
  configFile: string;
  baseBranch: string;
  stations: Array<{ id: string; title: string; kind: string }>;
  verifyCommands: string[];
}

export interface RunningFactory {
  kind: 'demo' | 'repo';
  name: string;
  repo: string;
  /** `http://127.0.0.1:<port>` */
  origin: string;
  url: string;
  /** The secret of this launch: the server answers `/api/*` only to requests that carry it (cookie `foundry_token`). */
  token: string;
  orders(): WorkOrder[];
  /** Orders that are being worked on, or would be picked up, right now. */
  inProgress(): number;
  onEvent(listener: (ev: FactoryEvent) => void): void;
  /** Stops the server and the engine (in-flight runs are aborted and resume on the next start) and closes the store. */
  shutdown(): Promise<void>;
}

function problem(path: string, root: string | null, text: string): Inspection {
  return { path, root, status: 'problem', name: null, problem: text, plan: null, warnings: [], configHash: null, trust: null };
}

/** Identifies a settings file by its content. */
export function hashConfigText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The hash of the settings file `root` has now (what `openFactory` wants to be told). */
export function configHash(root: string): string {
  return hashConfigText(readConfigText(root));
}

/** Orders in the repository's database that an engine would start working on at once. Reads only. */
function pendingOrders(root: string): number | null {
  const file = dbPath(root);
  if (!existsSync(file)) return 0;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('queued', 'running')").get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
  } catch {
    return null;   // not a database Foundry can read: opening it will say so
  } finally {
    try { db?.close(); } catch { /* never opened */ }
  }
}

function trustRequest(config: FactoryConfig, tracked: boolean): TrustRequest {
  const commands: TrustRequest['commands'] = [];
  for (const s of config.line) {
    if (s.kind !== 'gate') continue;
    for (const command of s.commands ?? []) commands.push({ station: s.title ?? s.id, command });
  }
  const programs: string[] = [];
  for (const [name, r] of Object.entries(config.runners)) {
    if (r.type === 'command' && typeof r.command === 'string') programs.push(`${name}: ${r.command}`);
    if (r.type === 'mock' && typeof r.script === 'string') programs.push(`${name}: script ${r.script}`);
  }
  return { tracked, commands, programs, pendingOrders: pendingOrders(config.repo) };
}

function usesClaude(config: FactoryConfig): boolean {
  return config.line.some((s) => (s.kind === 'agent' || s.kind === 'review')
    && config.runners[s.runner ?? config.runner]?.type === 'claude-code');
}

function configWarnings(config: FactoryConfig): string[] {
  const warnings: string[] = [];
  if (usesClaude(config) && resolveCommand(process.env.FOUNDRY_CLAUDE_BIN || 'claude') === null) {
    warnings.push('Claude Code was not found on this computer. The factory will open, but every work order ' +
      'will fail at its first agent station until Claude Code is installed and signed in.');
  }
  const empty = config.line.filter((s) => s.kind === 'gate' && !(s.commands ?? []).length).map((s) => s.title ?? s.id);
  if (empty.length) {
    warnings.push(`The ${empty.join(', ')} gate has no commands, so it passes everything. ` +
      `Add your test commands to ${configPath(config.repo)}.`);
  }
  return warnings;
}

/** Looks at a folder without changing anything. */
export async function inspectRepo(path: string, opts: InspectOptions = {}): Promise<Inspection> {
  // Gates and the Claude Code shim run through cmd.exe, which cannot work in a network path.
  const unc = shellCwdProblem(path);
  if (unc) return problem(path, null, unc);
  let isDir = false;
  try {
    isDir = statSync(path).isDirectory();
  } catch { /* missing */ }
  if (!isDir) return problem(path, null, 'This folder no longer exists.');
  if (resolveCommand('git') === null) {
    return problem(path, null, 'Git is not installed on this computer. Foundry needs Git to work on a repository.');
  }
  const top = await repoRoot(path);
  if (top === null) {
    return problem(path, null, 'This folder is not a git repository. Foundry works on git repositories: ' +
      'choose a folder that was cloned or created with git.');
  }
  // Keep the path as chosen when it already is the top level (git reports it resolved, with forward slashes).
  const root = samePath(path, top) ? path : top;
  // .foundry is never committed by Foundry. What git tracks there came with the repository.
  const tracked = await trackedFoundryFiles(root);
  const foreign = tracked.filter((f) => f !== '.foundry/factory.json');
  if (foreign.length) {
    return problem(path, root, `This repository's git history contains Foundry's working files (${foreign.slice(0, 3).join(', ')}` +
      `${foreign.length > 3 ? ', …' : ''}). They were not created on this computer and may hold work orders that ` +
      'would run commands here, so Foundry will not open it. To use this repository, remove them from git ' +
      '("git rm -r --cached .foundry", then commit) and delete the .foundry folder.');
  }

  if (existsSync(configPath(root))) {
    let config: FactoryConfig;
    let hash: string;
    try {
      const text = readConfigText(root);
      hash = hashConfigText(text);
      config = parseConfig(root, text);
    } catch (err) {
      return problem(path, root, `The factory settings of this repository cannot be read: ${(err as Error).message}`);
    }
    if (!(await branchExists(root, config.baseBranch))) {
      return problem(path, root, `The factory's base branch "${config.baseBranch}" does not exist in this repository.`);
    }
    const trusted = opts.trusted?.(root, hash) === true;
    return {
      path, root, status: 'ready', name: config.name, problem: null, plan: null, warnings: configWarnings(config),
      configHash: hash,
      trust: trusted ? null : trustRequest(config, tracked.length > 0),
    };
  }

  const config = defaultConfig(root);
  if (!(await branchExists(root, config.baseBranch))) {
    return problem(path, root, `This repository has no commits yet (branch "${config.baseBranch}" is empty). ` +
      'Make a first commit, then open it again.');
  }
  const verifyCommands = detectVerifyCommands(root);
  const verify = config.line.find((s) => s.id === 'verify');
  if (verify) verify.commands = verifyCommands;
  return {
    path, root, status: 'needs-init', name: config.name, problem: null,
    plan: {
      configFile: configPath(root),
      baseBranch: config.baseBranch,
      stations: config.line.map((s) => ({ id: s.id, title: s.title ?? s.id, kind: s.kind })),
      verifyCommands,
    },
    warnings: configWarnings(config),
    configHash: null,
    trust: null,
  };
}

/** What `foundry init` does: writes the default line with the detected verify commands and keeps `.foundry/` out of git. */
export async function initRepo(root: string): Promise<FactoryConfig> {
  if (existsSync(configPath(root))) return loadConfig(root);
  const config = defaultConfig(root);
  if (!(await branchExists(root, config.baseBranch))) {
    throw new Error(`branch "${config.baseBranch}" has no commits yet`);
  }
  const verify = config.line.find((s) => s.id === 'verify');
  if (verify) verify.commands = detectVerifyCommands(root);
  saveConfig(config);
  await addExclude(root);
  return loadConfig(root);
}

interface StartOptions {
  kind: 'demo' | 'repo';
  webDir: string;
  /** Runs after everything is stopped and the store is closed. */
  afterShutdown?: () => void;
}

/** Engine + HTTP server over `config`, on a free port of 127.0.0.1. */
async function start(config: FactoryConfig, opts: StartOptions): Promise<RunningFactory & { engine: Engine }> {
  const store = new Store(dbPath(config.repo));
  let engine: Engine;
  try {
    engine = new Engine(config, store);
  } catch (err) {
    store.close();
    throw err;
  }
  // Loopback is shared by every process and every user logged on to this computer; the window is the only client.
  const token = randomBytes(32).toString('hex');
  const server = createServer(engine, { host: '127.0.0.1', port: 0, webDir: opts.webDir, token });
  let port: number;
  try {
    ({ port } = await server.listen());
  } catch (err) {
    store.close();
    throw err;
  }
  try {
    engine.start();   // refuses when another process (a `foundry serve`) already works this repository
  } catch (err) {
    await server.close();
    store.close();
    throw err;
  }
  const origin = `http://127.0.0.1:${port}`;
  let stopped: Promise<void> | null = null;
  return {
    engine,
    kind: opts.kind,
    name: config.name,
    repo: config.repo,
    origin,
    url: `${origin}/`,
    token,
    orders: () => store.listOrders(),
    inProgress: () => store.listOrders().filter((o) => o.status === 'running' || o.status === 'queued').length,
    onEvent: (listener) => { engine.on('event', listener); },
    shutdown(): Promise<void> {
      stopped ??= (async () => {
        try {
          await server.close();
          await engine.stop();
        } finally {
          try { store.close(); } catch { /* already closed */ }
          opts.afterShutdown?.();
        }
      })();
      return stopped;
    },
  };
}

/**
 * Opens the factory of the repository at `root` (which must have a config).
 * `approvedHash` names the settings file the caller means (`Inspection.configHash`,
 * or `configHash(root)` for a file this app has just written): a file that
 * has changed since is not opened, because its commands were never shown.
 */
export async function openFactory(root: string, webDir: string, approvedHash: string): Promise<RunningFactory> {
  const text = readConfigText(root);
  if (hashConfigText(text) !== approvedHash) {
    throw new Error(`The factory settings in ${configPath(root)} changed while the repository was being opened. Open it again.`);
  }
  const config = parseConfig(root, text);
  const unc = shellCwdProblem(root);
  if (unc) throw new Error(unc);
  const foreign = (await trackedFoundryFiles(root)).filter((f) => f !== '.foundry/factory.json');
  if (foreign.length) throw new Error(`git tracks Foundry's working files in ${root} (${foreign[0]}); they did not come from this computer`);
  if (!(await branchExists(root, config.baseBranch))) {
    throw new Error(`base branch "${config.baseBranch}" does not exist in ${root}`);
  }
  await addExclude(root);
  return start(config, { kind: 'repo', webDir });
}

/**
 * The built-in demo: a throwaway sample repository in the temp directory,
 * scripted mock agents, three orders queued. Needs git and nothing else. The
 * repository is deleted when the factory is shut down.
 */
export async function startDemo(webDir: string, log: (message: string) => void = () => {}): Promise<RunningFactory> {
  if (resolveCommand('git') === null) {
    throw new Error('Git is not installed on this computer. The demo needs Git to create its sample repository.');
  }
  // Canonical: git reports worktree paths resolved (a Windows temp path may be an 8.3 short name).
  const repo = canonicalPath(mkdtempSync(join(tmpdir(), 'foundry-demo-')));
  const cleanup = (): void => {
    try {
      removePath(repo);
    } catch (err) {
      // Left for the system's temp cleanup, but said: a leftover is a bug worth seeing in main.log.
      log(`the demo repository could not be removed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  try {
    const config = await createDemoRepo(repo);
    const factory = await start(config, { kind: 'demo', webDir, afterShutdown: cleanup });
    try {
      for (const order of DEMO_ORDERS) factory.engine.submit(order.title, order.request);
    } catch (err) {
      await factory.shutdown();
      throw err;
    }
    return factory;
  } catch (err) {
    cleanup();
    throw err;
  }
}
