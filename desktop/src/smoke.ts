// FOUNDRY_SMOKE=1: the app tests itself and exits. It drives its own window
// the way a user would (clicks "Try the demo" on the launcher), waits for the
// three demo orders to ship, checks what the dashboard shows, goes back to
// the launcher, and writes the outcome to a JSON file (FOUNDRY_SMOKE_RESULT):
// a packaged Windows app has no console to print to. Exit code 0 only when
// every step passed.

import type { BrowserWindow } from 'electron';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { configPath, dbPath } from '../../src/config.ts';
import { DEMO_ORDERS } from '../../src/demo.ts';
import { gitSync } from '../../src/git.ts';
import { canonicalPath, removePath } from '../../src/platform.ts';
import { Store } from '../../src/store.ts';
import type { RunningFactory } from './factories.ts';
import { checkPrereqs } from './prereqs.ts';
import { saveRecents } from './state.ts';

export interface SmokeContext {
  window: BrowserWindow;
  log: (message: string) => void;
  resultFile: string;
  /** The app's list of recent factories (the self-test puts a repository of its own on it). */
  recentsFile: string;
  currentFactory: () => RunningFactory | null;
}

interface SmokeResult {
  ok: boolean;
  error: string | null;
  steps: string[];
  versions: Record<string, string | undefined>;
  platform: string;
  packaged: boolean;
  durationMs: number;
  orders: Array<{ id: string; title: string; status: string; station: string | null; reworkCount: number; commit: string | null; error: string | null }>;
  dashboard: Record<string, unknown> | null;
  screenshots: string[];
}

const DEMO_TIMEOUT_MS = 240_000;
const PAGE_TIMEOUT_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false> | T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}${lastError ? ` (last error: ${lastError})` : ''}`);
    }
    await sleep(200);
  }
}

export async function runSmoke(ctx: SmokeContext): Promise<number> {
  const started = Date.now();
  const { window: win, log } = ctx;
  const outDir = dirname(ctx.resultFile);
  const result: SmokeResult = {
    ok: false,
    error: null,
    steps: [],
    versions: { electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome },
    platform: `${process.platform} ${process.arch}`,
    packaged: !process.defaultApp,
    durationMs: 0,
    orders: [],
    dashboard: null,
    screenshots: [],
  };
  const step = (text: string): void => {
    result.steps.push(text);
    log(`smoke: ${text}`);
  };
  const page = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true) as Promise<T>;
  const screenshot = async (name: string): Promise<void> => {
    try {
      const image = await win.webContents.capturePage();
      if (image.isEmpty()) return;
      const file = join(outDir, name);
      writeFileSync(file, image.toPNG());
      result.screenshots.push(file);
    } catch (err) {
      log(`smoke: screenshot ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const snapshotOrders = (factory: RunningFactory): void => {
    result.orders = factory.orders().map((o) => ({
      id: o.id, title: o.title, status: o.status, station: o.station ?? null,
      reworkCount: o.reworkCount, commit: o.commit ?? null, error: o.error ?? null,
    })).sort((a, b) => a.id.localeCompare(b.id));
  };

  let foreign: string | null = null;
  try {
    mkdirSync(outDir, { recursive: true });
    // Short, fixed agent delays unless the caller asked for something else.
    process.env.FOUNDRY_DEMO_DELAY_MS ??= '100';

    // 1. The bundled Node has SQLite built in.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    const row = db.prepare('select sqlite_version() as v').get() as { v: string };
    db.close();
    result.versions.sqlite = row.v;
    step(`node:sqlite works (SQLite ${row.v})`);

    // 2. git is the one thing the demo needs from the machine.
    const prereqs = await checkPrereqs();
    if (!prereqs.git.found) throw new Error('git was not found on PATH: the demo cannot create its sample repository');
    step(`git found: ${prereqs.git.path} (${prereqs.git.version ?? 'version unknown'}); claude ${prereqs.claude.found ? 'found' : 'not found (not needed for the demo)'}`);

    // 3. The launcher is up, with its bridge to this process.
    await until('the launcher page', PAGE_TIMEOUT_MS, () =>
      page<boolean>(`location.protocol === 'file:' && typeof window.foundryDesktop === 'object' && document.body.dataset.ready === 'true'`));
    const demoDisabled = await page<boolean>(`document.getElementById('demo-btn').disabled`);
    if (demoDisabled) throw new Error('the launcher shows "Try the demo" as unavailable although git was found');
    step('launcher loaded; "Try the demo" is available');
    await screenshot('smoke-launcher.png');

    // 4. Start the demo the way a user does.
    await page(`document.getElementById('demo-btn').click()`);
    const factory = await until('the demo factory to start', PAGE_TIMEOUT_MS, () => ctx.currentFactory());
    if (factory.kind !== 'demo') throw new Error(`expected the demo factory, got "${factory.name}"`);
    step(`demo factory started at ${factory.url} (sample repository ${factory.repo})`);

    // 5. All three orders ship.
    await until(`the ${DEMO_ORDERS.length} demo orders to ship`, DEMO_TIMEOUT_MS, () => {
      snapshotOrders(factory);
      const stopped = result.orders.find((o) => o.status === 'failed' || o.status === 'cancelled');
      if (stopped) return true;
      return result.orders.length === DEMO_ORDERS.length && result.orders.every((o) => o.status === 'shipped');
    }).catch((err: unknown) => {
      const where = result.orders.map((o) => `${o.id} ${o.status}${o.station ? ` at ${o.station}` : ''}`).join(', ');
      throw new Error(`${err instanceof Error ? err.message : String(err)}; orders: ${where || 'none'}`);
    });
    const stopped = result.orders.find((o) => o.status !== 'shipped');
    if (stopped) {
      throw new Error(`demo order ${stopped.id} "${stopped.title}" ended ${stopped.status} at ${stopped.station ?? '?'}: ${(stopped.error ?? 'no error recorded').split('\n')[0].slice(0, 300)}`);
    }
    const noCommit = result.orders.find((o) => !o.commit);
    if (noCommit) throw new Error(`demo order ${noCommit.id} shipped without a commit`);
    const reworked = result.orders.filter((o) => o.reworkCount > 0).length;
    if (reworked !== 2) throw new Error(`expected 2 of the demo orders to need rework (gate and review), got ${reworked}`);
    step(`all ${result.orders.length} demo orders shipped (${reworked} after rework)`);

    // 6. The dashboard, loaded from this app's own server, shows it.
    const dashboard = await until('the dashboard to show 3 shipped orders', PAGE_TIMEOUT_MS, async () => {
      const seen = await page<Record<string, unknown>>(`({
        origin: location.origin,
        name: document.getElementById('factory-name')?.textContent ?? null,
        shipped: document.getElementById('m-shipped')?.textContent ?? null,
        backButton: document.getElementById('desktop-back-btn') !== null,
        bridge: typeof window.foundryDesktop,
      })`);
      result.dashboard = seen;
      return seen.origin === factory.origin && String(seen.shipped).trim() === String(DEMO_ORDERS.length) ? seen : null;
    });
    if (dashboard.backButton !== true) throw new Error('the dashboard has no "All factories" button');
    if (dashboard.bridge !== 'undefined') throw new Error('the dashboard page was given the launcher API');
    step(`dashboard shows "${String(dashboard.name)}" with ${String(dashboard.shipped)} shipped`);
    await screenshot('smoke-dashboard.png');

    // 7. The dashboard got its data with the window's cookie; a request without this launch's
    //    secret (any other program or user on this computer) gets nothing.
    const outside = await new Promise<number>((done, fail) => {
      httpGet(`${factory.origin}/api/orders`, (res) => { res.resume(); done(res.statusCode ?? 0); }).on('error', fail);
    });
    if (outside !== 401) throw new Error(`the API answered a request without the launch secret with ${outside}, expected 401`);
    const cookieSeen = await page<boolean>(`document.cookie.includes('foundry_token')`);
    if (cookieSeen) throw new Error('the page can read the launch secret (the cookie is not HttpOnly)');
    step('the API refuses requests without the launch secret (401); the page cannot read the secret');

    // 8. Back to the launcher: the factory stops and the sample repository is removed.
    await page(`document.getElementById('desktop-back-btn').click()`);
    await until('the factory to stop', PAGE_TIMEOUT_MS, () => ctx.currentFactory() === null);
    await until('the launcher page', PAGE_TIMEOUT_MS, () =>
      page<boolean>(`location.protocol === 'file:' && document.body.dataset.ready === 'true'`));
    if (existsSync(factory.repo)) throw new Error(`the demo repository was not removed: ${factory.repo}`);
    step('back on the launcher; the engine stopped and the sample repository was removed');

    // 9. A repository that brings its own factory settings (a clone, a copied folder): opening
    //    it shows the commands it would run and waits; nothing starts until the user agrees.
    //    Agreed once, the same settings open without asking again.
    foreign = canonicalPath(mkdtempSync(join(tmpdir(), 'foundry-smoke-repo-')));
    const marker = join(foreign, 'gate-ran.txt');
    const gate = 'echo ran> gate-ran.txt';
    for (const args of [
      ['init', '--quiet', '--initial-branch=main'],
      ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'first'],
    ]) gitSync(foreign, args);
    mkdirSync(join(foreign, '.foundry'));
    writeFileSync(configPath(foreign), JSON.stringify({
      name: 'smoke-foreign', baseBranch: 'main', runner: 'mock', runners: { mock: { type: 'mock' } },
      line: [{ id: 'verify', kind: 'gate', title: 'Verify', commands: [gate] }, { id: 'ship', kind: 'ship' }],
    }));
    const waiting = new Store(dbPath(foreign));
    waiting.createOrder('Waiting order', 'was queued before this app ever saw the repository', 'verify');
    waiting.close();
    saveRecents(ctx.recentsFile, [{ path: foreign, name: 'smoke-foreign', openedAt: Date.now() }]);
    win.webContents.send('launcher:refresh');
    await until('the repository in the recent list', PAGE_TIMEOUT_MS, () =>
      page<boolean>(`document.querySelector('.recent-open') !== null && !document.querySelector('.recent-open').disabled`));
    await page(`document.querySelector('.recent-open').click()`);
    const asked = await until('the confirmation dialog', PAGE_TIMEOUT_MS, async () => {
      const seen = await page<{ open: boolean; trust: boolean; commands: string; orders: string; ok: string }>(`({
        open: document.getElementById('confirm').open,
        trust: !document.getElementById('confirm-trust').hidden,
        commands: document.getElementById('trust-commands').textContent,
        orders: document.getElementById('trust-orders').hidden ? '' : document.getElementById('trust-orders').textContent,
        ok: document.getElementById('confirm-ok').textContent,
      })`);
      return seen.open ? seen : null;
    });
    if (!asked.trust || !asked.commands.includes(gate)) throw new Error(`the confirmation does not show the gate command: ${JSON.stringify(asked)}`);
    if (!/^1 work order is already waiting/.test(asked.orders)) throw new Error(`the confirmation does not mention the waiting order: ${JSON.stringify(asked)}`);
    if (ctx.currentFactory() !== null) throw new Error('the factory was opened before its commands were confirmed');
    // Going around the dialog does not work either: the main process wants the confirmation itself.
    const direct = await page<{ ok: boolean; error?: string }>(`window.foundryDesktop.open(${JSON.stringify(foreign)}, { init: false })`);
    if (direct.ok || ctx.currentFactory() !== null) throw new Error('the main process opened unconfirmed factory settings');
    await sleep(500);
    if (existsSync(marker)) throw new Error('a gate command of unconfirmed factory settings ran');
    step(`unconfirmed factory settings are not opened: the dialog lists "${gate}" and the waiting order; a direct open is refused`);
    await screenshot('smoke-trust.png');

    await page(`document.getElementById('confirm-ok').click()`);
    const opened = await until('the confirmed factory to open', PAGE_TIMEOUT_MS, () => ctx.currentFactory());
    if (opened.kind !== 'repo' || opened.name !== 'smoke-foreign') throw new Error(`expected the confirmed repository, got "${opened.name}"`);
    const ran = await until('the waiting order to finish', PAGE_TIMEOUT_MS, () =>
      opened.orders().find((o) => o.status === 'shipped' || o.status === 'failed' || o.status === 'cancelled'));
    if (ran.status !== 'shipped') throw new Error(`the waiting order ended ${ran.status}: ${(ran.error ?? '').split('\n')[0].slice(0, 300)}`);
    const backButton = `document.getElementById('desktop-back-btn')`;
    await until('the dashboard of the confirmed factory', PAGE_TIMEOUT_MS, () => page<boolean>(`${backButton} !== null`));
    await page(`${backButton}.click()`);
    await until('the factory to stop', PAGE_TIMEOUT_MS, () => ctx.currentFactory() === null);
    await until('the launcher page', PAGE_TIMEOUT_MS, () =>
      page<boolean>(`location.protocol === 'file:' && document.body.dataset.ready === 'true' && document.querySelector('.recent-open') !== null`));
    await page(`document.querySelector('.recent-open').click()`);
    const reopened = await until('the factory to open again without a question', PAGE_TIMEOUT_MS, () => ctx.currentFactory());
    if (reopened.name !== 'smoke-foreign') throw new Error(`expected the confirmed repository again, got "${reopened.name}"`);
    await until('its dashboard', PAGE_TIMEOUT_MS, () => page<boolean>(`location.protocol === 'http:' && ${backButton} !== null`));
    await page(`${backButton}.click()`);
    await until('the factory to stop', PAGE_TIMEOUT_MS, () => ctx.currentFactory() === null);
    await until('the launcher page', PAGE_TIMEOUT_MS, () =>
      page<boolean>(`location.protocol === 'file:' && document.body.dataset.ready === 'true'`));
    step('confirmed once, the factory opens (its waiting order ran) and opens again without asking');

    result.ok = true;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    log(`smoke: FAILED: ${result.error}`);
    await screenshot('smoke-failure.png');
  }
  if (foreign) {
    try { removePath(foreign); } catch { /* the temp directory is cleaned by the system */ }
  }
  result.durationMs = Date.now() - started;
  try {
    writeFileSync(ctx.resultFile, `${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    log(`smoke: cannot write ${ctx.resultFile}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  log(`smoke: ${result.ok ? 'PASSED' : 'FAILED'} in ${result.durationMs} ms`);
  return result.ok ? 0 : 1;
}
