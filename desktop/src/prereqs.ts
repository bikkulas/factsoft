// What a factory needs from the machine: git (always, the demo included) and
// the Claude Code CLI (for real work; the demo plays scripted agents).

import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { envGet, resolveCommand } from '../../src/platform.ts';

type Env = Record<string, string | undefined>;

export interface ToolStatus {
  found: boolean;
  /** Full path of the program that would be started. */
  path: string | null;
  /** First line of `--version`, when the program answered. */
  version: string | null;
}

export interface Prereqs { git: ToolStatus; claude: ToolStatus }

/**
 * Directories where the Windows installers put git and claude. A program
 * installed while Foundry (or the Explorer that started it) was already
 * running is not on this process's PATH yet, and the Claude Code installer
 * does not always add its directory to PATH at all.
 */
export function wellKnownDirs(env: Env, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [];
  const get = (name: string): string | undefined => envGet(env, name, 'win32') || undefined;
  const dirs: string[] = [];
  for (const base of [get('ProgramFiles'), get('ProgramW6432'), get('ProgramFiles(x86)')]) {
    if (base) dirs.push(win32.join(base, 'Git', 'cmd'));
  }
  const local = get('LOCALAPPDATA');
  if (local) dirs.push(win32.join(local, 'Programs', 'Git', 'cmd'));
  const home = get('USERPROFILE');
  if (home) dirs.push(win32.join(home, '.local', 'bin'));
  const roaming = get('APPDATA');
  if (roaming) dirs.push(win32.join(roaming, 'npm'));
  return [...new Set(dirs)];
}

/**
 * PATH with the well-known directory of `program` appended when the program
 * is not on PATH but is installed there; otherwise null (nothing to change).
 * Appended, never prepended: whatever the user's PATH already finds wins.
 */
export function pathWithWellKnown(
  program: string,
  env: Env,
  platform: NodeJS.Platform = process.platform,
  isFile?: (path: string) => boolean,
): string | null {
  if (platform !== 'win32') return null;
  if (resolveCommand(program, { env, platform, isFile }) !== null) return null;
  const current = envGet(env, 'PATH', 'win32') ?? '';
  for (const dir of wellKnownDirs(env, platform)) {
    const trial: Env = { PATH: dir, PATHEXT: envGet(env, 'PATHEXT', 'win32') };
    if (resolveCommand(program, { env: trial, platform, isFile }) !== null) {
      return current ? `${current}${win32.delimiter}${dir}` : dir;
    }
  }
  return null;
}

function firstLine(file: string, args: string[]): Promise<string | null> {
  return new Promise((done) => {
    try {
      execFile(file, args, { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        const line = String(stdout ?? '').split(/\r?\n/)[0].trim();
        done(err || !line ? null : line.slice(0, 120));
      });
    } catch {
      done(null);
    }
  });
}

/** Looks for git and claude the way the engine will start them. Extends this process's PATH with a well-known install directory when that is what makes a program findable. */
export async function checkPrereqs(): Promise<Prereqs> {
  for (const program of ['git', 'claude']) {
    const path = pathWithWellKnown(program, process.env);
    if (path !== null) process.env.PATH = path;   // on Windows this assigns `Path`, whatever its spelling
  }
  const gitPath = resolveCommand('git');
  const claudeName = process.env.FOUNDRY_CLAUDE_BIN || 'claude';
  const claudePath = resolveCommand(claudeName);
  return {
    git: {
      found: gitPath !== null,
      path: gitPath,
      version: gitPath ? await firstLine(gitPath, ['--version']) : null,
    },
    // Not started here: the npm shim is a batch file, and "is it signed in" can only be answered by a real run.
    claude: { found: claudePath !== null, path: claudePath, version: null },
  };
}
