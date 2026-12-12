import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { git, gitSync } from '../src/git.ts';
import {
  NO_CWD_SEARCH, childEnv, commandSpawn, envGet, gitPlatformEnv, gitProgram, isUncPath, isWindows, killProcessTree,
  pidAlive, removePath, resolveCommand, samePath, shellCwdProblem, shellQuote, shellSpawn, spawnDetached,
} from '../src/platform.ts';
import { createRunner, runProcess, runShell } from '../src/runners.ts';
import { cleanup, installProgram, isolatedGitEnv, tmpRoot } from './helpers.ts';

// The Windows decisions are pure functions of (input, platform), so they are
// checked on every machine; the tests at the end exercise the real platform.

test('shellSpawn: sh -c on POSIX, cmd.exe /d /s /c with the command line verbatim on Windows', () => {
  assert.deepEqual(shellSpawn('npm test', 'linux'), { file: 'sh', args: ['-c', 'npm test'] });
  assert.deepEqual(shellSpawn('npm test', 'darwin'), { file: 'sh', args: ['-c', 'npm test'] });
  assert.deepEqual(
    shellSpawn('"C:\\Program Files\\nodejs\\node.exe" --test "a b"', 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }),
    {
      file: 'C:\\Windows\\System32\\cmd.exe',
      // /s: cmd strips only the outer quotes, the inner ones reach the program untouched
      args: ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\node.exe" --test "a b""'],
      windowsVerbatimArguments: true,
    },
  );
  assert.equal(shellSpawn('x', 'win32', {}).file, 'cmd.exe');
  assert.equal(shellSpawn('x', 'win32', { COMSPEC: 'D:\\cmd.exe' }).file, 'D:\\cmd.exe', 'variable names are case-insensitive');
});

test('envGet: case-insensitive names on Windows only', () => {
  assert.equal(envGet({ Path: 'a' }, 'PATH', 'win32'), 'a');
  assert.equal(envGet({ Path: 'a', PATH: 'b' }, 'PATH', 'win32'), 'b', 'an exact match wins');
  assert.equal(envGet({ Path: 'a' }, 'PATH', 'linux'), undefined);
});

test('shellQuote', () => {
  assert.equal(shellQuote('/usr/local/bin/node', 'linux'), `'/usr/local/bin/node'`);
  assert.equal(shellQuote(`/odd dir/it's`, 'linux'), `'/odd dir/it'\\''s'`);
  assert.equal(shellQuote('C:\\Program Files\\nodejs\\node.exe', 'win32'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(shellQuote('C:\\dir\\', 'win32'), '"C:\\dir\\\\"', 'a trailing backslash must not escape the closing quote');
  assert.throws(() => shellQuote('a"b', 'win32'), /cannot be passed safely/);
});

test('commandSpawn: programs start directly; Windows batch files go through cmd.exe with every argument quoted', () => {
  const args = ['-p', '--allowedTools', 'Read,Glob,Grep', '--model', 'claude sonnet'];
  assert.deepEqual(commandSpawn('/usr/bin/claude', args, 'linux'), { file: '/usr/bin/claude', args });
  assert.deepEqual(commandSpawn('/usr/bin/claude.cmd', args, 'linux'), { file: '/usr/bin/claude.cmd', args }, 'only Windows has batch files');
  assert.deepEqual(commandSpawn('C:\\bin\\claude.exe', args, 'win32'), { file: 'C:\\bin\\claude.exe', args }, 'an .exe needs no shell');

  const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  assert.deepEqual(commandSpawn('C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd', args, 'win32', env), {
    file: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/v:off', '/c',
      '""C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd" "-p" "--allowedTools" "Read,Glob,Grep" "--model" "claude sonnet""'],
    windowsVerbatimArguments: true,
  });
  assert.equal(commandSpawn('C:\\x y\\run.BAT', [], 'win32', env).args[4], '""C:\\x y\\run.BAT""');

  // Nothing that cmd.exe would expand or that could end the quoting gets through.
  for (const bad of ['%PATH%', 'a"b', '"& calc', '!x!', 'line\nbreak', 'cr\rhere', 'nul\0']) {
    assert.throws(() => commandSpawn('C:\\bin\\claude.cmd', ['--model', bad], 'win32', env), /cannot be passed safely/, bad);
  }
  assert.throws(() => commandSpawn('C:\\100%\\claude.cmd', [], 'win32', env), /cannot be passed safely/);
  // The same values are fine for a real executable: Node quotes them, no shell parses them.
  assert.deepEqual(commandSpawn('C:\\bin\\claude.exe', ['%PATH%', 'a"b'], 'win32').args, ['%PATH%', 'a"b']);
});

test('resolveCommand on Windows: PATH x PATHEXT, npm shims, never the current directory', () => {
  const files = new Set([
    'C:\\Users\\me\\AppData\\Roaming\\npm\\claude',        // the sh script npm also writes: not a program on Windows
    'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd',
    'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.ps1',
    'C:\\tools\\claude.exe',
    'C:\\tools\\git.exe',
    'D:\\both\\tool.exe', 'D:\\both\\tool.cmd',
  ].map((f) => f.toLowerCase()));
  const isFile = (p: string): boolean => files.has(p.toLowerCase());
  const env = (path: string): NodeJS.ProcessEnv => ({ Path: path, PATHEXT: '.COM;.EXE;.BAT;.CMD' });
  const find = (name: string, path: string): string | null => resolveCommand(name, { platform: 'win32', env: env(path), isFile });

  assert.equal(find('claude', 'C:\\Users\\me\\AppData\\Roaming\\npm;C:\\tools'), 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd');
  assert.equal(find('claude', 'C:\\tools;C:\\Users\\me\\AppData\\Roaming\\npm'), 'C:\\tools\\claude.exe', 'PATH order decides');
  assert.equal(find('tool', 'D:\\both'), 'D:\\both\\tool.exe', 'PATHEXT order decides within a directory');
  assert.equal(find('claude.cmd', 'C:\\tools;C:\\Users\\me\\AppData\\Roaming\\npm'), 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd');
  assert.equal(find('CLAUDE', 'C:\\tools'), 'C:\\tools\\CLAUDE.exe');
  assert.equal(find('claude', '"C:\\tools";;'), 'C:\\tools\\claude.exe', 'quoted and empty PATH entries');
  assert.equal(find('claude', 'C:\\nowhere'), null);
  assert.equal(find('claude', '.;relative\\dir'), null, 'relative PATH entries (the workspace) are not searched');
  assert.equal(find('claude.ps1', 'C:\\Users\\me\\AppData\\Roaming\\npm'), null, '.ps1 is not in PATHEXT');
  assert.equal(find('C:\\tools\\claude', ''), 'C:\\tools\\claude.exe', 'an explicit path still gets PATHEXT');
  assert.equal(find('C:\\Users\\me\\AppData\\Roaming\\npm\\claude', ''), 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd');
  assert.equal(find('C:\\tools\\claude.exe', ''), 'C:\\tools\\claude.exe');
  assert.equal(resolveCommand('git', { platform: 'win32', env: { PATH: 'C:\\tools' }, isFile }), 'C:\\tools\\git.exe', 'default PATHEXT');
});

test('resolveCommand on POSIX: PATH lookup, explicit paths as given', () => {
  const isFile = (p: string): boolean => p === '/opt/bin/claude' || p === '/usr/bin/git';
  const env = { PATH: '/usr/bin::/opt/bin' };
  assert.equal(resolveCommand('claude', { platform: 'linux', env, isFile }), '/opt/bin/claude');
  assert.equal(resolveCommand('claude.cmd', { platform: 'linux', env, isFile }), null);
  assert.equal(resolveCommand('/opt/bin/claude', { platform: 'linux', env: {}, isFile }), '/opt/bin/claude');
  assert.equal(resolveCommand('nope', { platform: 'linux', env, isFile }), null);
  assert.equal(resolveCommand('', { platform: 'linux', env, isFile }), null);
  // A relative PATH entry would be looked up in whatever directory the child starts in.
  const anywhere = (): boolean => true;
  assert.equal(resolveCommand('git', { platform: 'linux', env: { PATH: '.:bin:/usr/bin' }, isFile: anywhere }), '/usr/bin/git');
});

test('childEnv turns off the current-directory program lookup on Windows, once', () => {
  const env = { PATH: 'C:\\x' };
  assert.equal(childEnv(env, 'linux'), env, 'nothing to add elsewhere');
  assert.deepEqual(childEnv(env, 'win32'), { PATH: 'C:\\x', NoDefaultCurrentDirectoryInExePath: '1' });
  const set = { nodefaultcurrentdirectoryinexepath: 'yes' };
  assert.equal(childEnv(set, 'win32'), set, 'already set, under any spelling');
  assert.equal(NO_CWD_SEARCH, 'NoDefaultCurrentDirectoryInExePath');
  if (isWindows) assert.notEqual(envGet(process.env, NO_CWD_SEARCH), undefined, 'set for this process too (libuv reads it when spawning)');
});

test('UNC paths are recognised; cmd.exe cannot run a command there', () => {
  for (const unc of ['\\\\nas\\projects\\app', '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', '//nas/projects/app', '\\\\?\\UNC\\nas\\projects', '\\\\localhost\\C$\\x']) {
    assert.equal(isUncPath(unc, 'win32'), true, unc);
    assert.match(shellCwdProblem(unc, 'win32') ?? '', /network path/, unc);
  }
  for (const local of ['C:\\work\\app', 'c:/work/app', '\\\\?\\C:\\work\\app', 'Z:\\', 'relative\\dir', '\\rooted']) {
    assert.equal(isUncPath(local, 'win32'), false, local);
    assert.equal(shellCwdProblem(local, 'win32'), null, local);
  }
  assert.equal(isUncPath('//nas/projects/app', 'linux'), false, 'only a Windows notion');
  assert.equal(shellCwdProblem('//nas/projects/app', 'linux'), null);
});

test('git is started by its absolute path, found on PATH', () => {
  const file = gitProgram();
  assert.ok(file !== null && isAbsolute(file), `gitProgram() = ${String(file)}`);
  assert.match(execFileSync(file, ['--version'], { encoding: 'utf8' }), /^git version/);
  assert.equal(gitProgram({ PATH: join(tmpRootOnce(), 'nothing-here') }), null, 'not found: no fallback to a bare name');
  assert.equal(gitProgram(), file, 'looked up again when PATH changes back');
});

let scratch: string | null = null;
function tmpRootOnce(): string {
  scratch ??= tmpRoot('foundry-platform-scratch-');
  return scratch;
}
process.on('exit', () => { if (scratch) { try { removePath(scratch); } catch { /* best effort */ } } });

test('every child process is started through the modules that hide its window and resolve its program', () => {
  // A console program started without windowsHide from the packaged (GUI) app flashes a console window.
  const dirs = [join(import.meta.dirname, '..', 'src'), join(import.meta.dirname, '..', 'desktop', 'src')];
  const allowed = new Set(['git.ts', 'runners.ts', 'platform.ts', 'prereqs.ts']);
  for (const dir of dirs) {
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(dir, name), 'utf8');
      if (!/from 'node:child_process'/.test(text)) continue;
      assert.ok(allowed.has(name), `${name} starts child processes itself`);
      const starts = text.match(/\b(?:spawn|spawnSync|execFile|execFileSync)\(/g) ?? [];
      const hidden = text.match(/windowsHide: true/g) ?? [];
      assert.ok(starts.length > 0 && hidden.length >= starts.length, `${name}: ${starts.length} process starts, ${hidden.length} with windowsHide: true`);
    }
  }
});

test('gitPlatformEnv: core.longpaths for git on Windows, appended to existing GIT_CONFIG_* entries', () => {
  const env = { PATH: '/x' };
  assert.equal(gitPlatformEnv(env, 'linux'), env, 'nothing to add elsewhere');
  assert.deepEqual(gitPlatformEnv({ A: '1' }, 'win32'), {
    A: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'true',
  });
  const existing = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'x' };
  const added = gitPlatformEnv(existing, 'win32');
  assert.deepEqual(added, {
    ...existing, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'core.longpaths', GIT_CONFIG_VALUE_1: 'true',
  });
  assert.equal(gitPlatformEnv(added, 'win32'), added, 'not added twice (a gate inherits it from the engine)');
});

// ------------------------------------------------------------ this platform

test('the real shell on this platform: found programs run, quoting survives, exit codes come back', async () => {
  const root = tmpRoot('foundry-platform-');
  try {
    const bin = join(root, 'bin dir');
    mkdirSync(bin);
    const launcher = installProgram(bin, 'probe', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));process.exitCode=Number(process.argv[2])||0;');
    const env = { ...process.env, PATH: bin, Path: bin };
    assert.ok(samePath(resolveCommand('probe', { env }) as string, launcher), 'found by bare name via PATH (and PATHEXT on Windows)');
    assert.equal(resolveCommand('probe-missing', { env }), null);

    // Started by name through the shell, the way a gate command would start npm.cmd.
    const viaShell = await runShell('probe 3 "two words"', { cwd: root, env: { ...process.env, PATH: `${bin}${isWindows ? ';' : ':'}${process.env.PATH ?? ''}` } });
    assert.equal(viaShell.code, 3, viaShell.combined);
    assert.deepEqual(JSON.parse(viaShell.stdout), ['3', 'two words']);

    // Started directly (no shell on POSIX; cmd.exe with our quoting for the .cmd shim on Windows).
    const spec = commandSpawn(launcher, ['0', 'x y', 'tail\\']);
    const direct = await runProcess(spec.file, spec.args, { cwd: root, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    assert.equal(direct.code, 0, direct.combined);
    assert.deepEqual(JSON.parse(direct.stdout), ['0', 'x y', 'tail\\']);
  } finally {
    cleanup(root);
  }
});

test('Windows: a git.exe planted in the directory a git command runs in is never started', { skip: !isWindows && 'Windows only: POSIX never looks in the current directory for a program' }, async () => {
  const root = tmpRoot('foundry-platform-plant-');
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync(gitProgram() as string, ['init', '--quiet', repo], { env: isolatedGitEnv(), windowsHide: true });
    // The planted "git" is a copy of node.exe: started as git it would print Node's version (or fail on the arguments).
    copyFileSync(process.execPath, join(repo, 'git.exe'));

    // The hazard is real: a process without the protection, starting a bare "git" in that directory, runs the planted file.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === NO_CWD_SEARCH.toLowerCase()) delete env[key];
    const naive = execFileSync(process.execPath, ['-e',
      "process.stdout.write(require('child_process').execFileSync('git',['--version'],{cwd:process.argv[1],encoding:'utf8'}))", repo],
    { env, encoding: 'utf8', windowsHide: true });
    assert.equal(naive.trim(), process.version, 'control: an unprotected spawn of "git" runs the planted git.exe');

    // Foundry's git calls do not.
    assert.match((await git(repo, ['--version'])).stdout, /^git version/);
    assert.match(gitSync(repo, ['--version']).stdout, /^git version/);
    assert.equal((await git(repo, ['rev-parse', '--is-inside-work-tree'])).stdout.trim(), 'true');
    // Nor does a bare name spawned from this process (libuv's own lookup skips the directory now).
    assert.match(execFileSync('git', ['--version'], { cwd: repo, encoding: 'utf8', windowsHide: true }), /^git version/);
  } finally {
    cleanup(root);
  }
});

test('Windows: cmd.exe does not run programs planted in the workspace by bare name', { skip: !isWindows && 'Windows only: sh never looks in the current directory for a program' }, async () => {
  const root = tmpRoot('foundry-platform-plant-');
  try {
    const work = join(root, 'workspace');
    mkdirSync(work);
    writeFileSync(join(work, 'foundry-planted.cmd'), '@echo PLANTED-RAN\r\n');
    // What a gate command, the command runner, or a batch shim calling `node` by name would do.
    const bare = await runShell('foundry-planted', { cwd: work });
    assert.notEqual(bare.code, 0, bare.combined);
    assert.doesNotMatch(bare.combined, /PLANTED-RAN/);
    // Naming the file in the workspace on purpose still works.
    const explicit = await runShell('.\\foundry-planted', { cwd: work });
    assert.equal(explicit.code, 0, explicit.combined);
    assert.match(explicit.stdout, /PLANTED-RAN/);

    // A batch shim on PATH that starts its interpreter by bare name (npm's claude.cmd does that
    // with node) must get the one on PATH, not a node.cmd an agent left in the workspace.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'foundry-helper.cmd'), '@echo REAL-HELPER\r\n');
    const shim = join(bin, 'foundry-shim.cmd');
    writeFileSync(shim, '@echo off\r\nfoundry-helper %*\r\n');
    writeFileSync(join(work, 'foundry-helper.cmd'), '@echo PLANTED-RAN\r\n');
    const spec = commandSpawn(shim, []);
    const viaShim = await runProcess(spec.file, spec.args, {
      cwd: work, windowsVerbatimArguments: spec.windowsVerbatimArguments,
      env: { ...process.env, PATH: `${bin};${process.env.PATH ?? ''}`, Path: `${bin};${process.env.PATH ?? ''}` },
    });
    assert.match(viaShim.stdout, /REAL-HELPER/, viaShim.combined);
    assert.doesNotMatch(viaShim.combined, /PLANTED-RAN/);
  } finally {
    cleanup(root);
  }
});

test('Windows: a command line is refused in a UNC directory instead of running in the Windows directory', { skip: !isWindows && 'Windows only: UNC paths and cmd.exe' }, async () => {
  const unc = '\\\\localhost\\C$\\Windows\\Temp';
  await assert.rejects(runShell('cd', { cwd: unc }), /network path/);
  const root = tmpRoot('foundry-platform-unc-');
  const saved = process.env.FOUNDRY_CLAUDE_BIN;
  try {
    // Claude Code installed with npm is a batch shim: it would start in C:\Windows as well.
    process.env.FOUNDRY_CLAUDE_BIN = installProgram(root, 'claude', 'process.stdout.write(process.cwd())');
    const runner = createRunner({ type: 'claude-code' }, root);
    await assert.rejects(runner.run({
      prompt: 'x', cwd: unc, writes: false, signal: new AbortController().signal, timeoutSec: 30, onLog: () => {},
      meta: { orderId: 'wo-0001', station: 'spec', attempt: 1, kind: 'agent' },
    }), /network path/);
  } finally {
    if (saved === undefined) delete process.env.FOUNDRY_CLAUDE_BIN;
    else process.env.FOUNDRY_CLAUDE_BIN = saved;
    cleanup(root);
  }
});

test('killProcessTree stops a child and its grandchild; pidAlive tells', async () => {
  const root = tmpRoot('foundry-platform-kill-');
  try {
    const pidFile = join(root, 'pids');
    writeFileSync(join(root, 'tree.cjs'), `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(process.argv[2], process.pid + ' ' + child.pid);
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, [join(root, 'tree.cjs'), pidFile], { stdio: 'ignore', detached: spawnDetached, windowsHide: true });
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    const { readFileSync, existsSync } = await import('node:fs');
    const deadline = Date.now() + 10_000;
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8').includes(' '))) {
      if (Date.now() > deadline) throw new Error('the process tree did not start');
      await new Promise((r) => setTimeout(r, 20));
    }
    const pids = readFileSync(pidFile, 'utf8').split(' ').map(Number);
    assert.deepEqual(pids.map(pidAlive), [true, true]);
    assert.equal(pidAlive(process.pid), true);

    killProcessTree(child, 'SIGKILL');
    await exited;
    const gone = Date.now() + 10_000;
    while (pidAlive(pids[1]) && Date.now() < gone) await new Promise((r) => setTimeout(r, 25));
    // Linux keeps a killed orphan as a zombie until init reaps it, and a zombie still answers signal 0.
    const zombie = (pid: number): boolean => {
      try { return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
    };
    assert.ok(!pidAlive(pids[1]) || zombie(pids[1]), 'the grandchild is gone');
    killProcessTree(child, 'SIGKILL');   // on a finished child: a no-op, never an error
  } finally {
    cleanup(root);
  }
});

test('removePath removes a tree that holds read-only files (git objects are read-only)', () => {
  const root = tmpRoot('foundry-remove-');
  try {
    const tree = join(root, 'tree');
    mkdirSync(join(tree, 'objects', 'ab'), { recursive: true });
    for (const file of [join(tree, 'objects', 'ab', 'cdef'), join(tree, 'top')]) {
      writeFileSync(file, 'x');
      chmodSync(file, 0o444);
    }
    removePath(tree);
    assert.equal(existsSync(tree), false);
    removePath(tree);   // gone already: not an error
  } finally {
    cleanup(root);
  }
});
