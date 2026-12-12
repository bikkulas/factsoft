// End-to-end test of the automatic update, on Windows (CI: ci.yml and
// release.yml). Needs the installer of version V already built in desktop/dist
// (npm run dist). It then:
//   1. builds a second installer, version V with the patch number + 1, into
//      desktop/dist-update-test (only in this workspace, nothing is committed);
//   2. checks both latest.yml files against the files next to them (name,
//      size, sha512): the updater trusts exactly what latest.yml says;
//   3. serves the second build as an update feed on 127.0.0.1 (a tiny HTTP
//      server, below), installs V silently, and puts a recent-factories entry
//      into the user's real profile (%APPDATA%\Foundry);
//   4. starts the installed app in its update self-test (FOUNDRY_SMOKE=1,
//      FOUNDRY_SMOKE_MODE=update, see src/smoke.ts) three times: against an
//      empty feed (404) and against GitHub (the repository is private for
//      now: 404 too), where it must stay quiet and usable; then against the
//      local feed with FOUNDRY_SMOKE_UPDATE_INSTALL=1, where it downloads,
//      verifies and restarts into the installer like "Restart to update";
//   5. waits for the installed Foundry.exe to report the new version, starts
//      it once more and checks that it runs the new version, finds no further
//      update, and still has the recent-factories entry.
// Every failure is reported as a GitHub "::error::" annotation.
//
//   node desktop/scripts/update-test.mjs [--out <dir>]

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const requireHere = createRequire(import.meta.url);
const yaml = requireHere('js-yaml');   // comes with electron-updater

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
}

const out = resolve(option('out', join(desktop, 'update-test-out')));
const oldDist = join(desktop, 'dist');
const newDist = join(desktop, 'dist-update-test');
const summary = { ok: false, steps: [], error: null };

function say(text) {
  process.stdout.write(`${text}\n`);
}

function step(text) {
  summary.steps.push(text);
  say(`  ok  ${text}`);
}

function writeSummary() {
  try {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  } catch { /* best effort */ }
}

const appData = process.env.APPDATA ?? '';
const profileDir = join(appData, 'Foundry');
const profileLog = join(profileDir, 'main.log');

function updaterLines(count) {
  try {
    return readFileSync(profileLog, 'utf8').split('\n').filter((l) => /updat/i.test(l)).slice(-count).join('\n');
  } catch {
    return '';
  }
}

function fail(reason) {
  summary.error = reason;
  writeSummary();
  say(`\nUPDATE TEST FAILED: ${reason}`);
  const lines = updaterLines(30);
  if (lines) say(`\n--- updater lines of ${profileLog} ---\n${lines}`);
  const last = updaterLines(5);
  const data = `${reason}${last ? `\n\nLast updater log lines:\n${last}` : ''}`
    .replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  say(`::error title=Foundry update test::${data}`);
  killFoundry();
  process.exit(1);
}

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

async function until(what, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) fail(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
    await sleep(1000);
  }
}

function powershell(command) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });
  return (r.stdout ?? '').trim();
}

/** The ProductVersion in the exe's version resource ("0.1.2", or "0.1.2.0"), without a trailing ".0" fourth part. */
function productVersion(exe) {
  if (!existsSync(exe)) return null;
  const text = powershell(`(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`);
  return text ? text.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1') : null;
}

/** Running Foundry main processes (not Chromium's helper processes): id, executable and command line. */
function foundryMainProcesses() {
  const text = powershell("Get-CimInstance Win32_Process -Filter \"Name = 'Foundry.exe'\" | ForEach-Object { [pscustomobject]@{ id = $_.ProcessId; path = $_.ExecutablePath; commandLine = $_.CommandLine } } | ConvertTo-Json -Compress");
  if (!text) return [];
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  return (Array.isArray(list) ? list : [list]).filter((p) => p && !String(p.commandLine ?? '').includes('--type='));
}

function installerProcesses() {
  const text = powershell("Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'Foundry-Setup*' -or $_.ExecutablePath -like '*foundry-updater*' } | ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.Name }");
  return text ? text.split(/\r?\n/).filter(Boolean) : [];
}

function killFoundry() {
  if (process.platform === 'win32') spawnSync('taskkill', ['/IM', 'Foundry.exe', '/T', '/F'], { stdio: 'ignore' });
}

function sha512(file) {
  return createHash('sha512').update(readFileSync(file)).digest('base64');
}

function compareVersions(a, b) {
  const pa = a.split(/[.-]/).slice(0, 3).map(Number);
  const pb = b.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** latest.yml must name the installer next to it exactly, with its size and sha512, and have a blockmap. */
function checkFeedFiles(dir, label) {
  const ymlFile = join(dir, 'latest.yml');
  if (!existsSync(ymlFile)) fail(`${label}: no latest.yml in ${dir} (is "publish" set in electron-builder.yml?)`);
  const text = readFileSync(ymlFile, 'utf8');
  say(`--- ${label}: latest.yml ---\n${text.trimEnd()}\n---`);
  const info = yaml.load(text);
  const expected = `Foundry-Setup-${info.version}.exe`;
  const file = info.files?.[0];
  if (info.path !== expected || file?.url !== expected) {
    fail(`${label}: latest.yml names "${info.path}" / "${file?.url}", but the installer is published as "${expected}"`);
  }
  const exe = join(dir, expected);
  if (!existsSync(exe)) fail(`${label}: latest.yml names ${expected}, which is not in ${dir}`);
  const hash = sha512(exe);
  if (info.sha512 !== hash || file.sha512 !== hash) fail(`${label}: the sha512 in latest.yml does not match ${expected}`);
  if (file.size !== statSync(exe).size) fail(`${label}: the size in latest.yml (${file.size}) does not match ${expected} (${statSync(exe).size})`);
  const blockmap = `${exe}.blockmap`;
  if (!existsSync(blockmap)) fail(`${label}: ${basename(blockmap)} was not built`);
  step(`${label}: latest.yml names ${expected} (${(file.size / 1024 / 1024).toFixed(1)} MB) with its sha512; ${basename(blockmap)} is there`);
  return { version: info.version, exe, blockmap, yml: ymlFile, text };
}

/** Files under a directory, a few levels deep, named `name` (case-insensitive). */
function find(dir, name, depth) {
  const hits = [];
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return hits;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) hits.push(...find(path, name, depth - 1));
    } else if (entry.name.toLowerCase() === name.toLowerCase()) {
      hits.push(path);
    }
  }
  return hits;
}

/** The update feed: GET /feed/<file> from a folder, /empty/<anything> is always 404. Logs every request. */
function serve(feedDir) {
  const requests = [];
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const done = (status, bytes) => { requests.push(`${req.method} ${path} ${status}${bytes ? ` ${bytes} bytes` : ''}`); };
    const name = path.startsWith('/feed/') ? path.slice('/feed/'.length) : null;
    const file = name && /^[\w.-]+$/.test(name) ? join(feedDir, name) : null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      done(405);
      return;
    }
    if (!file || !existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      done(404);
      return;
    }
    const size = statSync(file).size;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
    if (req.method === 'HEAD') {
      res.end();
      done(200);
      return;
    }
    createReadStream(file).pipe(res);
    done(200, size);
  });
  return new Promise((ready) => {
    server.listen(0, '127.0.0.1', () => { ready({ server, port: server.address().port, requests }); });
  });
}

/** Starts the installed app in its update self-test and waits for it to exit. */
function runApp(exe, phase, extraEnv, timeoutMs = 300_000) {
  const dir = join(out, phase);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    FOUNDRY_SMOKE: '1',
    FOUNDRY_SMOKE_MODE: 'update',
    FOUNDRY_SMOKE_RESULT: join(dir, 'smoke-result.json'),
    ...extraEnv,
  };
  // The real profile (%APPDATA%\Foundry): its data has to survive the update.
  delete env.FOUNDRY_DESKTOP_USER_DATA;
  delete env.ELECTRON_RUN_AS_NODE;
  for (const [key, value] of Object.entries(extraEnv)) if (value === undefined) delete env[key];
  say(`\n[${phase}] ${exe}  ${Object.entries(extraEnv).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  return new Promise((done) => {
    const child = spawn(exe, [], { env, stdio: 'ignore', windowsHide: false });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); fail(`[${phase}] the app could not be started: ${err.message}`); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (timedOut) fail(`[${phase}] the app did not finish within ${timeoutMs / 1000} s and was killed`);
      done({ code, dir });
    });
  });
}

function readResult(dir, version, phase) {
  const file = join(dir, `update-${version}.json`);
  try {
    const result = JSON.parse(readFileSync(file, 'utf8'));
    say(`[${phase}] result: ${JSON.stringify({ ...result, recents: (result.recents ?? []).map((r) => r.name) })}`);
    return result;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- main

if (process.platform !== 'win32') fail('the update test installs a Windows installer: run it on Windows');
if (!appData) fail('APPDATA is not set');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1. The current build and a second one, one patch version higher.
const oldFeed = checkFeedFiles(oldDist, 'build');
const [major, minor, patch] = oldFeed.version.split('-')[0].split('.').map(Number);
const nextVersion = `${major}.${minor}.${patch + 1}`;
say(`\nBuilding Foundry ${nextVersion} (update test only) into ${newDist}`);
rmSync(newDist, { recursive: true, force: true });
const build = spawnSync(process.execPath, [
  join(desktop, 'node_modules', 'electron-builder', 'cli.js'), '--win', 'nsis', '--x64', '--publish', 'never',
  `-c.extraMetadata.version=${nextVersion}`, `-c.directories.output=${newDist}`,
], { cwd: desktop, stdio: 'inherit', env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' } });
if (build.status !== 0) fail(`building the second installer failed (exit code ${build.status})`);
const newFeed = checkFeedFiles(newDist, 'update build');
if (newFeed.version !== nextVersion) fail(`the second build reports version ${newFeed.version}, expected ${nextVersion}`);
if (compareVersions(newFeed.version, oldFeed.version) <= 0) fail(`${newFeed.version} is not newer than ${oldFeed.version}`);
summary.from = oldFeed.version;
summary.to = newFeed.version;
copyFileSync(oldFeed.yml, join(out, `latest-${oldFeed.version}.yml`));
copyFileSync(newFeed.yml, join(out, `latest-${newFeed.version}.yml`));

// 2. The feed: exactly what a GitHub release of the new version carries.
const feedDir = join(out, 'feed');
mkdirSync(feedDir, { recursive: true });
for (const file of [newFeed.yml, newFeed.exe, newFeed.blockmap]) copyFileSync(file, join(feedDir, basename(file)));
const { server, port, requests } = await serve(feedDir);
const feedUrl = `http://127.0.0.1:${port}/feed/`;
step(`update feed on ${feedUrl}: ${readdirSync(feedDir).join(', ')}`);

// 3. Version V installed the way a user installs it.
killFoundry();
say(`\nInstalling ${basename(oldFeed.exe)} silently`);
const install = spawnSync(oldFeed.exe, ['/S'], { stdio: 'ignore' });
if (install.status !== 0) fail(`the installer of ${oldFeed.version} exited with code ${install.status}`);
const programs = join(process.env.LOCALAPPDATA ?? '', 'Programs');
const exe = await until(`Foundry.exe ${oldFeed.version} under ${programs}`, 120_000, () => {
  const found = find(programs, 'Foundry.exe', 1)[0];
  return found && productVersion(found) === oldFeed.version ? found : null;
});
step(`Foundry ${oldFeed.version} installed: ${exe}`);

// The user's data: a recent factory in the real profile, written before any update.
const survivorDir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'foundry-update-survivor-'));
const recentsFile = join(profileDir, 'recent-factories.json');
let recents = [];
try {
  recents = JSON.parse(readFileSync(recentsFile, 'utf8'));
  if (!Array.isArray(recents)) recents = [];
} catch { /* none yet */ }
const survivor = { path: survivorDir, name: 'update-test-survivor', openedAt: Date.now() };
mkdirSync(profileDir, { recursive: true });
writeFileSync(recentsFile, `${JSON.stringify([survivor, ...recents.filter((r) => r?.path !== survivorDir)].slice(0, 10), null, 2)}\n`);
step(`a recent factory "${survivor.name}" (${survivorDir}) is in ${recentsFile}`);

const hasSurvivor = (list) => Array.isArray(list) && list.some((r) => r?.name === survivor.name && r?.path === survivorDir);

// 4a. A feed that answers 404: logged, no dialog, the app carries on.
{
  const { code, dir } = await runApp(exe, 'quiet-404', { FOUNDRY_UPDATE_FEED: `http://127.0.0.1:${port}/empty/` });
  const r = readResult(dir, oldFeed.version, 'quiet-404');
  if (!r) fail(`[quiet-404] the app exited with code ${code} without writing its result`);
  if (!r.ok || code !== 0) fail(`[quiet-404] the app reported a failure (exit code ${code}): ${r.error}`);
  if (r.outcome !== 'error') fail(`[quiet-404] expected the check to fail on an empty feed, the outcome is "${r.outcome}"`);
  if (r.dialogs !== 0) fail(`[quiet-404] an automatic check showed ${r.dialogs} dialog(s)`);
  if (!r.windowUsable) fail('[quiet-404] the launcher was not usable after the failed check');
  if (r.userData?.toLowerCase() !== profileDir.toLowerCase()) fail(`[quiet-404] the app used ${r.userData}, not the real profile ${profileDir}`);
  step(`feed answering 404: no dialog, the launcher stays usable, logged as "${r.error}"`);
}

// 4b. The real GitHub feed (no override). Private repository: 404. Public with a release: up to date or an update.
{
  const { code, dir } = await runApp(exe, 'github', { FOUNDRY_UPDATE_FEED: undefined });
  const r = readResult(dir, oldFeed.version, 'github');
  if (!r) fail(`[github] the app exited with code ${code} without writing its result`);
  if (!r.ok || code !== 0) fail(`[github] the app reported a failure (exit code ${code}): ${r.error}`);
  if (r.dialogs !== 0) fail(`[github] an automatic check showed ${r.dialogs} dialog(s)`);
  if (!r.windowUsable) fail('[github] the launcher was not usable after the check');
  summary.github = { outcome: r.outcome, error: r.error, newVersion: r.newVersion };
  step(`GitHub feed (github.com/bikkulas/factsoft): outcome "${r.outcome}"${r.error ? ` (${r.error})` : ''}; no dialog, the launcher stays usable`);
}

// 4c. The update: check, download, verify, restart into the installer.
const before = requests.length;
{
  const { code, dir } = await runApp(exe, 'update', { FOUNDRY_UPDATE_FEED: feedUrl, FOUNDRY_SMOKE_UPDATE_INSTALL: '1' });
  const r = readResult(dir, oldFeed.version, 'update');
  if (!r) fail(`[update] the app exited with code ${code} without writing its result`);
  if (!r.ok) fail(`[update] the app reported a failure: ${r.error}`);
  if (r.outcome !== 'ready' || r.newVersion !== newFeed.version) {
    fail(`[update] expected Foundry ${newFeed.version} to be downloaded, the outcome is "${r.outcome}" (${r.newVersion ?? 'no version'})${r.error ? `: ${r.error}` : ''}`);
  }
  if (r.dialogs !== 0) fail(`[update] the automatic check showed ${r.dialogs} dialog(s)`);
  if (r.restart !== 'installing' || !r.installing) fail(`[update] "Restart to update" did not reach the installer: ${r.restart ?? 'no outcome'}`);
  if (!String(r.notice ?? '').includes(`Foundry ${newFeed.version} is ready`)) fail(`[update] the window's notice reads "${r.notice}"`);
  say(`[update] feed requests: ${requests.slice(before).join('; ')}`);
  if (!requests.slice(before).some((l) => l.startsWith(`GET /feed/${basename(newFeed.exe)} 200`))) fail('[update] the installer was never downloaded from the feed');
  step(`Foundry ${oldFeed.version} found ${newFeed.version}, downloaded and verified it, showed "${r.notice}" and restarted into the installer`);

  // 5. The installer replaces the app and starts the new version.
  await until(`the installed Foundry.exe to report ${newFeed.version}`, 300_000, () => productVersion(exe) === newFeed.version);
  step(`the installed Foundry.exe now reports ${newFeed.version}`);
  // The installer starts the new version itself, through its shortcut, with "--updated" (the
  // test's environment does not reach it, so it runs normally): the installed exe must be
  // running with that argument.
  let seen = 'no Foundry.exe running';
  const relaunch = await until(`Foundry ${newFeed.version} to be started by the installer with "--updated"`, 120_000, () => {
    const result = readResult(dir, newFeed.version, 'relaunch');
    if (result?.startedByInstaller === true) return 'self-test (the installer passed the environment on)';
    const main = foundryMainProcesses().find((p) => String(p.path ?? '').toLowerCase() === exe.toLowerCase());
    if (!main) return null;
    const now = `process ${main.id}: ${main.commandLine}`;
    if (now !== seen) say(`[update] running: ${now}`);
    seen = now;
    return /(^|\s)--updated(\s|$)/.test(String(main.commandLine ?? '')) ? seen : null;
  });
  summary.relaunch = relaunch;
  step(`the installer started the installed Foundry.exe (${newFeed.version}) with "--updated" (${relaunch})`);
  await until('the installer to finish', 120_000, () => installerProcesses().length === 0);
  killFoundry();
  await sleep(2000);
}

// 5b. The updated app: new version, no further update, the user's data still there.
{
  const { code, dir } = await runApp(exe, 'after', { FOUNDRY_UPDATE_FEED: feedUrl });
  const r = readResult(dir, newFeed.version, 'after');
  if (!r) fail(`[after] the updated app (exit code ${code}) wrote no update-${newFeed.version}.json: is it still ${oldFeed.version}?`);
  if (!r.ok || code !== 0) fail(`[after] the updated app reported a failure (exit code ${code}): ${r.error}`);
  if (r.version !== newFeed.version) fail(`[after] the app runs ${r.version}, expected ${newFeed.version}`);
  if (r.outcome !== 'none') fail(`[after] expected "up to date" on the same feed, the outcome is "${r.outcome}"`);
  if (!hasSurvivor(r.recents)) fail(`[after] the recent factory "${survivor.name}" is gone after the update: ${JSON.stringify(r.recents)}`);
  step(`Foundry ${r.version} runs, finds no further update, and still lists the recent factory "${survivor.name}"`);
}
let onDisk = null;
try {
  onDisk = JSON.parse(readFileSync(recentsFile, 'utf8'));
} catch { /* reported below */ }
if (!hasSurvivor(onDisk)) fail(`${recentsFile} lost the entry "${survivor.name}"`);
const log = readFileSync(profileLog, 'utf8');
if (!log.includes(`Foundry ${newFeed.version} downloaded and verified`)) fail(`main.log does not record the verified download of ${newFeed.version}`);
step(`${recentsFile} still has "${survivor.name}"; main.log records the verified download`);

server.close();
summary.ok = true;
summary.updaterLog = updaterLines(60).split('\n');
writeSummary();
try {
  copyFileSync(profileLog, join(out, 'main.log'));
} catch { /* optional */ }
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Update test: ${oldFeed.version} → ${newFeed.version} passed\n\n${summary.steps.map((s) => `- ${s}`).join('\n')}\n\n\`\`\`yaml\n${newFeed.text}\`\`\`\n`);
}
say(`\nUPDATE TEST PASSED: ${oldFeed.version} -> ${newFeed.version}`);
process.exit(0);
