// Shared test fixtures that behave the same on Windows and POSIX: temp
// directories in canonical spelling, cleanup that tolerates Windows file
// locks, shell command lines built from Node itself (no sh, grep or sleep),
// and stand-in programs installed as a launcher the platform can start by name.

import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath, isWindows, removePath } from '../src/platform.ts';

export { isWindows };

/** A fresh temp directory, spelled the way git and child processes report it (no symlinks, no 8.3 names). */
export function tmpRoot(prefix: string): string {
  return canonicalPath(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Removes a temp directory at the end of a test. On Windows a file that some
 * process still has open cannot be deleted; a leftover temp directory is not
 * a product failure there, so it is reported and left behind.
 */
export function cleanup(path: string): void {
  try {
    removePath(path);
  } catch (err) {
    if (!isWindows) throw err;
    process.stderr.write(`note: could not remove ${path}: ${(err as Error).message}\n`);
  }
}

const emptyGitConfigDir = mkdtempSync(join(tmpdir(), 'foundry-gitconfig-'));
const emptyGitConfig = join(emptyGitConfigDir, 'empty');
writeFileSync(emptyGitConfig, '');
process.on('exit', () => { try { removePath(emptyGitConfigDir); } catch { /* best effort */ } });

/** Environment for the tests' own git calls: no user or system configuration ("/dev/null" is not a path on Windows). */
export function isolatedGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_SYSTEM: emptyGitConfig, ...extra };
}

const NODE = `"${process.execPath}"`;

/**
 * A shell command line that runs `code` with this Node, valid for both
 * `sh -c` and `cmd.exe /c`. The code sits inside double quotes, so it must
 * not contain characters either shell treats specially there.
 */
export function nodeCmd(code: string, ...args: string[]): string {
  if (/["$`\\%\r\n]/.test(code)) throw new Error(`nodeCmd: code is not shell-neutral: ${code}`);
  for (const arg of args) {
    if (/["$`%\r\n]/.test(arg)) throw new Error(`nodeCmd: argument is not shell-neutral: ${arg}`);
  }
  return [NODE, '-e', `"${code}"`, ...args.map((a) => `"${a}"`)].join(' ');
}

/** A shell command line that runs a script file with this Node. */
export function nodeScriptCmd(script: string, ...args: string[]): string {
  return [NODE, `"${script}"`, ...args.map((a) => `"${a}"`)].join(' ');
}

/** Gate/command lines used all over the tests, in place of `test -f`, `grep -q` and `sleep`. */
export const fileExistsCmd = (file: string): string => nodeCmd(`require('fs').accessSync('${file}')`);
export const fileContainsCmd = (file: string, text: string): string =>
  nodeCmd(`process.exitCode=require('fs').readFileSync('${file}','utf8').includes('${text}')?0:1`);
export const sleepCmd = (seconds: number): string => nodeCmd(`setTimeout(()=>{},${Math.round(seconds * 1000)})`);

/**
 * Installs a CommonJS program in `dir` so it can be started by `name` from
 * PATH: an executable sh launcher on POSIX, a `<name>.cmd` batch shim on
 * Windows (the shape npm gives globally installed CLIs). Returns the launcher path.
 */
export function installProgram(dir: string, name: string, source: string): string {
  const script = join(dir, `${name}.cjs`);
  writeFileSync(script, source);
  if (isWindows) {
    const shim = join(dir, `${name}.cmd`);
    writeFileSync(shim, `@echo off\r\n${NODE} "%~dp0${name}.cjs" %*\r\n`);
    return shim;
  }
  const launcher = join(dir, name);
  writeFileSync(launcher, `#!/bin/sh\nexec ${NODE} "${script}" "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

/** Text as a POSIX tool would have printed it: cmd.exe builtins end lines with CRLF. */
export function lf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}
