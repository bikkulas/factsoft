// CI step wrapper: runs a command, copies its output to a log file as well as
// the job log, and exits with the command's exit code.
//   node scripts/ci-run.mjs <logfile> <command...>
// The command line goes through the platform's shell (npm is npm.cmd on
// Windows). On Windows the PATH is first reduced to what a machine without
// Git Bash has: the runner image puts Git's bundled Unix tools (sh, grep,
// sleep, …) on PATH, which would hide any place where Foundry or its tests
// still depend on them. git.exe itself (Git\cmd) stays.

import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const [logFile, ...command] = process.argv.slice(2);
if (!logFile || command.length === 0) {
  process.stderr.write('usage: node scripts/ci-run.mjs <logfile> <command...>\n');
  process.exit(2);
}

/** PATH without the directories that only exist because Git for Windows (or MSYS/Cygwin) is installed. */
function nativeWindowsPath(path) {
  const unixTools = /[\\/](git[\\/](usr[\\/]bin|bin|mingw64[\\/]bin)|msys64[\\/].*|cygwin(64)?[\\/]bin)[\\/]?$/i;
  const kept = [];
  const removed = [];
  for (const dir of path.split(';')) (unixTools.test(dir.trim()) ? removed : kept).push(dir);
  return { path: kept.join(';'), removed };
}

const [major, minor] = process.versions.node.split('.').map(Number);
process.stdout.write(`ci-run: node ${process.version} on ${process.platform}/${process.arch}\n`);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stdout.write(`::error title=Node too old::Foundry needs Node >= 22.18 (runs TypeScript directly), got ${process.version}\n`);
  process.exit(1);
}

const env = { ...process.env };
if (process.platform === 'win32') {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const { path, removed } = nativeWindowsPath(env[key] ?? '');
  const has = (program, dirs) => dirs.split(delimiter).find((dir) => dir && existsSync(join(dir, program)));
  if (has('git.exe', path)) {
    env[key] = path;
    process.stdout.write(`ci-run: removed from PATH: ${removed.join('; ') || '(nothing)'}\n`);
  } else {
    // git itself was only reachable through one of those directories: keep the PATH and say so.
    process.stdout.write('::warning title=PATH not reduced::git.exe is only on PATH inside Git\'s Unix tool directories; the Windows run does not prove independence from a Unix shell\n');
  }
  const sh = has('sh.exe', env[key] ?? '');
  if (sh) process.stdout.write(`::warning title=sh.exe is still on PATH::${sh} - the Windows run does not prove independence from a Unix shell\n`);
}

const log = createWriteStream(logFile);
const child = spawn(command.join(' '), { shell: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  stream.on('data', (chunk) => { sink.write(chunk); log.write(chunk); });
}
child.on('error', (err) => {
  log.end(`ci-run: cannot start "${command.join(' ')}": ${err.message}\n`);
  process.stderr.write(`ci-run: cannot start "${command.join(' ')}": ${err.message}\n`);
  process.exitCode = 1;
});
child.on('close', (code, signal) => {
  if (signal) log.write(`ci-run: the command was killed by ${signal}\n`);
  log.end(() => { process.exitCode = code ?? 1; });
});
