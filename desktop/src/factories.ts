// Opening, initialising and running factories for the desktop app, on top of
// the same core modules the CLI uses. No Electron in here.

import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configPath, dbPath, defaultConfig, detectVerifyCommands, loadConfig, saveConfig,
} from '../../src/config.ts';
import { DEMO_ORDERS, createDemoRepo } from '../../src/demo.ts';
import { Engine } from '../../src/engine.ts';
import { addExclude, branchExists, repoRoot } from '../../src/git.ts';
import { canonicalPath, removePath, resolveCommand, samePath } from '../../src/platform.ts';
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
  orders(): WorkOrder[];
  /** Orders that are being worked on, or would be picked up, right now. */
  inProgress(): number;
  onEvent(listener: (ev: FactoryEvent) => void): void;
  /** Stops the server and the engine (in-flight runs are aborted and resume on the next start) and closes the store. */
  shutdown(): Promise<void>;
}

function problem(path: string, root: string | null, text: string): Inspection {
  return { path, root, status: 'problem', name: null, problem: text, plan: null, warnings: [] };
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
export async function inspectRepo(path: string): Promise<Inspection> {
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

  if (existsSync(configPath(root))) {
    let config: FactoryConfig;
    try {
      config = loadConfig(root);
    } catch (err) {
      return problem(path, root, `The factory settings of this repository cannot be read: ${(err as Error).message}`);
    }
    if (!(await branchExists(root, config.baseBranch))) {
      return problem(path, root, `The factory's base branch "${config.baseBranch}" does not exist in this repository.`);
    }
    return { path, root, status: 'ready', name: config.name, problem: null, plan: null, warnings: configWarnings(config) };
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
  const server = createServer(engine, { host: '127.0.0.1', port: 0, webDir: opts.webDir });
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

/** Opens the factory of the repository at `root` (which must have a config). */
export async function openFactory(root: string, webDir: string): Promise<RunningFactory> {
  const config = loadConfig(root);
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
