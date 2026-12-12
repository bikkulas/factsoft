// Automatic updates (electron-updater, NSIS). The installed Windows app asks
// the public GitHub Releases of the repository for a newer version 10 s after
// launch and every 6 hours (Help > Check for Updates… asks at once), downloads
// it in the background, and tells the window, which shows a small notice:
// "Foundry X.Y.Z is ready — Restart to update / Later". "Later" installs it
// when the app quits. Automatic checks never show a dialog: what goes wrong is
// written to main.log only (while the repository is private, GitHub answers
// 404, and the app must simply carry on). A development (unpackaged) run never
// checks.

import { existsSync } from 'node:fs';
import { dialog, shell } from 'electron';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import electronUpdater from 'electron-updater';
import type { AppUpdater, ProgressInfo, UpdateInfo } from 'electron-updater';
import {
  CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS, INSTALL_SETTLE_MS, UPDATE_FEED, createInstallGate, describeUpdateError,
  loadUpdateSettings, saveUpdateSettings,
} from './update-policy.ts';
import type { UpdateSettings } from './update-policy.ts';
import { EXTERNAL_LINKS } from './validate.ts';

export type UpdatePhase = 'disabled' | 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'error';

export interface UpdateStatus {
  phase: UpdatePhase;
  current: string;
  /** The version found (available, downloading, ready). */
  version: string | null;
  percent: number | null;
  /** The last error, in plain words (the full text is in main.log). */
  error: string | null;
  /** The user chose "Later" for this version. */
  dismissed: boolean;
  /** How many dialogs this module showed (the self-test checks automatic checks show none). */
  dialogs: number;
}

/** What the window's notice shows; null = no notice. */
export interface UpdateNotice {
  kind: 'ready' | 'available';
  version: string;
  /** Work in progress that a restart would stop, in words, or null. */
  busy: string | null;
}

export interface WorkInProgress { count: number; name: string; demo: boolean }

/**
 * What "Restart to update" did: 'installing' = the installer was started and the app quits;
 * 'busy' = a factory is being opened or closed, try again in a moment; 'declined' = the user
 * kept the running orders; 'failed' = the installer could not be started (the app stays open).
 */
export type RestartOutcome = 'installing' | 'not-ready' | 'simulated' | 'busy' | 'declined' | 'failed';

export interface UpdatesOptions {
  log: (message: string) => void;
  currentVersion: string;
  settingsFile: string;
  window: () => BrowserWindow | null;
  /** False in development runs and in the ordinary self-test: nothing is ever checked. */
  enabled: boolean;
  /** A loopback feed for the update self-test (see update-policy.ts feedOverride), or null for GitHub. */
  feedUrl: string | null;
  workInProgress: () => WorkInProgress | null;
  /**
   * Asks about work in progress and stops the factory. 'declined' when the user chose to keep it
   * running, 'busy' when a factory is being opened or closed right now.
   */
  prepareToQuit: () => Promise<'ok' | 'declined' | 'busy'>;
  /** The installer could not be started after prepareToQuit: the app stays open. */
  installFailed: () => void;
  /** Quits the app (after the installer has started). */
  quit: () => void;
  /** The status changed (menu and window notice are refreshed). */
  changed: () => void;
}

export interface Updates {
  enabled: boolean;
  start(): void;
  /** The check the timer runs: quiet, errors go to the log only. */
  checkAutomatically(): Promise<void>;
  /** Help > Check for Updates…: says what it found. */
  checkManually(): Promise<void>;
  download(): Promise<void>;
  /** "Restart to update": asks about running orders, stops the factory, installs and starts the new version. */
  restart(): Promise<RestartOutcome>;
  later(): void;
  /** before-quit: true while the installer is being started (the quit waits; see InstallGate). */
  holdQuit(): boolean;
  status(): UpdateStatus;
  notice(): UpdateNotice | null;
  settings(): UpdateSettings;
  setAutoDownload(on: boolean): void;
  /** Self-test of the notice only: pretends a version was downloaded. Restart then does nothing. */
  simulateReady(version: string): void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function busyText(work: WorkInProgress | null): string | null {
  if (!work || work.count === 0) return null;
  const orders = work.count === 1 ? '1 work order is' : `${work.count} work orders are`;
  return work.demo
    ? `${orders} running in the demo. Restarting stops the demo.`
    : `${orders} running in "${work.name}". Restarting stops them; they continue from the same station after the update.`;
}

export function createUpdates(opts: UpdatesOptions): Updates {
  const { log } = opts;
  let settings = loadUpdateSettings(opts.settingsFile);
  const state: UpdateStatus = {
    phase: opts.enabled ? 'idle' : 'disabled',
    current: opts.currentVersion,
    version: null,
    percent: null,
    error: null,
    dismissed: false,
    dialogs: 0,
  };
  let simulated = false;
  let installing = false;
  let lastLoggedPercent = -1;
  let updater: AppUpdater | null = null;
  const gate = createInstallGate({
    settleMs: INSTALL_SETTLE_MS,
    quit: () => {
      log('updater: the installer started; quitting');
      opts.quit();
    },
  });

  const set = (patch: Partial<UpdateStatus>): void => {
    Object.assign(state, patch);
    opts.changed();
  };

  async function ask(options: MessageBoxOptions): Promise<number> {
    state.dialogs++;
    const w = opts.window();
    const result = w ? await dialog.showMessageBox(w, options) : await dialog.showMessageBox(options);
    return result.response;
  }

  function getUpdater(): AppUpdater {
    if (updater) return updater;
    const u = electronUpdater.autoUpdater;
    // A failed request comes with a stack trace and the response headers: the first lines are enough.
    const brief = (m: unknown): string => String(m instanceof Error ? m.message : m).split('\n').slice(0, 3).join(' | ');
    u.logger = {
      info: (m?: unknown) => { log(`updater: ${brief(m)}`); },
      warn: (m?: unknown) => { log(`updater warning: ${brief(m)}`); },
      error: (m?: unknown) => { log(`updater error: ${brief(m)}`); },
      debug: () => { /* too chatty for main.log */ },
    };
    // Downloads are started here (or not), so a failure never ends up as an unhandled rejection.
    u.autoDownload = false;
    u.autoInstallOnAppQuit = true;     // "Later": installed silently when the app quits
    u.autoRunAppAfterInstall = true;
    u.allowPrerelease = settings.allowPrerelease;
    u.allowDowngrade = settings.allowDowngrade;
    u.fullChangelog = false;
    // No token, no signer requirement: the installer is not code-signed, so app-update.yml carries no
    // publisherName and electron-updater skips the Authenticode check. What protects the download is the
    // sha512 that latest.yml lists for it, fetched over HTTPS from GitHub.
    if (opts.feedUrl) {
      log(`updater: test feed ${opts.feedUrl} (FOUNDRY_SMOKE=1)`);
      u.setFeedURL({ provider: 'generic', url: opts.feedUrl });
    } else {
      u.setFeedURL({ ...UPDATE_FEED });
    }
    u.on('checking-for-update', () => { set({ phase: 'checking', error: null }); });
    u.on('update-not-available', (info: UpdateInfo) => {
      log(`updater: up to date (${opts.currentVersion}; the feed offers ${info.version})`);
      set({ phase: 'none' });
    });
    u.on('update-available', (info: UpdateInfo) => {
      log(`updater: Foundry ${info.version} is available (installed: ${opts.currentVersion})`);
      const sameVersion = state.version === info.version;
      set({ phase: 'available', version: info.version, percent: null, dismissed: sameVersion && state.dismissed });
      if (settings.autoDownload) void download();
    });
    u.on('download-progress', (p: ProgressInfo) => {
      const percent = Math.floor(p.percent);
      if (percent >= lastLoggedPercent + 25) {
        lastLoggedPercent = percent;
        log(`updater: downloading ${percent}% of ${Math.round(p.total / 1024 / 1024)} MB`);
      }
      state.percent = percent;
    });
    u.on('update-downloaded', (info: UpdateInfo) => {
      log(`updater: Foundry ${info.version} downloaded and verified; it installs on restart or when Foundry quits`);
      set({ phase: 'ready', version: info.version, percent: 100 });
    });
    u.on('error', (err: Error) => {
      log(`updater: ${errorText(err).split('\n').slice(0, 3).join(' | ')}`);
      if (installing) {
        installing = false;
        // During the attempt the quit is held, so the app stays open and can say so.
        if (gate.failed()) opts.installFailed();
      }
      if (state.phase !== 'ready') set({ phase: 'error', error: describeUpdateError(err) });
    });
    updater = u;
    return u;
  }

  async function check(): Promise<boolean> {
    if (!opts.enabled) return false;
    if (state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'ready' || installing) return true;
    try {
      const result = await getUpdater().checkForUpdates();
      if (result === null) {
        log('updater: this copy of Foundry cannot update itself');
        set({ phase: 'disabled' });
      }
      return true;
    } catch {
      return false;   // already logged by the 'error' listener; the phase says 'error'
    }
  }

  async function download(): Promise<void> {
    if (!opts.enabled || state.phase !== 'available') return;
    lastLoggedPercent = -1;
    set({ phase: 'downloading', percent: 0 });
    try {
      await getUpdater().downloadUpdate();
    } catch { /* logged by the 'error' listener */ }
  }

  async function checkAutomatically(): Promise<void> {
    await check();
  }

  async function readyPrompt(): Promise<void> {
    const busy = busyText(opts.workInProgress());
    const choice = await ask({
      type: 'info',
      title: 'Foundry',
      message: `Foundry ${state.version ?? ''} is ready to install.`,
      detail: `Restart now to update${busy ? ` (${busy})` : ''}, or it installs the next time you quit Foundry.`,
      buttons: ['Restart to update', 'Later'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (choice === 0) await restart();
  }

  async function checkManually(): Promise<void> {
    if (!opts.enabled) {
      await ask({
        type: 'info', title: 'Foundry', message: 'This copy of Foundry does not update itself.',
        detail: 'Updates are installed by the Windows app from the Releases page on GitHub. A development build never checks.',
        buttons: ['OK'], noLink: true,
      });
      return;
    }
    if (state.phase === 'ready') {
      await readyPrompt();
      return;
    }
    if (state.phase === 'downloading' || state.phase === 'checking') {
      await ask({
        type: 'info', title: 'Foundry',
        message: state.phase === 'checking' ? 'Foundry is checking for updates.' : `Foundry ${state.version ?? ''} is being downloaded.`,
        detail: 'Foundry tells you when the new version is ready to install.', buttons: ['OK'], noLink: true,
      });
      return;
    }
    await check();
    // The status after the check says what happened (the listeners set it).
    const after: UpdateStatus = { ...state };
    if (after.phase === 'none') {
      await ask({
        type: 'info', title: 'Foundry', message: 'You’re up to date.',
        detail: `Foundry ${opts.currentVersion} is the newest version.`, buttons: ['OK'], noLink: true,
      });
    } else if (after.phase === 'downloading') {
      await ask({
        type: 'info', title: 'Foundry', message: `Foundry ${after.version ?? ''} is available.`,
        detail: 'It is being downloaded in the background. Foundry tells you when it is ready to install.',
        buttons: ['OK'], noLink: true,
      });
    } else if (after.phase === 'available') {
      const choice = await ask({
        type: 'info', title: 'Foundry', message: `Foundry ${after.version ?? ''} is available.`,
        detail: `You have ${opts.currentVersion}. Download it now? It is installed when you restart or quit Foundry.`,
        buttons: ['Download', 'Not now'], defaultId: 0, cancelId: 1, noLink: true,
      });
      if (choice === 0) await download();
    } else if (after.phase === 'ready') {
      await readyPrompt();
    } else if (after.phase === 'error') {
      const choice = await ask({
        type: 'warning', title: 'Foundry', message: 'Foundry could not check for updates.',
        detail: `${after.error ?? ''}\n\nYou can always download the newest version from the Releases page.`,
        buttons: ['OK', 'Open the Releases page'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (choice === 1) void shell.openExternal(EXTERNAL_LINKS.releases);
    } else if (after.phase === 'disabled') {
      await ask({
        type: 'info', title: 'Foundry', message: 'This copy of Foundry does not update itself.',
        detail: 'Download new versions from the Releases page on GitHub.', buttons: ['OK'], noLink: true,
      });
    }
  }

  async function restart(): Promise<RestartOutcome> {
    if (state.phase !== 'ready' || installing) return 'not-ready';
    if (simulated) {
      log('updater: restart requested for a simulated update (self-test): nothing to install');
      return 'simulated';
    }
    const u = getUpdater();
    // electron-updater would quit first and report a missing installer only afterwards.
    const installer = (u as unknown as { installerPath?: string | null }).installerPath ?? null;
    if (!installer || !existsSync(installer)) {
      log(`updater: the downloaded installer is gone (${installer ?? 'no path'}); nothing was installed`);
      opts.installFailed();
      return 'failed';
    }
    const prepared = await opts.prepareToQuit();
    if (prepared === 'busy') {
      log('updater: "Restart to update" postponed: a factory is being opened or closed');
      await ask({
        type: 'info', title: 'Foundry', message: 'Foundry is still opening or closing a factory.',
        detail: 'Try "Restart to update" again in a moment.', buttons: ['OK'], noLink: true,
      });
      return 'busy';
    }
    if (prepared === 'declined') {
      log('updater: "Restart to update" declined: the work in progress keeps running');
      return 'declined';
    }
    log(`updater: restarting to install Foundry ${state.version ?? '?'}`);
    installing = true;
    gate.begin();
    // Silent install (the one-click installer shows no window), then the new version starts.
    // The quit it asks for is held by the gate until the installer has had time to fail.
    u.quitAndInstall(true, true);
    return installing ? 'installing' : 'failed';
  }

  function later(): void {
    if (state.phase !== 'ready' && state.phase !== 'available') return;
    log(`updater: "Later" for Foundry ${state.version ?? '?'}${state.phase === 'ready' ? ' (installs when Foundry quits)' : ''}`);
    set({ dismissed: true });
  }

  function notice(): UpdateNotice | null {
    if (state.dismissed || !state.version) return null;
    if (state.phase === 'ready') return { kind: 'ready', version: state.version, busy: busyText(opts.workInProgress()) };
    if (state.phase === 'available' && !settings.autoDownload) return { kind: 'available', version: state.version, busy: null };
    return null;
  }

  let started = false;
  function start(): void {
    if (!opts.enabled || started) return;
    started = true;
    setTimeout(() => { void checkAutomatically(); }, FIRST_CHECK_DELAY_MS);
    setInterval(() => { void checkAutomatically(); }, CHECK_INTERVAL_MS);
  }

  function setAutoDownload(on: boolean): void {
    settings = { ...settings, autoDownload: on };
    saveUpdateSettings(opts.settingsFile, settings);
    log(`updater: automatic downloads ${on ? 'on' : 'off'}`);
    opts.changed();
    if (on && state.phase === 'available') void download();
  }

  return {
    enabled: opts.enabled,
    start,
    checkAutomatically,
    checkManually,
    download,
    restart,
    later,
    holdQuit: () => gate.holdQuit(),
    status: () => ({ ...state }),
    notice,
    settings: () => ({ ...settings }),
    setAutoDownload,
    simulateReady(version: string): void {
      simulated = true;
      set({ phase: 'ready', version, dismissed: false });
    },
  };
}
