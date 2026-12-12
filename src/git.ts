// Git plumbing for the factory. Everything goes through execFile with an
// argument array — never a shell — so branch names, paths and messages cannot
// be interpreted as shell syntax. Every export has a one-line summary.
//
// Conventions: `repo` is the main checkout (FactoryConfig.repo), `workspace`
// is an order's worktree (<repo>/.foundry/workspaces/<id>), `branch` is the
// order branch (foundry/<id>), `baseBranch` is FactoryConfig.baseBranch.
// Functions throw GitError when git itself fails; expected "no" answers are
// returned as values (false / null / { ok: false }).

import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { childEnv, gitPlatformEnv, gitProgram, removePath } from './platform.ts';

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

/** Identity used for factory commits and merges. */
export const FOUNDRY_AUTHOR = { name: 'Foundry', email: 'foundry@localhost' } as const;

export interface GitResult { code: number; stdout: string; stderr: string }

export interface GitOptions {
  env?: Record<string, string>;   // extra environment variables
  timeoutMs?: number;             // default 120 s
  allowFail?: boolean;            // return non-zero exits instead of throwing
}

/** A git command that exited non-zero (or could not be started). */
export class GitError extends Error {
  args: string[];
  code: number;
  stdout: string;
  stderr: string;
  constructor(args: string[], code: number, stdout: string, stderr: string) {
    const detail = (stderr.trim() || stdout.trim() || `exit code ${code}`).slice(-2000);
    super(`git ${args.join(' ')} failed: ${detail}`);
    this.name = 'GitError';
    this.args = args;
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // If Foundry is started from a git hook these would point every command at
  // the wrong repository.
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR']) delete env[k];
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  // Windows: core.longpaths, so deep worktree paths are not cut off at 260 characters.
  return childEnv(gitPlatformEnv({ ...env, ...extra }));
}

/**
 * The git executable, as an absolute path. Most commands run with an order's
 * workspace as their directory, and Windows would look there first for a
 * bare `git`: a `git.exe` written by an agent must never be the one whose
 * diff the reviewer sees or that makes the ship commit.
 */
function gitBinary(args: string[]): string {
  const file = gitProgram();
  if (file === null) throw new GitError(args, -1, '', 'git was not found on PATH');
  return file;
}

/** Runs `git <args>` in `cwd`; throws GitError on non-zero exit unless `allowFail`. */
export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    let file: string;
    try { file = gitBinary(args); } catch (err) { reject(err as Error); return; }
    execFile(file, args, {
      cwd,
      env: gitEnv(opts.env),
      maxBuffer: MAX_BUFFER,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (!err) { resolvePromise({ code: 0, stdout, stderr }); return; }
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
      if (typeof e.code === 'number' && !e.killed) {
        if (opts.allowFail) resolvePromise({ code: e.code, stdout, stderr });
        else reject(new GitError(args, e.code, stdout, stderr));
        return;
      }
      // Spawn failure (git missing, bad cwd), timeout, or output overflow.
      reject(new GitError(args, -1, stdout ?? '', `${stderr ?? ''}${e.message}`));
    });
  });
}

/** Synchronous twin of `git()` (used by the synchronous diff helpers). */
export function gitSync(cwd: string, args: string[], opts: GitOptions = {}): GitResult {
  const file = gitBinary(args);
  try {
    const stdout = execFileSync(file, args, {
      cwd,
      env: gitEnv(opts.env),
      maxBuffer: MAX_BUFFER,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number | null; stdout?: string; stderr?: string };
    const stdout = typeof e.stdout === 'string' ? e.stdout : '';
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    if (typeof e.status === 'number') {
      if (opts.allowFail) return { code: e.status, stdout, stderr };
      throw new GitError(args, e.status, stdout, stderr);
    }
    throw new GitError(args, -1, stdout, `${stderr}${e.message}`);
  }
}

/** True if `dir` exists and is inside a git work tree. */
export async function isGitRepo(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    const r = await git(dir, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
    return r.code === 0 && r.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/** Top-level directory of the work tree containing `dir`, or null if `dir` is not inside one. */
export async function repoRoot(dir: string): Promise<string | null> {
  if (!existsSync(dir)) return null;
  try {
    const r = await git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
    return r.code === 0 && r.stdout.trim() ? resolve(r.stdout.trim()) : null;
  } catch {
    return null;
  }
}

/** True if commit `ancestor` is reachable from `ref` (equal counts). */
export async function isAncestor(repo: string, ancestor: string, ref: string): Promise<boolean> {
  const r = await git(repo, ['merge-base', '--is-ancestor', ancestor, ref], { allowFail: true });
  return r.code === 0;
}

/** Best common ancestor of two refs, or null if there is none. */
export async function mergeBase(repo: string, a: string, b: string): Promise<string | null> {
  const r = await git(repo, ['merge-base', a, b], { allowFail: true });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Name of the checked-out branch, or null when HEAD is detached. */
export async function currentBranch(cwd: string): Promise<string | null> {
  const r = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** True if the local branch exists. */
export async function branchExists(repo: string, branch: string): Promise<boolean> {
  const r = await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true });
  return r.code === 0;
}

/** Commit sha of `ref` (default HEAD) as seen from `cwd`; throws if it does not resolve. */
export async function headSha(cwd: string, ref = 'HEAD'): Promise<string> {
  const r = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  if (r.code !== 0 || !r.stdout.trim()) throw new GitError(['rev-parse', ref], r.code, r.stdout, r.stderr || `unknown revision ${ref}`);
  return r.stdout.trim();
}

/** True if the work tree has uncommitted changes (untracked files count unless `includeUntracked` is false). */
export async function isDirty(cwd: string, includeUntracked = true): Promise<boolean> {
  const r = await git(cwd, ['status', '--porcelain', includeUntracked ? '--untracked-files=normal' : '--untracked-files=no']);
  return r.stdout.trim().length > 0;
}

/** Adds `pattern` (default `.foundry/`) to the repo's `.git/info/exclude`; returns true if it was added, false if already present. */
export async function addExclude(repo: string, pattern = '.foundry/'): Promise<boolean> {
  const r = await git(repo, ['rev-parse', '--git-path', 'info/exclude']);
  const rel = r.stdout.trim();
  const file = isAbsolute(rel) ? rel : resolve(repo, rel);
  let existing = '';
  try {
    existing = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existing.split(/\r?\n/).some((line) => line.trim() === pattern)) return false;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}${pattern}\n`);
  return true;
}

/**
 * Files under `.foundry/` that are part of the repository's history or index
 * (paths relative to `repo`, forward slashes). Foundry keeps that directory
 * out of git, so anything listed here arrived with a clone or a pull: a
 * config or database somebody else wrote.
 */
export async function trackedFoundryFiles(repo: string): Promise<string[]> {
  const r = await git(repo, ['-c', 'core.quotepath=false', 'ls-files', '-z', '--', '.foundry']);
  return r.stdout.split('\0').filter((f) => f.length > 0);
}

async function isWorktreeAt(workspace: string): Promise<boolean> {
  if (!existsSync(join(workspace, '.git'))) return false;
  try {
    const r = await git(workspace, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
    return r.code === 0 && r.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Makes sure `workspace` is a worktree on `branch`. Creates the branch from
 * `baseBranch` if it does not exist; if it does (crash recovery, retry) the
 * worktree is re-attached to it with its commits intact. Idempotent.
 * Returns `{ created }` — false when the worktree was already there.
 */
export async function ensureWorktree(
  repo: string, workspace: string, branch: string, baseBranch: string,
): Promise<{ created: boolean }> {
  if (await isWorktreeAt(workspace)) {
    const on = await currentBranch(workspace);
    if (on !== branch) {
      throw new Error(`workspace ${workspace} is on ${on ?? 'a detached HEAD'}, expected ${branch}`);
    }
    return { created: false };
  }
  // Forget worktrees whose directories were deleted behind git's back,
  // otherwise the branch still counts as "checked out" and add fails.
  await git(repo, ['worktree', 'prune']);
  if (existsSync(workspace)) removePath(workspace);
  mkdirSync(dirname(workspace), { recursive: true });
  if (await branchExists(repo, branch)) {
    await git(repo, ['worktree', 'add', '--', workspace, branch]);
  } else {
    const base = await git(repo, ['rev-parse', '--verify', '--quiet', `${baseBranch}^{commit}`], { allowFail: true });
    if (base.code !== 0) {
      throw new Error(`base branch "${baseBranch}" does not exist in ${repo} (does the repository have a commit yet?)`);
    }
    await git(repo, ['worktree', 'add', '-b', branch, '--', workspace, base.stdout.trim()]);
  }
  return { created: true };
}

/** Removes the worktree directory and its git registration (uncommitted changes are discarded); the branch is kept. Never throws if it is already gone. */
export async function removeWorktree(repo: string, workspace: string): Promise<void> {
  if (existsSync(workspace)) {
    const r = await git(repo, ['worktree', 'remove', '--force', '--', workspace], { allowFail: true });
    // Windows cannot delete files that are still open; removePath retries while a just-killed process lets go.
    if (r.code !== 0 || existsSync(workspace)) removePath(workspace);
  }
  await git(repo, ['worktree', 'prune'], { allowFail: true });
}

/** Deletes a local branch (force); false if it did not exist or is checked out somewhere. */
export async function deleteBranch(repo: string, branch: string): Promise<boolean> {
  const r = await git(repo, ['branch', '-D', '--', branch], { allowFail: true });
  return r.code === 0;
}

function capText(text: string, maxBytes?: number): string {
  if (!maxBytes || maxBytes <= 0) return text;
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  // Trim to the cap, then back to the previous newline so no diff line (or
  // multi-byte character) is cut in half.
  let end = maxBytes;
  const nl = buf.lastIndexOf(0x0a, end);
  if (nl > 0) end = nl + 1;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString('utf8')}\n[diff truncated: ${buf.length - end} more bytes]\n`;
}

const SHA = /^[0-9a-f]{7,64}$/i;
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '-M'];

// A scratch index lets us stage everything (including untracked files) to
// diff it without touching the workspace's real index.
function scratchIndex(realIndex: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'foundry-index-'));
  const file = join(dir, 'index');
  try {
    if (existsSync(realIndex)) copyFileSync(realIndex, file); // keeps stat cache: no full re-hash
  } catch { /* start from an empty index instead */ }
  return { dir, file };
}

/**
 * Everything the order changed relative to where it forked from `baseBranch`:
 * commits on the order branch plus staged, unstaged and untracked (non-ignored)
 * files in `workspace`. Unified diff text, '' when nothing changed. `maxBytes`
 * caps the result (truncated at a line boundary with a marker). `forkPoint`
 * (the recorded commit the branch started from) is used when known: once the
 * branch has been merged, its merge-base with `baseBranch` is its own tip.
 */
export async function diffAgainstBase(
  workspace: string, baseBranch: string, maxBytes?: number, forkPoint?: string | null,
): Promise<string> {
  let base = forkPoint && SHA.test(forkPoint) ? forkPoint : '';
  if (!base) {
    const mb = await git(workspace, ['merge-base', baseBranch, 'HEAD'], { allowFail: true });
    base = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : baseBranch;
  }
  const idx = (await git(workspace, ['rev-parse', '--git-path', 'index'])).stdout.trim();
  const scratch = scratchIndex(isAbsolute(idx) ? idx : resolve(workspace, idx));
  try {
    const env = { GIT_INDEX_FILE: scratch.file };
    await git(workspace, ['add', '-A'], { env });
    const d = await git(workspace, ['diff', '--cached', ...DIFF_FLAGS, base, '--'], { env });
    return capText(d.stdout, maxBytes);
  } finally {
    try { removePath(scratch.dir); } catch { /* a leftover temp directory must not fail the diff */ }
  }
}

/** Synchronous twin of `diffAgainstBase` (Engine.diff is synchronous). */
export function diffAgainstBaseSync(
  workspace: string, baseBranch: string, maxBytes?: number, forkPoint?: string | null,
): string {
  let base = forkPoint && SHA.test(forkPoint) ? forkPoint : '';
  if (!base) {
    const mb = gitSync(workspace, ['merge-base', baseBranch, 'HEAD'], { allowFail: true });
    base = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : baseBranch;
  }
  const idx = gitSync(workspace, ['rev-parse', '--git-path', 'index']).stdout.trim();
  const scratch = scratchIndex(isAbsolute(idx) ? idx : resolve(workspace, idx));
  try {
    const env = { GIT_INDEX_FILE: scratch.file };
    gitSync(workspace, ['add', '-A'], { env });
    const d = gitSync(workspace, ['diff', '--cached', ...DIFF_FLAGS, base, '--'], { env });
    return capText(d.stdout, maxBytes);
  } finally {
    try { removePath(scratch.dir); } catch { /* a leftover temp directory must not fail the diff */ }
  }
}

/** Committed changes on `branch` since it forked from `baseBranch` (`git diff base...branch`), run in the main repo; '' if the branch is gone. For orders whose worktree was removed. */
export async function diffBranches(repo: string, baseBranch: string, branch: string, maxBytes?: number): Promise<string> {
  if (!(await branchExists(repo, branch))) return '';
  const d = await git(repo, ['diff', ...DIFF_FLAGS, `${baseBranch}...${branch}`, '--']);
  return capText(d.stdout, maxBytes);
}

/** Synchronous twin of `diffBranches`. */
export function diffBranchesSync(repo: string, baseBranch: string, branch: string, maxBytes?: number): string {
  const exists = gitSync(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true });
  if (exists.code !== 0) return '';
  const d = gitSync(repo, ['diff', ...DIFF_FLAGS, `${baseBranch}...${branch}`, '--']);
  return capText(d.stdout, maxBytes);
}

/** An order as the diff helpers need it. `baseSha` is the recorded fork point, `commit` the shipped sha. */
export interface OrderDiffTarget {
  repo: string; workspace: string | null; branch: string; baseBranch: string;
  commit?: string | null; baseSha?: string | null;
}

// How to diff an order whose worktree is gone, as a list of attempts: the
// first that yields text wins. Each is [git args, ok exit codes are 0 only].
function goneWorktreeDiffArgs(o: OrderDiffTarget, mergeParent: string | null): string[][] {
  const tip = o.commit && SHA.test(o.commit) ? o.commit : null;
  const attempts: string[][] = [];
  // Everything from the fork point to the tip: complete whatever happened to
  // the base branch since, and however many commits the order made.
  if (o.baseSha && SHA.test(o.baseSha)) attempts.push(['diff', ...DIFF_FLAGS, o.baseSha, tip ?? `refs/heads/${o.branch}`, '--']);
  attempts.push(['diff', ...DIFF_FLAGS, `${o.baseBranch}...${tip ?? `refs/heads/${o.branch}`}`, '--']);
  if (tip) {
    // No recorded fork point and already merged: the first parent of the
    // merge commit is the base the branch was merged into.
    if (mergeParent) attempts.push(['diff', ...DIFF_FLAGS, `${mergeParent}...${tip}`, '--']);
    attempts.push(['show', '--format=', ...DIFF_FLAGS, tip, '--']);
  }
  return attempts;
}

function mergeParentFrom(revList: string, tip: string): string | null {
  // `rev-list --parents` lines: "<merge> <parent1> <parent2>"; newest first, so the last match is the first merge.
  let found: string | null = null;
  for (const line of revList.split('\n')) {
    const [, p1, p2] = line.trim().split(' ');
    if (p1 && p2 === tip) found = p1;
  }
  return found;
}

const MERGE_SEARCH = (o: OrderDiffTarget, tip: string): string[] =>
  ['rev-list', '--merges', '--parents', '--ancestry-path', `${tip}..${o.baseBranch}`, '--'];

/**
 * One-stop synchronous diff for an order, for `Engine.diff`: the live
 * workspace diff if the worktree exists; otherwise everything between the
 * order's fork point and its tip (all of its commits, not only the last one).
 */
export function orderDiffSync(o: OrderDiffTarget, maxBytes?: number): string {
  if (o.workspace && existsSync(join(o.workspace, '.git'))) {
    return diffAgainstBaseSync(o.workspace, o.baseBranch, maxBytes, o.baseSha);
  }
  const tip = o.commit && SHA.test(o.commit) ? o.commit : null;
  let mergeParent: string | null = null;
  if (tip && !o.baseSha) {
    const r = gitSync(o.repo, MERGE_SEARCH(o, tip), { allowFail: true });
    if (r.code === 0) mergeParent = mergeParentFrom(r.stdout, tip);
  }
  for (const args of goneWorktreeDiffArgs(o, mergeParent)) {
    const d = gitSync(o.repo, args, { allowFail: true });
    if (d.code === 0 && d.stdout) return capText(d.stdout, maxBytes);
  }
  return '';
}

/** Asynchronous twin of `orderDiffSync` (the HTTP API must not block the event loop on git). */
export async function orderDiff(o: OrderDiffTarget, maxBytes?: number): Promise<string> {
  if (o.workspace && existsSync(join(o.workspace, '.git'))) {
    return diffAgainstBase(o.workspace, o.baseBranch, maxBytes, o.baseSha);
  }
  const tip = o.commit && SHA.test(o.commit) ? o.commit : null;
  let mergeParent: string | null = null;
  if (tip && !o.baseSha) {
    const r = await git(o.repo, MERGE_SEARCH(o, tip), { allowFail: true });
    if (r.code === 0) mergeParent = mergeParentFrom(r.stdout, tip);
  }
  for (const args of goneWorktreeDiffArgs(o, mergeParent)) {
    const d = await git(o.repo, args, { allowFail: true });
    if (d.code === 0 && d.stdout) return capText(d.stdout, maxBytes);
  }
  return '';
}

/** True if `workspace` differs in any way from where it forked from `baseBranch` (commits, staged, unstaged or untracked files). */
export async function hasChanges(workspace: string, baseBranch: string): Promise<boolean> {
  if (await isDirty(workspace)) return (await diffAgainstBase(workspace, baseBranch)) !== '';
  const mb = await git(workspace, ['merge-base', baseBranch, 'HEAD'], { allowFail: true });
  const base = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : baseBranch;
  const r = await git(workspace, ['diff', '--quiet', base, 'HEAD', '--'], { allowFail: true });
  return r.code !== 0;
}

function identityArgs(author: { name: string; email: string }): string[] {
  return ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, '-c', 'commit.gpgsign=false'];
}

/**
 * `git add -A && git commit -m <message>` in `workspace` as Foundry.
 * Returns the new commit sha, or null when there was nothing to commit.
 * The repository's commit hooks run; a failing hook throws GitError.
 */
export async function commitAll(
  workspace: string, message: string, author: { name: string; email: string } = FOUNDRY_AUTHOR,
): Promise<string | null> {
  await git(workspace, ['add', '-A']);
  const staged = await git(workspace, ['diff', '--cached', '--quiet'], { allowFail: true });
  if (staged.code === 0) return null;
  await git(workspace, [
    ...identityArgs(author), 'commit', '--quiet', '--no-gpg-sign',
    `--author=${author.name} <${author.email}>`, '-m', message,
  ]);
  return headSha(workspace);
}

/** True if `branch` has at least one commit that `baseBranch` does not. */
export async function branchHasCommitsBeyond(repo: string, branch: string, baseBranch: string): Promise<boolean> {
  const r = await git(repo, ['rev-list', '--count', `${baseBranch}..${branch}`, '--'], { allowFail: true });
  return r.code === 0 && Number.parseInt(r.stdout.trim(), 10) > 0;
}

export type MergeResult =
  | { ok: true; sha: string; fastForward: boolean }
  | { ok: false; reason: string };

/**
 * Merges `branch` into `baseBranch` in the main checkout — only if that
 * checkout is on `baseBranch` and has no uncommitted changes to tracked files
 * (untracked files are tolerated; git itself refuses if the merge would
 * overwrite one). Fast-forwards when possible, otherwise creates a merge
 * commit as Foundry. On conflict the merge is aborted and the checkout left
 * as it was. Merges into one checkout run one at a time (callers queue); a
 * call whose `signal` is aborted before its turn does nothing, but a merge
 * that has started always runs to completion. Never throws for these refusals: returns `{ ok: false, reason }`
 * with a one-line reason suitable as a run summary.
 */
export function mergeIntoBase(
  repo: string, branch: string, baseBranch: string, message?: string, signal?: AbortSignal,
): Promise<MergeResult> {
  // One merge at a time per main checkout: two concurrent `git merge` runs
  // share its index, work tree and HEAD, and fail each other at random.
  const key = resolve(repo);
  const previous = mergeQueues.get(key) ?? Promise.resolve();
  const run = previous.then((): MergeResult | Promise<MergeResult> => {
    // Cancelled while waiting for its turn: nothing has been touched yet.
    if (signal?.aborted) return { ok: false, reason: `cancelled before ${branch} was merged (the commit is on ${branch})` };
    return mergeIntoBaseNow(repo, branch, baseBranch, message);
  });
  const tail = run.then(() => undefined, () => undefined);
  mergeQueues.set(key, tail);
  void tail.then(() => { if (mergeQueues.get(key) === tail) mergeQueues.delete(key); });
  return run;
}

const mergeQueues = new Map<string, Promise<void>>();

async function mergeIntoBaseNow(
  repo: string, branch: string, baseBranch: string, message?: string,
): Promise<MergeResult> {
  const on = await currentBranch(repo);
  if (on !== baseBranch) {
    return { ok: false, reason: `main checkout is on ${on ? `"${on}"` : 'a detached HEAD'}, not "${baseBranch}"; not merging (the commit is on ${branch})` };
  }
  if (await isDirty(repo, false)) {
    return { ok: false, reason: `main checkout has uncommitted changes; not merging (the commit is on ${branch})` };
  }
  if (!(await branchExists(repo, branch))) {
    return { ok: false, reason: `branch ${branch} does not exist` };
  }
  const before = await headSha(repo);
  const tip = await headSha(repo, branch);
  const r = await git(repo, [
    ...identityArgs(FOUNDRY_AUTHOR), 'merge', '--no-edit', '--no-gpg-sign',
    '-m', message ?? `Merge ${branch} into ${baseBranch}`, '--', branch,
  ], { allowFail: true });
  if (r.code !== 0) {
    // Abort only a merge this call started: MERGE_HEAD is our branch tip.
    // Anything else in progress in the main checkout is not ours to undo.
    const mh = await git(repo, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { allowFail: true });
    if (mh.code === 0 && mh.stdout.trim() === tip) await git(repo, ['merge', '--abort'], { allowFail: true });
    const why = (r.stdout + r.stderr).split('\n').map((l) => l.trim()).filter(Boolean)
      .find((l) => /conflict|overwritten|error|fatal/i.test(l)) ?? 'merge failed';
    return { ok: false, reason: `could not merge ${branch} into ${baseBranch}: ${why} (the commit is on ${branch})` };
  }
  const sha = await headSha(repo);
  return { ok: true, sha, fastForward: sha === tip && sha !== before };
}
