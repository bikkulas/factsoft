// Runs the desktop app's self-test (FOUNDRY_SMOKE=1, see src/smoke.ts) and
// reports the outcome: exit code 0 only when the app started, ran the demo to
// three shipped orders and said so in its result file. On failure the reason
// is printed as a GitHub "::error::" annotation, because job logs are not
// always readable afterwards.
//
//   node scripts/smoke.mjs                          the development build (electron .)
//   node scripts/smoke.mjs --app <Foundry.exe>      a packaged or installed app
//   options: --out <dir> (default smoke-out)  --label <text>  --timeout <seconds>

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
}

const appPath = option('app', null);
const outDir = resolve(option('out', join(desktop, 'smoke-out')));
const label = option('label', appPath ? 'packaged app' : 'development build');
const timeoutMs = Number(option('timeout', '420')) * 1000;
const resultFile = join(outDir, 'smoke-result.json');
const logFile = join(outDir, 'user-data', 'main.log');

/** GitHub workflow command: one annotation, visible on the run page and in the API. */
function annotate(message) {
  const data = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const title = `Foundry desktop smoke test (${label})`.replace(/%/g, '%25').replace(/:/g, '%3A').replace(/,/g, '%2C');
  process.stdout.write(`::error title=${title}::${data}\n`);
}

function tail(file, lines) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function fail(reason) {
  process.stdout.write(`\nSMOKE FAILED (${label}): ${reason}\n`);
  const log = tail(logFile, 40);
  if (log) process.stdout.write(`\n--- last lines of ${logFile} ---\n${log}\n`);
  const lastLog = tail(logFile, 6);
  annotate(lastLog ? `${reason}\n\nLast log lines:\n${lastLog}` : reason);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

let command;
let args = [];
if (appPath) {
  command = resolve(appPath);
  if (!existsSync(command)) fail(`the app to test does not exist: ${command}`);
} else {
  if (!existsSync(join(desktop, 'build', 'main.mjs'))) fail('build/main.mjs is missing: run "npm run build" first');
  command = createRequire(import.meta.url)('electron');   // path of the Electron executable
  args = [desktop];
}
// Chromium refuses to start its sandbox as root on Linux (containers, CI images).
if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox');

const env = {
  ...process.env,
  FOUNDRY_SMOKE: '1',
  FOUNDRY_SMOKE_RESULT: resultFile,
  FOUNDRY_DESKTOP_USER_DATA: join(outDir, 'user-data'),
};
delete env.ELECTRON_RUN_AS_NODE;   // would turn the app into a plain Node process

process.stdout.write(`Smoke test (${label}): ${command} ${args.join(' ')}\n`);
const started = Date.now();
const child = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: false });

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGKILL');
}, timeoutMs);

child.on('error', (err) => {
  clearTimeout(timer);
  fail(`the app could not be started: ${err.message}`);
});

child.on('exit', (code, signal) => {
  clearTimeout(timer);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  let result = null;
  try {
    result = JSON.parse(readFileSync(resultFile, 'utf8'));
  } catch { /* reported below */ }

  if (result) {
    for (const step of result.steps ?? []) process.stdout.write(`  ok  ${step}\n`);
    for (const o of result.orders ?? []) {
      process.stdout.write(`  order ${o.id}  ${o.status}  rework ${o.reworkCount}  ${o.commit ? o.commit.slice(0, 10) : '-'}  ${o.title}\n`);
    }
    if (result.versions) process.stdout.write(`  versions ${JSON.stringify(result.versions)} on ${result.platform}, packaged=${result.packaged}\n`);
  }
  if (timedOut) fail(`the app did not finish within ${timeoutMs / 1000} s and was killed${result?.error ? ` (${result.error})` : ''}`);
  if (!result) fail(`the app exited (${signal ? `signal ${signal}` : `code ${code}`}) after ${seconds} s without writing ${resultFile}`);
  if (!result.ok) fail(result.error || 'the app reported a failure without a reason');
  if (code !== 0) fail(`the app reported success but exited with ${signal ? `signal ${signal}` : `code ${code}`}`);
  const shipped = (result.orders ?? []).filter((o) => o.status === 'shipped').length;
  if (shipped !== 3) fail(`expected 3 shipped demo orders, the result lists ${shipped}`);
  process.stdout.write(`SMOKE PASSED (${label}) in ${seconds} s: 3 demo orders shipped\n`);
  process.exit(0);
});
