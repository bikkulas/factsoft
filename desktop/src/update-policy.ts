// The rules of the app's automatic updates that do not need Electron: when to
// check, the user's update preferences (a JSON file in userData), the test-only
// feed override, and how an updater error is put into plain words. Pure, so
// the root test suite covers it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The first automatic check, after launch. */
export const FIRST_CHECK_DELAY_MS = 10_000;
/** Automatic checks after that. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Where updates come from: the public GitHub Releases of the repository, no token. */
export const UPDATE_FEED = { provider: 'github', owner: 'bikkulas', repo: 'factsoft', releaseType: 'release' } as const;

export interface UpdateSettings {
  /** Download a new version in the background as soon as it is found (default on). */
  autoDownload: boolean;
  /** Offer pre-releases (default off). */
  allowPrerelease: boolean;
  /** Offer a version older than the installed one (default off). */
  allowDowngrade: boolean;
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = { autoDownload: true, allowPrerelease: false, allowDowngrade: false };

/** The saved preferences; a missing, damaged or partial file falls back to the defaults, key by key. */
export function loadUpdateSettings(file: string): UpdateSettings {
  let data: unknown = null;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* missing or damaged: defaults */ }
  const d = typeof data === 'object' && data !== null && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const flag = (key: keyof UpdateSettings): boolean => (typeof d[key] === 'boolean' ? d[key] as boolean : DEFAULT_UPDATE_SETTINGS[key]);
  return { autoDownload: flag('autoDownload'), allowPrerelease: flag('allowPrerelease'), allowDowngrade: flag('allowDowngrade') };
}

export function saveUpdateSettings(file: string, settings: UpdateSettings): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
    renameSync(tmp, file);
  } catch { /* best effort, like the app's other remembered state */ }
}

/**
 * The test-only update feed: FOUNDRY_UPDATE_FEED=http://127.0.0.1:<port>/ makes
 * the updater read a local folder instead of GitHub. Honoured only together
 * with FOUNDRY_SMOKE=1 (the self-test, which a user does not run), and only
 * for a loopback http URL: otherwise anyone who can set an environment variable
 * for the user could point the updater at a server of their own. (The sha512
 * check still applies, but against the hash that server publishes.) Returns
 * the URL to use, or null for the normal GitHub feed.
 */
export function feedOverride(env: Record<string, string | undefined>): string | null {
  const value = env.FOUNDRY_UPDATE_FEED;
  if (!value || env.FOUNDRY_SMOKE !== '1') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) return null;
  if (url.username || url.password) return null;
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

/** An updater error in words for the user. The full text goes to main.log. */
export function describeUpdateError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/\b404\b|not found/i.test(text)) {
    return 'No published update could be found on GitHub (it answered "not found"). Updates come from the public ' +
      'Releases page of the Foundry repository; while that page cannot be reached, download new versions from it by hand.';
  }
  if (/sha512 checksum mismatch|checksum/i.test(text)) {
    return 'The downloaded update did not match its published checksum and was thrown away. Nothing was installed.';
  }
  if (/net::ERR_|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|socket hang up|timeout/i.test(text)) {
    return 'Foundry could not reach GitHub to check for updates. Check the internet connection and try again.';
  }
  if (/\b(403|429)\b|rate limit/i.test(text)) {
    return 'GitHub refused the update check for now (too many requests). Try again later.';
  }
  const first = text.split('\n')[0].trim().slice(0, 200);
  return `Foundry could not check for updates: ${first || 'unknown error'}.`;
}

/** How long "Restart to update" holds the quit after starting the installer, so a failed start can still be reported. */
export const INSTALL_SETTLE_MS = 1500;

/**
 * The quit that follows "Restart to update". electron-updater starts the
 * installer without waiting for it and quits on the next turn of the event
 * loop; an installer that fails to start (removed or locked by an antivirus)
 * is reported only afterwards. The gate holds every quit while the installer
 * is starting; when the start did not fail within `settleMs` it quits for good,
 * and when it failed, the app keeps running (and says so) instead of
 * disappearing without an update.
 */
export interface InstallGate {
  /** quitAndInstall is about to be called. */
  begin(): void;
  /** The installer could not be started. True when this was during an install attempt (the app stays open). */
  failed(): boolean;
  /** A quit is requested (before-quit): true = prevent it, for now. */
  holdQuit(): boolean;
  /** 'idle' | 'starting' | 'failed' | 'quitting' */
  state(): 'idle' | 'starting' | 'failed' | 'quitting';
}

export function createInstallGate(opts: {
  settleMs: number;
  quit: () => void;
  setTimer?: (fn: () => void, ms: number) => void;
}): InstallGate {
  const setTimer = opts.setTimer ?? ((fn, ms) => { setTimeout(fn, ms); });
  let state: 'idle' | 'starting' | 'failed' | 'quitting' = 'idle';
  return {
    begin(): void {
      if (state === 'starting' || state === 'quitting') return;
      state = 'starting';
      setTimer(() => {
        if (state === 'starting') {
          state = 'quitting';
          opts.quit();
        } else if (state === 'failed') {
          state = 'idle';
        }
      }, opts.settleMs);
    },
    failed(): boolean {
      if (state !== 'starting') return false;
      state = 'failed';
      return true;
    },
    holdQuit: () => state === 'starting' || state === 'failed',
    state: () => state,
  };
}
