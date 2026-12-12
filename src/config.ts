// Factory configuration: the line is data. Lives at <repo>/.foundry/factory.json.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { gitSync } from './git.ts';
import { replaceFile } from './platform.ts';
import type { FactoryConfig, RunnerConfig, StationConfig, StationKind } from './types.ts';

const KINDS: readonly StationKind[] = ['agent', 'gate', 'review', 'human', 'ship'];
const RUNNER_TYPES: ReadonlyArray<RunnerConfig['type']> = ['claude-code', 'command', 'mock'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_CONCURRENCY = 64;
const MAX_REWORK = 100;
const MAX_TIMEOUT_SEC = 24 * 60 * 60;

/** `<repo>/.foundry` — factory state directory (config, database, workspaces). */
export function foundryDir(repo: string): string {
  return join(resolve(repo), '.foundry');
}
/** `<repo>/.foundry/factory.json`. */
export function configPath(repo: string): string {
  return join(foundryDir(repo), 'factory.json');
}
/** `<repo>/.foundry/foundry.db`. */
export function dbPath(repo: string): string {
  return join(foundryDir(repo), 'foundry.db');
}

const SPEC_PROMPT = `You are the specification station of a software factory.
Turn the work order below into a precise, testable specification for this repository.
You may read the repository to ground the spec in what actually exists. Do not modify any files.

# Work order {{orderId}}: {{title}}

{{request}}

# Output

Write a short specification with:
1. Goal - one or two sentences.
2. Acceptance criteria - a numbered list; each item must be objectively checkable.
3. Out of scope - what must NOT be changed.
4. Open questions - only if something is genuinely ambiguous; state the assumption you made.`;

const PLAN_PROMPT = `You are the planning station of a software factory.
Read the repository and produce an implementation plan for the specification below.
Do not modify any files.

# Work order {{orderId}}: {{title}}

{{request}}

# Specification

{{artifact:spec}}

# Output

A concise plan: the files to create or change (with paths), what changes in each,
which tests to add or update, and how to run the project's checks.
Follow the conventions already used in this repository.`;

const BUILD_PROMPT = `You are the build station of a software factory.
Implement the work order in this workspace (a git worktree dedicated to this order).

# Work order {{orderId}}: {{title}}

{{request}}

# Specification

{{artifact:spec}}

# Plan

{{artifact:plan}}

# Feedback from a previous attempt

If the section below is not empty, an earlier attempt was rejected by a verification
gate or by review. Fix every problem it describes; do not start over.

{{feedback}}

# Rules

- Make the change complete: code plus tests covering the acceptance criteria.
- Keep the diff focused on this work order; follow existing conventions.
- Run the project's tests yourself before you finish.
- Do not commit, push, or switch branches; the factory ships the result.
- Finish with a short summary of what you changed and why.`;

const REVIEW_PROMPT = `You are the independent review station of a software factory.
You did not write this change. Judge only the request and the diff below.
Do not modify any files.

# Work order {{orderId}}: {{title}}

{{request}}

# Diff under review

{{diff}}

# Instructions

Check that the diff fully does what the work order asks, is correct, includes tests
for the new behaviour, contains nothing unrelated, and introduces no security problem.
List concrete findings (file and what is wrong). Then end your answer with exactly one
final line, either

VERDICT: PASS

or

VERDICT: FAIL

Use FAIL if any finding must be fixed before this change can ship.`;

function detectBaseBranch(repo: string): string {
  try {
    // Through gitSync: the resolved git executable, and no console window on Windows.
    const out = gitSync(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: 5000 }).stdout.trim();
    // Never adopt a factory order branch as the base.
    if (out && !out.startsWith('foundry/')) return out;
  } catch { /* not a git repo, detached HEAD, or git missing */ }
  return 'main';
}

/**
 * The default line: spec -> plan -> build -> verify -> review -> ship. `verify.commands` is empty; see detectVerifyCommands.
 * `baseBranch` defaults to the branch the repository has checked out (asks git).
 */
export function defaultConfig(repo: string, baseBranch?: string): FactoryConfig {
  const abs = resolve(repo);
  return {
    name: basename(abs) || 'factory',
    repo: abs,
    baseBranch: baseBranch ?? detectBaseBranch(abs),
    concurrency: 2,
    maxRework: 3,
    runner: 'claude',
    runners: { claude: { type: 'claude-code' } },
    line: [
      { id: 'spec', kind: 'agent', title: 'Specify', prompt: SPEC_PROMPT, writes: false },
      { id: 'plan', kind: 'agent', title: 'Plan', prompt: PLAN_PROMPT, writes: false },
      { id: 'build', kind: 'agent', title: 'Build', prompt: BUILD_PROMPT, writes: true },
      { id: 'verify', kind: 'gate', title: 'Verify', commands: [], reworkTo: 'build' },
      { id: 'review', kind: 'review', title: 'Review', prompt: REVIEW_PROMPT, reworkTo: 'build' },
      { id: 'ship', kind: 'ship', title: 'Ship', shipMode: 'branch' },
    ],
  };
}

/** Guesses the repository's test commands for the verify gate (`foundry init`). */
export function detectVerifyCommands(repo: string): string[] {
  const dir = resolve(repo);
  const has = (f: string): boolean => existsSync(join(dir, f));
  const commands: string[] = [];
  if (has('package.json')) {
    try {
      const pkg: unknown = parseJson(readFileSync(join(dir, 'package.json'), 'utf8'));
      const scripts = isObject(pkg) && isObject(pkg.scripts) ? pkg.scripts : {};
      const test = scripts.test;
      // `npm init` writes a placeholder test script that always fails.
      if (typeof test === 'string' && test.trim() && !/no test specified/i.test(test)) {
        commands.push('npm test');
      }
    } catch { /* unreadable package.json: no npm gate */ }
  }
  if (has('pyproject.toml') || has('pytest.ini')) commands.push('pytest');
  if (has('Cargo.toml')) commands.push('cargo test');
  if (has('go.mod')) commands.push('go test ./...');
  return commands;
}

/**
 * JSON.parse that accepts a leading byte order mark. Windows editors
 * (PowerShell 5 `Set-Content -Encoding UTF8`, Visual Studio, older Notepad)
 * put one in front of UTF-8 files, and JSON.parse rejects it.
 */
export function parseJson(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/** Thrown by validateConfig/loadConfig; `problems` lists every issue found. */
export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[], source?: string) {
    super(`invalid factory config${source ? ` (${source})` : ''}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function validateRunner(name: string, raw: unknown, problems: string[]): RunnerConfig | null {
  const at = `runners.${name}`;
  if (!isObject(raw)) { problems.push(`${at} must be an object`); return null; }
  const type = raw.type;
  if (typeof type !== 'string' || !(RUNNER_TYPES as readonly string[]).includes(type)) {
    problems.push(`${at}.type must be one of ${RUNNER_TYPES.join(', ')}`);
    return null;
  }
  const out: RunnerConfig = { type: type as RunnerConfig['type'] };
  for (const key of ['model', 'command', 'script'] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !v.trim()) problems.push(`${at}.${key} must be a non-empty string`);
    else out[key] = v;
  }
  if (out.model !== undefined && out.model.startsWith('-')) problems.push(`${at}.model must not start with "-"`);
  if (raw.maxTurns !== undefined) {
    if (!isInt(raw.maxTurns, 1, 10000)) problems.push(`${at}.maxTurns must be a positive integer`);
    else out.maxTurns = raw.maxTurns;
  }
  if (out.type === 'command' && out.command === undefined && typeof raw.command !== 'string') {
    problems.push(`${at}.command is required for a command runner`);
  }
  return out;
}

function validateStation(
  raw: unknown, index: number, runnerNames: Set<string>, problems: string[],
): StationConfig | null {
  const at = `line[${index}]`;
  if (!isObject(raw)) { problems.push(`${at} must be an object`); return null; }
  const id = raw.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    problems.push(`${at}.id must match ${ID_RE.source}`);
    return null;
  }
  const where = `station "${id}"`;
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) {
    problems.push(`${where}: kind must be one of ${KINDS.join(', ')}`);
    return null;
  }
  const out: StationConfig = { id, kind: kind as StationKind };

  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') problems.push(`${where}: title must be a string`);
    else out.title = raw.title;
  }
  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== 'string') problems.push(`${where}: prompt must be a string`);
    else out.prompt = raw.prompt;
  }
  if ((kind === 'agent' || kind === 'review') && !(typeof raw.prompt === 'string' && raw.prompt.trim())) {
    problems.push(`${where}: ${kind} stations need a non-empty prompt`);
  }
  if (raw.writes !== undefined) {
    if (typeof raw.writes !== 'boolean') problems.push(`${where}: writes must be a boolean`);
    else if (raw.writes && kind !== 'agent') problems.push(`${where}: only agent stations may set writes`);
    else out.writes = raw.writes;
  }
  if (raw.runner !== undefined) {
    if (typeof raw.runner !== 'string' || !runnerNames.has(raw.runner)) {
      problems.push(`${where}: runner "${String(raw.runner)}" is not defined in runners`);
    } else out.runner = raw.runner;
  }
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands) || raw.commands.some((c) => typeof c !== 'string' || !c.trim())) {
      problems.push(`${where}: commands must be an array of non-empty strings`);
    } else if (kind !== 'gate' && raw.commands.length > 0) {
      problems.push(`${where}: only gate stations may have commands`);
    } else out.commands = [...(raw.commands as string[])];
  }
  if (kind === 'gate' && out.commands === undefined && raw.commands === undefined) out.commands = [];
  if (raw.env !== undefined) {
    if (!isObject(raw.env) || Object.entries(raw.env).some(([k, v]) => !ENV_NAME_RE.test(k) || typeof v !== 'string' || v.includes('\0'))) {
      problems.push(`${where}: env must be an object of variable names to strings`);
    } else if (kind !== 'gate') {
      problems.push(`${where}: only gate stations may set env`);
    } else out.env = { ...(raw.env as Record<string, string>) };
  }
  if (raw.timeoutSec !== undefined) {
    if (typeof raw.timeoutSec !== 'number' || !Number.isFinite(raw.timeoutSec)
      || raw.timeoutSec <= 0 || raw.timeoutSec > MAX_TIMEOUT_SEC) {
      problems.push(`${where}: timeoutSec must be a number between 0 and ${MAX_TIMEOUT_SEC}`);
    } else out.timeoutSec = raw.timeoutSec;
  }
  if (raw.reworkTo !== undefined) {
    if (typeof raw.reworkTo !== 'string') problems.push(`${where}: reworkTo must be a station id`);
    else if (kind !== 'gate' && kind !== 'review' && kind !== 'human') {
      problems.push(`${where}: only gate, review and human stations may set reworkTo`);
    } else out.reworkTo = raw.reworkTo; // target checked once all ids are known
  }
  if (raw.shipMode !== undefined) {
    if (raw.shipMode !== 'branch' && raw.shipMode !== 'merge') {
      problems.push(`${where}: shipMode must be "branch" or "merge"`);
    } else if (kind !== 'ship') problems.push(`${where}: only ship stations may set shipMode`);
    else out.shipMode = raw.shipMode;
  }
  return out;
}

/**
 * Checks a parsed config object and returns a normalised copy. Throws
 * ConfigError listing every problem. Unknown keys are dropped.
 */
export function validateConfig(obj: unknown): FactoryConfig {
  const problems: string[] = [];
  if (!isObject(obj)) throw new ConfigError(['config must be a JSON object']);

  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : null;
  if (!name) problems.push('name must be a non-empty string');

  const repo = typeof obj.repo === 'string' && isAbsolute(obj.repo) ? obj.repo : null;
  if (!repo) problems.push('repo must be an absolute path');

  const baseBranch = typeof obj.baseBranch === 'string' ? obj.baseBranch : '';
  // Conservative subset of git's ref rules; also keeps it from being read as an option.
  if (!baseBranch || baseBranch.startsWith('-') || /[\s~^:?*[\\\x00-\x1f\x7f]/.test(baseBranch)
    || baseBranch.includes('..') || baseBranch.includes('@{') || baseBranch.endsWith('/')
    || baseBranch.endsWith('.lock') || baseBranch.startsWith('/')) {
    problems.push('baseBranch must be a valid branch name');
  }

  if (!isInt(obj.concurrency, 1, MAX_CONCURRENCY)) {
    problems.push(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }
  if (!isInt(obj.maxRework, 0, MAX_REWORK)) {
    problems.push(`maxRework must be an integer between 0 and ${MAX_REWORK}`);
  }

  const runners: Record<string, RunnerConfig> = {};
  if (!isObject(obj.runners) || Object.keys(obj.runners).length === 0) {
    problems.push('runners must be a non-empty object');
  } else {
    for (const [runnerName, raw] of Object.entries(obj.runners)) {
      if (!ID_RE.test(runnerName)) { problems.push(`runner name "${runnerName}" must match ${ID_RE.source}`); continue; }
      const r = validateRunner(runnerName, raw, problems);
      if (r) runners[runnerName] = r;
    }
  }
  const runnerNames = new Set(isObject(obj.runners) ? Object.keys(obj.runners) : []);
  if (typeof obj.runner !== 'string' || !runnerNames.has(obj.runner)) {
    problems.push(`runner "${String(obj.runner)}" is not defined in runners`);
  }

  const line: StationConfig[] = [];
  if (!Array.isArray(obj.line) || obj.line.length === 0) {
    problems.push('line must be a non-empty array of stations');
  } else {
    const position = new Map<string, number>();
    obj.line.forEach((raw, i) => {
      const st = validateStation(raw, i, runnerNames, problems);
      if (!st) return;
      if (position.has(st.id)) { problems.push(`station id "${st.id}" is used more than once`); return; }
      position.set(st.id, i);
      line.push(st);
    });
    obj.line.forEach((raw, i) => {
      if (!isObject(raw) || typeof raw.reworkTo !== 'string' || typeof raw.id !== 'string') return;
      const target = position.get(raw.reworkTo);
      if (target === undefined) problems.push(`station "${raw.id}": reworkTo "${raw.reworkTo}" is not a station`);
      else if (target >= i) problems.push(`station "${raw.id}": reworkTo "${raw.reworkTo}" must be an earlier station`);
    });
    const ships = line.filter((s) => s.kind === 'ship');
    if (ships.length > 1) problems.push('the line may contain at most one ship station');
    if (ships.length === 1 && line[line.length - 1]?.kind !== 'ship' && obj.line.length === line.length) {
      problems.push('the ship station must be the last station');
    }
  }

  if (problems.length) throw new ConfigError(problems);
  return {
    name: name as string,
    repo: repo as string,
    baseBranch,
    concurrency: obj.concurrency as number,
    maxRework: obj.maxRework as number,
    runner: obj.runner as string,
    runners,
    line,
  };
}

/**
 * Reads and validates `<dir>/.foundry/factory.json`. Missing top-level keys
 * fall back to defaultConfig; `repo` is always the resolved `dir` (a moved or
 * cloned repository keeps working). Throws if the file is missing or invalid.
 */
export function loadConfig(dir: string): FactoryConfig {
  return parseConfig(dir, readConfigText(dir));
}

/** The text of `<dir>/.foundry/factory.json`. Throws if the file is missing or unreadable. */
export function readConfigText(dir: string): string {
  const file = configPath(resolve(dir));
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`no factory config at ${file} — run "foundry init" in the repository first`);
    }
    throw new Error(`cannot read ${file}: ${(err as Error).message}`);
  }
}

/** What loadConfig makes of the config file's `text` (for a caller that has to know exactly which text it opened). */
export function parseConfig(dir: string, text: string): FactoryConfig {
  const repo = resolve(dir);
  const file = configPath(repo);
  let parsed: unknown;
  try {
    parsed = parseJson(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(parsed)) throw new ConfigError(['config must be a JSON object'], file);
  try {
    // git is asked for the checked-out branch only when the file names no base branch.
    const base = typeof parsed.baseBranch === 'string' ? parsed.baseBranch : undefined;
    return validateConfig({ ...defaultConfig(repo, base), ...parsed, repo });
  } catch (err) {
    if (err instanceof ConfigError) throw new ConfigError(err.problems, file);
    throw err;
  }
}

/** Validates and writes the config to `<config.repo>/.foundry/factory.json` (atomic); returns the path. */
export function saveConfig(config: FactoryConfig): string {
  const valid = validateConfig(config);
  const file = configPath(valid.repo);
  mkdirSync(foundryDir(valid.repo), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(valid, null, 2)}\n`);
  replaceFile(tmp, file);
  return file;
}
