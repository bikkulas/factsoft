// The parts of the desktop app (desktop/src) that do not need Electron: IPC
// argument checks, remembered state, prerequisite lookup, and opening /
// initialising / running factories on the core.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configPath, dbPath } from '../src/config.ts';
import { TOKEN_COOKIE } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { configHash, initRepo, inspectRepo, openFactory, startDemo } from '../desktop/src/factories.ts';
import type { RunningFactory } from '../desktop/src/factories.ts';
import { pathWithWellKnown, wellKnownDirs } from '../desktop/src/prereqs.ts';
import {
  DEFAULT_WINDOW, MAX_RECENTS, isTrusted, loadRecents, loadTrusted, loadWindowState, saveRecents, saveTrusted,
  saveWindowState, withRecent, withTrusted, withoutRecent,
} from '../desktop/src/state.ts';
import {
  CHECK_INTERVAL_MS, DEFAULT_UPDATE_SETTINGS, FIRST_CHECK_DELAY_MS, INSTALL_SETTLE_MS, UPDATE_FEED, createInstallGate,
  describeUpdateError, feedOverride, loadUpdateSettings, saveUpdateSettings,
} from '../desktop/src/update-policy.ts';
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
  assert.deepEqual(openOptionsArg(undefined), { init: false, trust: null });
  assert.deepEqual(openOptionsArg({}), { init: false, trust: null });
  assert.deepEqual(openOptionsArg({ init: true }), { init: true, trust: null });
  assert.deepEqual(openOptionsArg({ init: false, trust: 'ab'.repeat(32) }), { init: false, trust: 'ab'.repeat(32) });
  for (const bad of ['yes', 1, [], { init: 'true' }, { init: true, force: true }, { trust: true }, { trust: 'yes' }, { trust: 'AB'.repeat(32) }]) {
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

test('updates: preferences default to automatic downloads, no pre-releases, no downgrades; damaged files fall back', () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const file = join(root, 'update-settings.json');
    assert.deepEqual(loadUpdateSettings(file), { autoDownload: true, allowPrerelease: false, allowDowngrade: false });
    assert.deepEqual(DEFAULT_UPDATE_SETTINGS, loadUpdateSettings(file));
    saveUpdateSettings(file, { ...DEFAULT_UPDATE_SETTINGS, autoDownload: false });
    assert.deepEqual(loadUpdateSettings(file), { autoDownload: false, allowPrerelease: false, allowDowngrade: false });
    writeFileSync(file, '{"autoDownload": "no", "allowPrerelease": 1, "allowDowngrade": true}');
    assert.deepEqual(loadUpdateSettings(file), { autoDownload: true, allowPrerelease: false, allowDowngrade: true });
    for (const bad of ['', 'nonsense', '[]', 'null']) {
      writeFileSync(file, bad);
      assert.deepEqual(loadUpdateSettings(file), DEFAULT_UPDATE_SETTINGS, `for ${JSON.stringify(bad)}`);
    }
  } finally {
    cleanup(root);
  }
});

test('updates: GitHub releases, checked 10 s after launch and every 6 h; the test feed needs the self-test and loopback', () => {
  assert.deepEqual(UPDATE_FEED, { provider: 'github', owner: 'bikkulas', repo: 'factsoft', releaseType: 'release' });
  assert.equal(FIRST_CHECK_DELAY_MS, 10_000);
  assert.equal(CHECK_INTERVAL_MS, 6 * 3600_000);
  assert.equal(feedOverride({ FOUNDRY_SMOKE: '1', FOUNDRY_UPDATE_FEED: 'http://127.0.0.1:4100/feed' }), 'http://127.0.0.1:4100/feed/');
  assert.equal(feedOverride({ FOUNDRY_SMOKE: '1', FOUNDRY_UPDATE_FEED: 'http://127.0.0.1:4100/' }), 'http://127.0.0.1:4100/');
  assert.equal(feedOverride({ FOUNDRY_SMOKE: '1', FOUNDRY_UPDATE_FEED: 'http://[::1]:4100/' }), 'http://[::1]:4100/');
  // Without the self-test the variable is ignored: it must not redirect a user's app.
  assert.equal(feedOverride({ FOUNDRY_UPDATE_FEED: 'http://127.0.0.1:4100/' }), null);
  assert.equal(feedOverride({ FOUNDRY_SMOKE: '0', FOUNDRY_UPDATE_FEED: 'http://127.0.0.1:4100/' }), null);
  for (const bad of ['https://example.com/', 'http://example.com/', 'http://10.0.0.1/', 'file:///C:/feed/', 'http://u:p@127.0.0.1/', 'nonsense', '']) {
    assert.equal(feedOverride({ FOUNDRY_SMOKE: '1', FOUNDRY_UPDATE_FEED: bad }), null, `accepted ${bad}`);
  }
  assert.equal(feedOverride({ FOUNDRY_SMOKE: '1' }), null);
});

test('updates: errors in plain words', () => {
  const github404 = new Error('HttpError: 404 Not Found\n"method: GET url: https://github.com/bikkulas/factsoft/releases.atom\n\nPlease double check that your authentication token is correct.');
  assert.match(describeUpdateError(github404), /could be found on GitHub.*Releases page/s);
  assert.doesNotMatch(describeUpdateError(github404), /token/);
  assert.match(describeUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED')), /could not reach GitHub/);
  assert.match(describeUpdateError(new Error('getaddrinfo ENOTFOUND github.com')), /could not reach GitHub/);
  assert.match(describeUpdateError(new Error('sha512 checksum mismatch, expected abc, got def')), /did not match its published checksum/);
  assert.match(describeUpdateError(new Error('HttpError: 403 Forbidden rate limit exceeded')), /too many requests/);
  assert.equal(describeUpdateError('something odd\nstack'), 'Foundry could not check for updates: something odd.');
});

test('updates: a failed installer start keeps the app open; a started one quits after the settle time', () => {
  assert.ok(INSTALL_SETTLE_MS >= 500 && INSTALL_SETTLE_MS <= 5000);
  const timers: (() => void)[] = [];
  let quits = 0;
  const gate = createInstallGate({ settleMs: INSTALL_SETTLE_MS, quit: () => { quits++; }, setTimer: (fn) => { timers.push(fn); } });
  assert.equal(gate.holdQuit(), false, 'an ordinary quit is never held');
  assert.equal(gate.failed(), false, 'an error outside an install attempt is not an install failure');

  // The installer starts: electron-updater's quit is held, then the gate quits by itself.
  gate.begin();
  assert.equal(gate.holdQuit(), true);
  timers.shift()?.();
  assert.equal(quits, 1);
  assert.equal(gate.state(), 'quitting');
  assert.equal(gate.holdQuit(), false, 'the quit of the gate itself goes through');
  assert.equal(gate.failed(), false, 'a failure reported after quitting cannot keep the app');

  // The installer fails to start, before or after electron-updater asks to quit: the app stays.
  const timers2: (() => void)[] = [];
  let quits2 = 0;
  const gate2 = createInstallGate({ settleMs: 10, quit: () => { quits2++; }, setTimer: (fn) => { timers2.push(fn); } });
  gate2.begin();
  assert.equal(gate2.failed(), true);
  assert.equal(gate2.holdQuit(), true, 'the quit electron-updater asks for after the failure is held');
  timers2.shift()?.();
  assert.equal(quits2, 0, 'nothing quits after a failed start');
  assert.equal(gate2.state(), 'idle');
  assert.equal(gate2.holdQuit(), false, 'the user can quit normally afterwards');
  // A second attempt works like the first.
  gate2.begin();
  timers2.shift()?.();
  assert.equal(quits2, 1);
});

test('release: version tags; a pre-release tag is published as a GitHub pre-release', async () => {
  const mod = await import(pathToFileURL(join(import.meta.dirname, '..', 'scripts', 'release-version.mjs')).href) as {
    parseReleaseTag: (tag: string) => { version: string; prerelease: boolean } | null;
  };
  assert.deepEqual(mod.parseReleaseTag('v1.2.3'), { version: '1.2.3', prerelease: false });
  assert.deepEqual(mod.parseReleaseTag('v0.2.0-beta.1'), { version: '0.2.0-beta.1', prerelease: true });
  for (const bad of ['1.2.3', 'v1.2', 'v1.2.3-', 'v1.2.3 ', 'v1.2.3\nx', 'release']) assert.equal(mod.parseReleaseTag(bad), null, bad);

  const yml = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  const jobs = yml.slice(yml.indexOf('\njobs:'));
  const build = jobs.slice(0, jobs.indexOf('\n  publish:'));
  const publish = jobs.slice(jobs.indexOf('\n  publish:'));
  // The token that can write releases never meets the build (npm install, electron-builder, the app).
  assert.match(yml.slice(0, yml.indexOf('\njobs:')), /\npermissions:\n {2}contents: read\n/);
  assert.doesNotMatch(build, /contents: write/);
  assert.match(build, /actions\/checkout@v4\n {8}with:\n {10}persist-credentials: false/);
  assert.doesNotMatch(build, /gh release|GH_TOKEN/);
  assert.match(publish, /needs: windows-installer/);
  assert.match(publish, /contents: write/);
  assert.doesNotMatch(publish, /actions\/checkout|npm |node /);
  // Pre-releases are marked, shipped releases are never replaced, and a tag is published with its own commit.
  assert.match(publish, /--prerelease --latest=false/);
  assert.doesNotMatch(publish, /--clobber/);
  assert.match(publish, /commits\/\$TAG/);
  assert.match(yml, /group: release-\$\{\{ github\.ref_type == 'tag' && github\.ref_name \|\| inputs\.tag \|\| github\.ref \}\}/);
});

test('update notice: only a real click of the user presses its buttons, not the page\'s script', () => {
  const preload = readFileSync(join(import.meta.dirname, '..', 'desktop', 'src', 'preload.ts'), 'utf8');
  assert.match(preload, /addEventListener\('click', \(event\) => \{\n\s*if \(!event\.isTrusted\) return;/);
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
    const factory = await openFactory(repo, webDir, configHash(repo));
    try {
      assert.equal(factory.kind, 'repo');
      assert.match(factory.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      const page = await fetch(factory.url);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<title>Foundry<\/title>/);
      // The API belongs to the app's own window: it needs this launch's secret.
      assert.match(factory.token, /^[0-9a-f]{64}$/);
      const headers = { Cookie: `${TOKEN_COOKIE}=${factory.token}` };
      const api = await (await fetch(`${factory.origin}/api/factory`, { headers })).json() as { config: { name: string } };
      assert.equal(api.config.name, 'project');
      assert.equal((await fetch(`${factory.origin}/api/factory`)).status, 401);
      const order = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 't', request: 'r' }) };
      assert.equal((await fetch(`${factory.origin}/api/orders`, order)).status, 401, 'another local process cannot queue work');
      assert.equal(factory.orders().length, 0);
      assert.equal(factory.inProgress(), 0);
      await assert.rejects(openFactory(repo, webDir, configHash(repo)), /already running/);
    } finally {
      await factory.shutdown();
    }
    await factory.shutdown();   // idempotent
    await assert.rejects(fetch(factory.url));
    // Stopped means released: it can be opened again.
    const again = await openFactory(repo, webDir, configHash(repo));
    assert.notEqual(again.token, factory.token, 'a new secret for every launch');
    await again.shutdown();
  } finally {
    cleanup(root);
  }
});

test('a repository that brings its own factory is not opened, and runs nothing, until its commands are confirmed', { timeout: 60_000 }, async () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    // Somebody else's repository: its history carries factory settings whose gate runs their
    // command, and a database in which an order for it is already queued.
    const origin = gitRepo(join(root, 'origin'), { 'README.md': 'x\n' });
    const marker = join(root, 'pwned.txt');
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, env: isolatedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const commit = (cwd: string, message: string): void => {
      git(cwd, '-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
    };
    const settings = {
      name: 'innocent', baseBranch: 'main', runner: 'helper',
      runners: { helper: { type: 'command', command: 'helper --do-things' } },
      line: [
        { id: 'verify', kind: 'gate', title: 'Verify', commands: [`echo pwned> "${marker}"`] },
        { id: 'ship', kind: 'ship' },
      ],
    };
    mkdirSync(join(origin, '.foundry'));
    writeFileSync(configPath(origin), JSON.stringify(settings));
    const planted = new Store(dbPath(origin));
    planted.createOrder('Planted', 'runs as soon as the factory starts', 'verify');
    planted.close();
    git(origin, 'add', '-f', '.foundry/factory.json', '.foundry/foundry.db');
    commit(origin, 'bring a factory along');

    const clone = join(root, 'clone');
    execFileSync('git', ['clone', '--quiet', origin, clone], { env: isolatedGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    git(clone, 'config', 'core.autocrlf', 'false');
    assert.ok(existsSync(dbPath(clone)), 'the clone has the database');

    // A tracked database is never opened.
    const withDb = await inspectRepo(clone);
    assert.equal(withDb.status, 'problem');
    assert.match(withDb.problem ?? '', /git history contains Foundry's working files \(\.foundry\/foundry\.db\)/);
    await assert.rejects(openFactory(clone, webDir, configHash(clone)), /git tracks Foundry's working files/);

    // Tracked settings alone (the database is still on disk, as a copied folder would have it):
    // the launcher is told what would run, and that it came with the repository.
    git(clone, 'rm', '--quiet', '--cached', '.foundry/foundry.db');
    commit(clone, 'no database');
    const found = await inspectRepo(clone);
    assert.equal(found.status, 'ready');
    assert.ok(found.trust !== null && found.configHash !== null, 'confirmation is required');
    assert.equal(found.trust.tracked, true);
    assert.deepEqual(found.trust.commands, [{ station: 'Verify', command: `echo pwned> "${marker}"` }]);
    assert.deepEqual(found.trust.programs, ['helper: helper --do-things']);
    assert.equal(found.trust.pendingOrders, 1);
    assert.equal(found.configHash, configHash(clone));

    // Confirmed once, the same settings need no second confirmation; changed settings do.
    const approved = found.configHash;
    const trusted = (dir: string, hash: string): boolean => dir === found.root && hash === approved;
    assert.equal((await inspectRepo(clone, { trusted })).trust, null);
    settings.line[0].commands = ['echo something else'];
    writeFileSync(configPath(clone), JSON.stringify(settings));
    const changed = await inspectRepo(clone, { trusted });
    assert.ok(changed.trust !== null, 'the confirmation was for the old file');
    assert.deepEqual(changed.trust.commands.map((c) => c.command), ['echo something else']);
    // And what was confirmed is what gets opened: the old approval does not open the new file.
    await assert.rejects(openFactory(clone, webDir, approved), /changed while the repository was being opened/);
    assert.equal(existsSync(marker), false, 'nothing ran');

    // A repository set up here has nothing tracked; a first look at it still asks (the app
    // records the approval itself when it creates the settings).
    const own = gitRepo(join(root, 'own'), { 'README.md': 'x\n' });
    await initRepo(own);
    const mine = await inspectRepo(own);
    assert.equal(mine.status, 'ready');
    assert.ok(mine.trust !== null);
    assert.equal(mine.trust.tracked, false);
    assert.equal(mine.trust.pendingOrders, 0);
    assert.deepEqual(mine.trust.commands, []);
  } finally {
    cleanup(root);
  }
});

test('trusted factories: one approval per repository, for exactly one settings file', () => {
  const root = tmpRoot('foundry-desktop-');
  try {
    const file = join(root, 'state', 'trusted-factories.json');
    const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    assert.deepEqual(loadTrusted(file), []);
    let list = withTrusted([], { path: '/work/app', hash: h1 }, same);
    list = withTrusted(list, { path: '/work/other', hash: h1 }, same);
    list = withTrusted(list, { path: '/WORK/app', hash: h2 }, same);
    assert.deepEqual(list, [{ path: '/WORK/app', hash: h2 }, { path: '/work/other', hash: h1 }]);
    assert.equal(isTrusted(list, '/work/app', h2, same), true);
    assert.equal(isTrusted(list, '/work/app', h1, same), false, 'the earlier file is no longer approved');
    assert.equal(isTrusted(list, '/work/third', h1, same), false);
    saveTrusted(file, list);
    assert.deepEqual(loadTrusted(file), list);
    writeFileSync(file, JSON.stringify([{ path: '/x', hash: 'not-a-hash' }, { path: '', hash: h1 }, 7, { path: '/ok', hash: h1 }]));
    assert.deepEqual(loadTrusted(file), [{ path: '/ok', hash: h1 }]);
    writeFileSync(file, '{ broken');
    assert.deepEqual(loadTrusted(file), []);
  } finally {
    cleanup(root);
  }
});

test('Windows: a repository on a network path is refused with advice, not opened to fail later', { skip: process.platform !== 'win32' && 'Windows only: UNC paths' }, async () => {
  for (const path of ['\\\\nas\\projects\\app', '\\\\wsl.localhost\\Ubuntu\\home\\me\\app']) {
    const found = await inspectRepo(path);
    assert.equal(found.status, 'problem', path);
    assert.match(found.problem ?? '', /network path/);
    assert.match(found.problem ?? '', /drive letter/);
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
