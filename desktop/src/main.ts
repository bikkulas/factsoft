// Foundry desktop — Electron main process. Runs the factory (engine + HTTP
// server on a free port of 127.0.0.1) in this process and shows either the
// launcher page or the factory's dashboard in one window.

import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, screen, session, shell } from 'electron';
import type { IpcMainInvokeEvent, MenuItemConstructorOptions } from 'electron';
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { samePath } from '../../src/platform.ts';
import { TOKEN_COOKIE } from '../../src/server.ts';
import { configHash, initRepo, inspectRepo as inspectFolder, openFactory, startDemo } from './factories.ts';
import type { Inspection, RunningFactory } from './factories.ts';
import { checkPrereqs } from './prereqs.ts';
import { runSmoke, runUpdateSmoke } from './smoke.ts';
import {
  isTrusted, loadRecents, loadTrusted, loadWindowState, saveRecents, saveTrusted, saveWindowState, withRecent,
  withTrusted, withoutRecent,
} from './state.ts';
import type { WindowState } from './state.ts';
import { feedOverride } from './update-policy.ts';
import { createUpdates } from './updates.ts';
import type { Updates } from './updates.ts';
import {
  EXTERNAL_LINKS, IpcArgumentError, externalLinkArg, isWebLink, navigationAllowed, noArgs, openOptionsArg,
  repoPathArg, sameFileUrl,
} from './validate.ts';

const SMOKE = process.env.FOUNDRY_SMOKE === '1';
/** The update self-test (scripts/update-test.mjs): check a feed, download, install, report. */
const UPDATE_SMOKE = SMOKE && process.env.FOUNDRY_SMOKE_MODE === 'update';
const STOP_TIMEOUT_MS = 15_000;

// Tests and the smoke run keep their state out of the real profile.
if (process.env.FOUNDRY_DESKTOP_USER_DATA) {
  mkdirSync(process.env.FOUNDRY_DESKTOP_USER_DATA, { recursive: true });
  app.setPath('userData', process.env.FOUNDRY_DESKTOP_USER_DATA);
}

// The app talks to its own server on 127.0.0.1 and to nothing else.
app.commandLine.appendSwitch('disable-component-update');

// Windows groups taskbar buttons and shortcuts by this id; it is the installer's appId.
if (process.platform === 'win32') app.setAppUserModelId('com.foundry.app');

const buildDir = import.meta.dirname;                  // <app>/build
const appDir = join(buildDir, '..');
const webDir = app.isPackaged ? join(process.resourcesPath, 'web') : join(appDir, '..', 'web');
const launcherFile = join(appDir, 'launcher', 'index.html');
const launcherUrl = pathToFileURL(launcherFile).href;
const userData = app.getPath('userData');
const recentsFile = join(userData, 'recent-factories.json');
const windowFile = join(userData, 'window-state.json');
const trustedFile = join(userData, 'trusted-factories.json');
const logFile = join(userData, 'main.log');
const updateSettingsFile = join(userData, 'update-settings.json');

let win: BrowserWindow | null = null;
let current: RunningFactory | null = null;
let pendingInspection: Inspection | null = null;   // a folder chosen from the menu, waiting for the launcher
let transition = false;                             // a factory is being opened or closed
let closeAllowed = false;                           // the window may close without further questions
let updates: Updates | null = null;

function log(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    appendFileSync(logFile, line);
  } catch { /* logging must never break the app */ }
  if (SMOKE || !app.isPackaged) process.stdout.write(line);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** inspectRepo that knows which settings files the user already agreed to run. */
function inspectRepo(folder: string): Promise<Inspection> {
  const trusted = loadTrusted(trustedFile);
  return inspectFolder(folder, { trusted: (root, hash) => isTrusted(trusted, root, hash, samePath) });
}

function rememberTrust(root: string, hash: string): void {
  saveTrusted(trustedFile, withTrusted(loadTrusted(trustedFile), { path: root, hash }, samePath));
}

// ------------------------------------------------------------------ window

function setTitle(): void {
  if (!win) return;
  win.setTitle(current ? `${current.name} — Foundry` : 'Foundry');
}

function currentWindowState(w: BrowserWindow): WindowState {
  const b = w.getNormalBounds();
  return { x: b.x, y: b.y, width: b.width, height: b.height, maximized: w.isMaximized() };
}

function createWindow(): BrowserWindow {
  const state = loadWindowState(windowFile, screen.getAllDisplays().map((d) => d.workArea));
  const w = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: 'Foundry',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111413' : '#eff0ed',
    icon: process.platform === 'linux' ? join(appDir, 'assets', 'icon.png') : undefined,
    webPreferences: {
      preload: join(buildDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  if (state.maximized) w.maximize();
  w.once('ready-to-show', () => { w.show(); });

  // The page's own <title> does not decide the window title.
  w.on('page-title-updated', (event) => { event.preventDefault(); });

  let saveTimer: NodeJS.Timeout | null = null;
  const remember = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!w.isDestroyed() && !w.isMinimized()) saveWindowState(windowFile, currentWindowState(w));
    }, 400);
  };
  w.on('resize', remember);
  w.on('move', remember);

  w.on('close', (event) => {
    if (saveTimer) clearTimeout(saveTimer);
    if (!w.isMinimized()) saveWindowState(windowFile, currentWindowState(w));
    if (closeAllowed || (!current && !transition)) return;
    // A factory is open (or just being opened or closed): it has to be stopped, and maybe confirmed, first.
    event.preventDefault();
    void quitApp();
  });
  w.on('closed', () => { win = null; });

  // Windows is logging off or shutting down. Electron emits no quit events for that, and the
  // process is ended whether or not anything here finishes: abort the runs (their process trees
  // are killed) so nothing is left working in a session that is going away. The engine's lock
  // is an operating-system lock and goes with the process.
  w.on('session-end', () => {
    log('the Windows session is ending: stopping the factory');
    closeAllowed = true;
    void stopCurrent();
  });

  // Pages stay where they are: the launcher, or the open factory's own origin.
  // Web links go to the user's browser; anything else goes nowhere.
  const guard = (event: { preventDefault(): void }, url: string): void => {
    if (navigationAllowed(url, launcherUrl, current?.origin ?? null)) return;
    event.preventDefault();
    if (isWebLink(url)) void shell.openExternal(url);
  };
  w.webContents.on('will-navigate', guard);
  w.webContents.on('will-redirect', guard);
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url) && !navigationAllowed(url, launcherUrl, current?.origin ?? null)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-attach-webview', (event) => { event.preventDefault(); });
  return w;
}

async function showLauncher(): Promise<void> {
  if (!win) return;
  setTitle();
  buildMenu();
  await win.loadFile(launcherFile);
}

async function showFactory(factory: RunningFactory): Promise<void> {
  current = factory;
  setTitle();
  buildMenu();
  log(`factory open: ${factory.kind} "${factory.name}" at ${factory.url} (${factory.repo})`);
  // What went wrong in a factory is worth having in the log file, not only in its database.
  let noticeTimer: NodeJS.Timeout | null = null;
  factory.onEvent((ev) => {
    // The update notice says whether a restart would stop running orders: keep it current.
    if (!noticeTimer && updates?.notice()) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        if (win && !win.isDestroyed()) win.webContents.send('update:changed');
      }, 500);
    }
    const d = ev.data;
    const text = (key: string): string => (typeof d[key] === 'string' ? (d[key] as string).split('\n')[0].slice(0, 300) : '');
    if (ev.type === 'station.finished' && d.outcome !== 'pass') {
      log(`${ev.orderId ?? ''} ${text('station')} ${text('outcome')}: ${text('summary')}`);
    } else if (ev.type === 'order.failed') {
      log(`${ev.orderId ?? ''} failed: ${text('error')}`);
    } else if (ev.type === 'factory.error') {
      log(`factory error: ${text('message')}`);
    }
  });
  // The server answers /api/* only with this launch's secret; the window gets it as a cookie pages cannot read.
  await session.defaultSession.cookies.set({
    url: factory.origin, name: TOKEN_COOKIE, value: factory.token, httpOnly: true, sameSite: 'strict',
  });
  if (win) await win.loadURL(factory.url);
}

// ----------------------------------------------------------------- factory

/** Stops the open factory. Never rejects: a stop that fails or hangs is logged and the app moves on. */
async function stopCurrent(): Promise<void> {
  const factory = current;
  if (!factory) return;
  current = null;
  void session.defaultSession.cookies.remove(factory.origin, TOKEN_COOKIE).catch(() => { /* gone with the session */ });
  win?.setProgressBar(2);   // indeterminate
  win?.setTitle('Stopping the factory… — Foundry');
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      factory.shutdown(),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the factory did not stop within ${STOP_TIMEOUT_MS / 1000} s`)), STOP_TIMEOUT_MS);
      }),
    ]);
    log(`factory stopped: "${factory.name}"`);
  } catch (err) {
    log(`stopping "${factory.name}" failed: ${errorText(err)}`);
  } finally {
    clearTimeout(timer);
    if (win && !win.isDestroyed()) win.setProgressBar(-1);
  }
}

/** Asks before stopping a factory that has work in progress. True when it may be stopped. */
function confirmStop(action: 'close' | 'quit' | 'update'): boolean {
  if (!current || SMOKE) return true;
  let count: number;
  try {
    count = current.inProgress();
  } catch {
    return true;
  }
  if (count === 0) return true;
  const orders = count === 1 ? '1 work order is' : `${count} work orders are`;
  const detail = current.kind === 'demo'
    ? 'The demo will be stopped and its sample repository deleted.'
    : action === 'update'
      ? 'Restarting stops the work in progress now. The orders stay in the factory and continue from the same station when you open it again after the update.'
      : 'Work in progress is stopped now. The orders stay in the factory and continue from the same station the next time you open it.';
  const buttons = { close: 'Stop and close', quit: 'Stop and quit', update: 'Restart and update' };
  const options = {
    type: 'question' as const,
    title: 'Foundry',
    message: `${orders} still in progress in "${current.name}".`,
    detail,
    buttons: [buttons[action], action === 'update' ? 'Later' : 'Keep running'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const choice = win ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options);
  return choice === 0;
}

/** Back to the launcher. Returns false when the user chose to keep the factory running. */
async function closeFactory(): Promise<boolean> {
  if (!current) return true;
  if (transition) return false;
  if (!confirmStop('close')) return false;
  transition = true;
  try {
    await stopCurrent();
    await showLauncher();
  } finally {
    transition = false;
  }
  return true;
}

async function quitApp(): Promise<void> {
  if (transition) return;
  if (!confirmStop('quit')) return;
  transition = true;
  try {
    await stopCurrent();
  } finally {
    transition = false;
  }
  closeAllowed = true;
  app.quit();
}

/** Before the update installer runs: ask about running orders, stop the factory, let the window close. */
async function prepareToQuitForUpdate(): Promise<'ok' | 'declined' | 'busy'> {
  // A factory is being opened or closed: the update module tells the user to try again in a moment.
  if (transition) return 'busy';
  if (!confirmStop('update')) return 'declined';
  transition = true;
  try {
    if (current) {
      await stopCurrent();
      await showLauncher();
    }
  } finally {
    transition = false;
  }
  closeAllowed = true;
  return 'ok';
}

/** The installer did not start; the quit it asked for is held (see InstallGate), so the app stays open. */
function updateInstallFailed(): void {
  closeAllowed = false;
  if (SMOKE) {
    log('update smoke: the installer could not be started');
    app.exit(1);
    return;
  }
  const options = {
    type: 'warning' as const, title: 'Foundry', message: 'The update could not be installed.',
    detail: `Foundry keeps running. Details are in ${logFile}. You can download the new version from the Releases page.`,
    buttons: ['OK'], noLink: true,
  };
  void (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
}

function setupUpdates(): Updates {
  const feedUrl = feedOverride(process.env);
  if (process.env.FOUNDRY_UPDATE_FEED && !feedUrl) {
    log('FOUNDRY_UPDATE_FEED ignored: it is honoured only for the self-test (FOUNDRY_SMOKE=1) and a loopback http URL');
  }
  return createUpdates({
    log,
    currentVersion: app.getVersion(),
    settingsFile: updateSettingsFile,
    window: () => win,
    // Only the installed app updates itself: never a development run, never the ordinary self-test.
    enabled: app.isPackaged && (UPDATE_SMOKE || (!SMOKE && process.platform === 'win32')),
    feedUrl,
    workInProgress: () => {
      if (!current) return null;
      let count = 0;
      try {
        count = current.inProgress();
      } catch { /* closing */ }
      return { count, name: current.name, demo: current.kind === 'demo' };
    },
    prepareToQuit: prepareToQuitForUpdate,
    installFailed: updateInstallFailed,
    quit: () => {
      closeAllowed = true;
      app.quit();
    },
    changed: () => {
      buildMenu();
      if (win && !win.isDestroyed()) win.webContents.send('update:changed');
    },
  });
}

function rememberFactory(factory: RunningFactory): void {
  if (factory.kind !== 'repo') return;
  const entry = { path: factory.repo, name: factory.name, openedAt: Date.now() };
  saveRecents(recentsFile, withRecent(loadRecents(recentsFile), entry, samePath));
}

type OpenResult = { ok: true } | { ok: false; error: string };

/** Runs one "open something" request at a time and turns failures into a message for the launcher. */
async function opening(what: string, open: () => Promise<RunningFactory>): Promise<OpenResult> {
  if (transition) return { ok: false, error: 'Foundry is still busy with the previous request.' };
  transition = true;
  try {
    await stopCurrent();
    const factory = await open();
    rememberFactory(factory);
    await showFactory(factory);
    return { ok: true };
  } catch (err) {
    log(`${what} failed: ${errorText(err)}`);
    return { ok: false, error: errorText(err) };
  } finally {
    transition = false;
  }
}

async function chooseFolder(): Promise<string | null> {
  const options = {
    title: 'Open a repository',
    buttonLabel: 'Open',
    properties: ['openDirectory' as const],
  };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
}

/** File > Open Repository: pick a folder, go to the launcher, and let it take over from there. */
async function openRepositoryFromMenu(): Promise<void> {
  if (!win || transition) return;
  const folder = await chooseFolder();
  if (folder === null) return;
  const inspection = await inspectRepo(folder);
  if (current) {
    pendingInspection = inspection;
    if (!(await closeFactory())) pendingInspection = null;   // the launcher picks it up when it loads
    return;
  }
  pendingInspection = inspection;
  win.webContents.send('launcher:refresh');
}

// -------------------------------------------------------------------- menu

function updateMenu(): MenuItemConstructorOptions[] {
  const u = updates;
  if (!u) return [];
  const status = u.status();
  const items: MenuItemConstructorOptions[] = [];
  if (status.phase === 'ready' && status.version) {
    items.push({ label: `&Restart to Update to ${status.version}…`, click: () => { void u.restart(); } });
  }
  items.push({ label: 'Check for &Updates…', click: () => { void u.checkManually(); } });
  if (u.enabled) {
    items.push({
      label: 'Download Updates &Automatically', type: 'checkbox', checked: u.settings().autoDownload,
      click: (item) => { u.setAutoDownload(item.checked); },
    });
  }
  return items;
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: '&File',
      submenu: [
        { label: '&Open Repository…', accelerator: 'CmdOrCtrl+O', click: () => { void openRepositoryFromMenu(); } },
        { label: '&Close Factory', accelerator: 'CmdOrCtrl+W', enabled: current !== null, click: () => { void closeFactory(); } },
        { type: 'separator' },
        { label: '&Quit', accelerator: 'CmdOrCtrl+Q', click: () => { void quitApp(); } },
      ],
    },
    {
      label: '&View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: '&Help',
      submenu: [
        ...updateMenu(),
        { type: 'separator' },
        { label: 'Foundry on &GitHub', click: () => { void shell.openExternal(EXTERNAL_LINKS.repo); } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --------------------------------------------------------------------- IPC

/** True when the message comes from the top frame of our window showing the launcher page. */
function fromLauncher(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return win !== null && event.sender === win.webContents && frame !== null && frame === win.webContents.mainFrame
    && sameFileUrl(frame.url, launcherUrl);
}

function fromFactory(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  if (win === null || current === null || event.sender !== win.webContents || frame === null
    || frame !== win.webContents.mainFrame) return false;
  try {
    return new URL(frame.url).origin === current.origin;
  } catch {
    return false;
  }
}

function handle(
  channel: string,
  allowed: (event: IpcMainInvokeEvent) => boolean,
  handler: (...args: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!allowed(event)) {
      log(`refused ${channel} from ${event.senderFrame?.url ?? 'an unknown frame'}`);
      throw new Error('not allowed');
    }
    try {
      return await handler(...args);
    } catch (err) {
      if (!(err instanceof IpcArgumentError)) log(`${channel} failed: ${errorText(err)}`);
      throw new Error(err instanceof IpcArgumentError ? `invalid argument: ${err.message}` : errorText(err));
    }
  });
}

function registerIpc(): void {
  handle('launcher:state', fromLauncher, async (...args) => {
    noArgs(args);
    const prereqs = await checkPrereqs();
    const recents = loadRecents(recentsFile).map((r) => {
      let exists = false;
      try {
        exists = statSync(r.path).isDirectory();
      } catch { /* gone */ }
      return { ...r, exists };
    });
    const pending = pendingInspection;
    pendingInspection = null;
    return { version: app.getVersion(), platform: process.platform, prereqs, recents, pending };
  });

  handle('launcher:start-demo', fromLauncher, (...args) => {
    noArgs(args);
    return opening('demo', () => startDemo(webDir, log));
  });

  handle('launcher:choose-repo', fromLauncher, async (...args) => {
    noArgs(args);
    const folder = await chooseFolder();
    return folder === null ? null : inspectRepo(folder);
  });

  handle('launcher:inspect', fromLauncher, (path) => inspectRepo(repoPathArg(path)));

  handle('launcher:open', fromLauncher, async (path, options) => {
    const folder = repoPathArg(path);
    const { init, trust } = openOptionsArg(options);
    // Decided on what is on disk now, not on what the page was shown earlier.
    const found = await inspectRepo(folder);
    if (found.status === 'problem' || found.root === null) {
      return { ok: false, error: found.problem ?? 'This folder cannot be opened.' };
    }
    if (found.status === 'needs-init' && !init) {
      return { ok: false, error: 'This repository has no factory yet.' };
    }
    // Settings this app did not write (or that changed since) run only after the user saw their commands.
    if (found.trust !== null && trust !== found.configHash) {
      return { ok: false, error: 'The commands of this factory have to be confirmed before it is opened.' };
    }
    const root = found.root;
    return opening(`open ${root}`, async () => {
      let hash = found.configHash;
      if (found.status === 'needs-init') {
        await initRepo(root);
        hash = configHash(root);
        log(`initialised a factory in ${root}`);
      }
      if (hash === null) throw new Error('This folder cannot be opened.');
      const factory = await openFactory(root, webDir, hash);
      rememberTrust(root, hash);
      return factory;
    });
  });

  handle('launcher:remove-recent', fromLauncher, (path) => {
    const folder = repoPathArg(path);
    saveRecents(recentsFile, withoutRecent(loadRecents(recentsFile), folder, samePath));
    return true;
  });

  handle('launcher:open-link', fromLauncher, async (name) => {
    await shell.openExternal(EXTERNAL_LINKS[externalLinkArg(name)]);
    return true;
  });

  // The update notice, shown on the launcher and on a factory's dashboard.
  const fromWindow = (event: IpcMainInvokeEvent): boolean => fromLauncher(event) || fromFactory(event);
  handle('update:state', fromWindow, (...args) => {
    noArgs(args);
    return updates?.notice() ?? null;
  });
  handle('update:restart', fromWindow, async (...args) => {
    noArgs(args);
    await updates?.restart();
    return true;
  });
  handle('update:download', fromWindow, async (...args) => {
    noArgs(args);
    await updates?.download();
    return true;
  });
  handle('update:later', fromWindow, (...args) => {
    noArgs(args);
    updates?.later();
    return true;
  });

  handle('factory:close', fromFactory, (...args) => {
    noArgs(args);
    return closeFactory();
  });
}

// --------------------------------------------------------------- lifecycle

function fatal(err: unknown): void {
  const text = err instanceof Error ? err.stack ?? err.message : String(err);
  log(`fatal: ${text}`);
  if (SMOKE) {
    try {
      const file = process.env.FOUNDRY_SMOKE_RESULT || join(userData, 'smoke-result.json');
      if (!existsSync(file)) writeFileSync(file, `${JSON.stringify({ ok: false, error: `uncaught error: ${text}` }, null, 2)}\n`);
    } catch { /* nothing more to do */ }
    app.exit(1);
    return;
  }
  dialog.showErrorBox('Foundry ran into a problem', `${errorText(err)}\n\nDetails are in ${logFile}`);
}

process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

if (!app.requestSingleInstanceLock()) {
  // Foundry is already running: its window comes to the front instead (see 'second-instance').
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.on('window-all-closed', () => { app.quit(); });

  // Quit requested by the system (or a role): the window's close handler stops the factory first.
  app.on('before-quit', (event) => {
    // "Restart to update" has just started the installer: the quit waits until it is known to have started.
    if (updates?.holdQuit()) {
      event.preventDefault();
      return;
    }
    if (closeAllowed || !current) return;
    event.preventDefault();
    void quitApp();
  });

  void app.whenReady().then(async () => {
    log(`Foundry ${app.getVersion()} starting: electron ${process.versions.electron}, node ${process.versions.node}, ` +
      `chrome ${process.versions.chrome}, ${process.platform} ${process.arch}, packaged=${String(app.isPackaged)}, data in ${userData}`);
    // No page of this app needs a device or a notification permission.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => { callback(false); });
    session.defaultSession.setPermissionCheckHandler(() => false);
    // Chromium would otherwise download spelling dictionaries from a Google server.
    session.defaultSession.setSpellCheckerEnabled(false);
    session.defaultSession.setSpellCheckerLanguages([]);
    updates = setupUpdates();
    registerIpc();
    buildMenu();
    win = createWindow();
    await showLauncher();
    const resultFile = process.env.FOUNDRY_SMOKE_RESULT || join(userData, 'smoke-result.json');
    if (UPDATE_SMOKE) {
      // Exits by itself, or quits into the installer of the new version.
      const code = await runUpdateSmoke({ window: win, log, resultFile, recentsFile, userData, updates });
      if (code !== null) {
        closeAllowed = true;
        app.exit(code);
      }
    } else if (SMOKE) {
      const code = await runSmoke({
        window: win,
        log,
        resultFile,
        recentsFile,
        currentFactory: () => current,
        updates,
      });
      await stopCurrent();
      closeAllowed = true;
      app.exit(code);
    } else {
      updates.start();
    }
  });
}
