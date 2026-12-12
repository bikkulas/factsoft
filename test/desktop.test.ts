// The parts of the desktop app (desktop/src) that do not need Electron: IPC
// argument checks, remembered state, prerequisite lookup, and opening /
// initialising / running factories on the core.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { configPath } from '../src/config.ts';
import { initRepo, inspectRepo, openFactory, startDemo } from '../desktop/src/factories.ts';
import type { RunningFactory } from '../desktop/src/factories.ts';
import { pathWithWellKnown, wellKnownDirs } from '../desktop/src/prereqs.ts';
import {
  DEFAULT_WINDOW, MAX_RECENTS, loadRecents, loadWindowState, saveRecents, saveWindowState, withRecent, withoutRecent,
} from '../desktop/src/state.ts';
import {
  IpcArgumentError, externalLinkArg, isWebLink, navigationAllowed, noArgs, openOptionsArg, repoPathArg, sameFileUrl,
} from '../desktop/src/validate.ts';
import { cleanup, isolatedGitEnv, tmpRoot } from './helpers.ts';

const webDir = join(import.meta.dirname, '..', 'web');

function gitRepo(root: string, files: Record<string, string>): string {
  const repo = join(root, 'project');
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repo, env: isolatedGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  if (Object.keys(files).length) {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'first');
  }
  return repo;
}

// ------------------------------------------------------------- validation

test('IPC arguments: a repository path must be an absolute string', () => {
  const abs = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
  assert.equal(repoPathArg(abs), abs);
  for (const bad of [undefined, null, 42, {}, [abs], '', 'relative/dir', './x', `${abs}\0`, 'x'.repeat(5000)]) {
    assert.throws(() => repoPathArg(bad), IpcArgumentError, `accepted ${JSON.stringify(bad)}`);
  }
  // Windows rules, on any machine.
  assert.throws(() => repoPathArg('work\\repo', win32.isAbsolute), IpcArgumentError);
  assert.doesNotThrow(() => repoPathArg('C:\\work\\repo', win32.isAbsolute));
});

test('IPC arguments: open options, link names, and calls that take nothing', () => {
  assert.deepEqual(openOptionsArg(undefined), { init: false });
  assert.deepEqual(openOptionsArg({}), { init: false });
  assert.deepEqual(openOptionsArg({ init: true }), { init: true });
  for (const bad of ['yes', 1, [], { init: 'true' }, { init: true, force: true }]) {
    assert.throws(() => openOptionsArg(bad), IpcArgumentError, `accepted ${JSON.stringify(bad)}`);
  }
  assert.equal(externalLinkArg('git'), 'git');
  for (const bad of ['https://example.com/', 'toString', '__proto__', 7, null]) {
    assert.throws(() => externalLinkArg(bad), IpcArgumentError, `accepted ${JSON.stringify(bad)}`);
  }
  assert.doesNotThrow(() => noArgs([]));
  assert.throws(() => noArgs(['x']), IpcArgumentError);
});

test('navigation stays on the launcher page or the open factory', () => {
  const launcher = 'file:///C:/Program%20Files/Foundry/resources/app.asar/launcher/index.html';
  const factory = 'http://127.0.0.1:50123';
  // The same file, spelled the way a page may report it.
  assert.equal(sameFileUrl('file:///C:/Users/J%C3%BCrgen/app/index.html?x#y', 'file:///C:/Users/Jürgen/app/index.html', false), true);
  assert.equal(sameFileUrl('file:///c:/users/me/APP/index.html', 'file:///C:/Users/me/app/index.html', true), true);
  assert.equal(sameFileUrl('file:///C:/Users/me/app/other.html', 'file:///C:/Users/me/app/index.html', true), false);
  assert.equal(sameFileUrl('https://example.com/index.html', 'file:///C:/Users/me/app/index.html', true), false);
  assert.equal(navigationAllowed(launcher, launcher, null), true);
  assert.equal(navigationAllowed(`${launcher}#x`, launcher, null), true);
  assert.equal(navigationAllowed('file:///C:/Windows/system.ini', launcher, factory), false);
  assert.equal(navigationAllowed(`${factory}/#/orders/wo-0001`, launcher, factory), true);
  assert.equal(navigationAllowed(`${factory}/`, launcher, null), false, 'no factory is open');
  assert.equal(navigationAllowed('http://127.0.0.1:50124/', launcher, factory), false, 'another port');
  assert.equal(navigationAllowed('http://127.0.0.1.evil.example:50123/', launcher, factory), false);
  assert.equal(navigationAllowed('https://127.0.0.1:50123/', launcher, factory), false);
  assert.equal(navigationAllowed('javascript:alert(1)', launcher, factory), false);
  assert.equal(navigationAllowed('not a url', launcher, factory), false);
  assert.equal(isWebLink('https://github.com/'), true);
  assert.equal(isWebLink('file:///etc/passwd'), false);
  assert.equal(isWebLink('ms-settings:'), false);
});

// ------------------------------------------------------------------ state

test('recent factories: newest first, one entry per path, capped, damaged file ignored', () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const file = join(root, 'deep', 'recent.json');
    assert.deepEqual(loadRecents(file), []);
    const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
    let list = withRecent([], { path: '/a', name: 'a', openedAt: 1 }, same);
    list = withRecent(list, { path: '/b', name: 'b', openedAt: 2 }, same);
    list = withRecent(list, { path: '/A', name: 'a again', openedAt: 3 }, same);
    assert.deepEqual(list.map((r) => r.name), ['a again', 'b']);
    for (let i = 0; i < 20; i++) list = withRecent(list, { path: `/n${i}`, name: `n${i}`, openedAt: 10 + i }, same);
    assert.equal(list.length, MAX_RECENTS);
    saveRecents(file, list);
    assert.deepEqual(loadRecents(file), list);
    assert.equal(withoutRecent(list, '/N19', same).length, MAX_RECENTS - 1);
    writeFileSync(file, '[{"path": 5}, {"path": "/ok", "name": "ok", "openedAt": 1}, "x"]');
    assert.deepEqual(loadRecents(file).map((r) => r.path), ['/ok']);
    writeFileSync(file, '{ not json');
    assert.deepEqual(loadRecents(file), []);
  } finally {
    cleanup(root);
  }
});

test('window state: restored when it is still on a screen, otherwise only the size', () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const file = join(root, 'window.json');
    const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }];
    assert.deepEqual(loadWindowState(file, screens), DEFAULT_WINDOW);
    saveWindowState(file, { x: 100, y: 80, width: 1000, height: 700, maximized: true });
    assert.deepEqual(loadWindowState(file, screens), { x: 100, y: 80, width: 1000, height: 700, maximized: true });
    // Saved on a second monitor that is gone now.
    saveWindowState(file, { x: 2500, y: 80, width: 1000, height: 700, maximized: false });
    assert.deepEqual(loadWindowState(file, screens), { width: 1000, height: 700, maximized: false });
    // Title bar above the top of the screen.
    saveWindowState(file, { x: 100, y: -400, width: 1000, height: 700, maximized: false });
    assert.equal(loadWindowState(file, screens).y, undefined);
    writeFileSync(file, JSON.stringify({ x: 'left', width: 3, height: 1e9 }));
    assert.deepEqual(loadWindowState(file, screens), { width: 640, height: 10000, maximized: false });
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------- prerequisites

test('prerequisites: a program missing from PATH is found in its Windows install directory', () => {
  const env = {
    Path: 'C:\\Windows\\System32',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\me',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
  };
  const installed = new Set(['c:\\program files\\git\\cmd\\git.exe', 'c:\\users\\me\\.local\\bin\\claude.exe']);
  const isFile = (path: string): boolean => installed.has(path.toLowerCase());
  assert.ok(wellKnownDirs(env, 'win32').includes('C:\\Program Files\\Git\\cmd'));
  assert.equal(pathWithWellKnown('git', env, 'win32', isFile), 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd');
  assert.equal(pathWithWellKnown('claude', env, 'win32', isFile), 'C:\\Windows\\System32;C:\\Users\\me\\.local\\bin');
  // Already on PATH, not installed anywhere, or not Windows: PATH is left alone.
  assert.equal(pathWithWellKnown('git', { ...env, Path: 'C:\\Program Files\\Git\\cmd' }, 'win32', isFile), null);
  assert.equal(pathWithWellKnown('git', env, 'win32', () => false), null);
  assert.equal(pathWithWellKnown('git', env, 'linux', isFile), null);
  assert.deepEqual(wellKnownDirs(env, 'linux'), []);
});

// -------------------------------------------------------------- factories

test('inspectRepo says in plain words why a folder cannot be opened', async () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const gone = await inspectRepo(join(root, 'missing'));
    assert.equal(gone.status, 'problem');
    assert.match(gone.problem ?? '', /no longer exists/);

    const plain = join(root, 'plain');
    mkdirSync(plain);
    const notRepo = await inspectRepo(plain);
    assert.equal(notRepo.status, 'problem');
    assert.match(notRepo.problem ?? '', /not a git repository/);

    const empty = await inspectRepo(gitRepo(join(root, 'empty'), {}));
    assert.equal(empty.status, 'problem');
    assert.match(empty.problem ?? '', /no commits yet/);
  } finally {
    cleanup(root);
  }
});

test('a repository without a factory: the plan is shown first, nothing is written until initRepo', async () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const repo = gitRepo(root, { 'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }) });
    mkdirSync(join(repo, 'sub'));

    // Chosen from a subfolder: the factory still belongs to the repository's top level.
    const found = await inspectRepo(join(repo, 'sub'));
    assert.equal(found.status, 'needs-init');
    assert.equal(found.name, 'project');
    assert.ok(found.root !== null && found.plan !== null);
    assert.equal(found.plan.configFile, configPath(found.root));
    assert.equal(found.plan.baseBranch, 'main');
    assert.deepEqual(found.plan.verifyCommands, ['npm test']);
    assert.deepEqual(found.plan.stations.map((s) => s.id), ['spec', 'plan', 'build', 'verify', 'review', 'ship']);
    assert.equal(existsSync(join(repo, '.foundry')), false, 'inspecting must not create anything');

    const config = await initRepo(found.root);
    assert.deepEqual(config.line.find((s) => s.id === 'verify')?.commands, ['npm test']);
    assert.ok(existsSync(configPath(found.root)));
    assert.match(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\.foundry\/$/m);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }), '', 'the work tree stays clean');

    const again = await inspectRepo(repo);
    assert.equal(again.status, 'ready');
    assert.equal(again.name, 'project');

    // A second init keeps an existing (possibly edited) config.
    const edited = JSON.parse(readFileSync(configPath(found.root), 'utf8')) as { name: string };
    edited.name = 'renamed';
    writeFileSync(configPath(found.root), JSON.stringify(edited));
    assert.equal((await initRepo(found.root)).name, 'renamed');
  } finally {
    cleanup(root);
  }
});

test('inspectRepo warns about a gate without commands and reports a broken config', async () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const repo = gitRepo(root, { 'README.md': 'x\n' });
    const found = await inspectRepo(repo);
    assert.equal(found.status, 'needs-init');
    assert.deepEqual(found.plan?.verifyCommands, []);
    assert.ok(found.warnings.some((w) => /passes everything/.test(w)));

    mkdirSync(join(repo, '.foundry'));
    writeFileSync(configPath(repo), '{ broken');
    const broken = await inspectRepo(repo);
    assert.equal(broken.status, 'problem');
    assert.match(broken.problem ?? '', /cannot be read/);
  } finally {
    cleanup(root);
  }
});

test('openFactory serves the dashboard on a free loopback port and stops cleanly; a second engine is refused', async () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const repo = gitRepo(root, { 'README.md': 'x\n' });
    await initRepo(repo);
    const factory = await openFactory(repo, webDir);
    try {
      assert.equal(factory.kind, 'repo');
      assert.match(factory.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      const page = await fetch(factory.url);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<title>Foundry<\/title>/);
      const api = await (await fetch(`${factory.origin}/api/factory`)).json() as { config: { name: string } };
      assert.equal(api.config.name, 'project');
      assert.equal(factory.inProgress(), 0);
      await assert.rejects(openFactory(repo, webDir), /already running/);
    } finally {
      await factory.shutdown();
    }
    await factory.shutdown();   // idempotent
    await assert.rejects(fetch(factory.url));
    // Stopped means released: it can be opened again.
    const again = await openFactory(repo, webDir);
    await again.shutdown();
  } finally {
    cleanup(root);
  }
});

test('startDemo ships its three orders and removes the sample repository on shutdown', { timeout: 120_000 }, async () => {
  const before = process.env.FOUNDRY_DEMO_DELAY_MS;
  process.env.FOUNDRY_DEMO_DELAY_MS = '0';
  // The demo's verify gate is itself a `node --test` run. Started from inside this test run it would
  // inherit NODE_TEST_CONTEXT, report to a parent runner that is not listening, and exit 0 on a failing test.
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  let factory: RunningFactory | undefined;
  try {
    const demo = await startDemo(webDir);
    factory = demo;
    assert.equal(demo.kind, 'demo');
    assert.ok(existsSync(join(demo.repo, '.git')));
    assert.equal(demo.orders().length, 3);
    const deadline = Date.now() + 100_000;
    while (demo.orders().some((o) => o.status !== 'shipped')) {
      const stopped = demo.orders().find((o) => o.status === 'failed' || o.status === 'cancelled');
      assert.equal(stopped, undefined, `order stopped: ${stopped?.id ?? ''} ${stopped?.error ?? ''}`);
      assert.ok(Date.now() < deadline, 'the demo orders did not ship in time');
      await new Promise((next) => { setTimeout(next, 100); });
    }
    assert.equal(demo.inProgress(), 0);
    assert.deepEqual(demo.orders().map((o) => o.reworkCount).sort(), [0, 1, 1]);
  } finally {
    await factory?.shutdown();
    if (before === undefined) delete process.env.FOUNDRY_DEMO_DELAY_MS;
    else process.env.FOUNDRY_DEMO_DELAY_MS = before;
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
  }
  assert.ok(factory);
  assert.equal(existsSync(factory.repo), false, 'the demo repository is deleted');
});
