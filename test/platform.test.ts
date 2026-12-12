import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  commandSpawn, envGet, gitPlatformEnv, isWindows, killProcessTree, pidAlive, removePath, resolveCommand, samePath,
  shellQuote, shellSpawn, spawnDetached,
} from '../src/platform.ts';
import { runProcess, runShell } from '../src/runners.ts';
import { cleanup, installProgram, tmpRoot } from './helpers.ts';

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

test('removePath removes a tree that holds read-only files (git objects are read-only)', (t) => {
  const root = tmpRoot('foundry-remove-');
  try {
    // For the record in the test output: what this Node's own rmSync does with a read-only file.
    const probe = join(root, 'probe');
    mkdirSync(probe);
    writeFileSync(join(probe, 'file'), 'x');
    chmodSync(join(probe, 'file'), 0o444);
    try {
      rmSync(probe, { recursive: true, force: true });
      t.diagnostic(`plain rmSync removed a read-only file (node ${process.version}, ${process.platform})`);
    } catch (err) {
      t.diagnostic(`plain rmSync failed on a read-only file (node ${process.version}, ${process.platform}): ${(err as Error).message}`);
    }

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
