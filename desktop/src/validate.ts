// Checks for everything the renderer can send over IPC. The renderer is
// sandboxed, but its messages are still input: every handler validates its
// arguments here before touching the file system. Pure functions (no
// Electron), so the root test suite covers them.

import { isAbsolute, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

export class IpcArgumentError extends Error {}

const MAX_PATH_CHARS = 4096;

/** An absolute directory path as plain text: no NUL, bounded length. Returns it normalised. */
export function repoPathArg(value: unknown, isAbs: (p: string) => boolean = isAbsolute): string {
  if (typeof value !== 'string') throw new IpcArgumentError('path must be a string');
  if (!value || value.length > MAX_PATH_CHARS) throw new IpcArgumentError('path is empty or too long');
  if (value.includes('\0')) throw new IpcArgumentError('path contains a NUL character');
  if (!isAbs(value)) throw new IpcArgumentError('path must be absolute');
  return normalize(value);
}

/**
 * Options of "open": exactly `{ init?: boolean, trust?: string }`. `trust` is
 * the hash of the settings file whose commands the user was shown and accepted.
 */
export function openOptionsArg(value: unknown): { init: boolean; trust: string | null } {
  if (value === undefined || value === null) return { init: false, trust: null };
  if (typeof value !== 'object' || Array.isArray(value)) throw new IpcArgumentError('options must be an object');
  const keys = Object.keys(value);
  if (keys.some((k) => k !== 'init' && k !== 'trust')) throw new IpcArgumentError('unknown option');
  const { init, trust } = value as { init?: unknown; trust?: unknown };
  if (init !== undefined && typeof init !== 'boolean') throw new IpcArgumentError('init must be true or false');
  if (trust !== undefined && trust !== null && (typeof trust !== 'string' || !/^[0-9a-f]{64}$/.test(trust))) {
    throw new IpcArgumentError('trust must be a settings hash');
  }
  return { init: init === true, trust: typeof trust === 'string' ? trust : null };
}

/** The pages the app may open in the user's browser, by name: the renderer never supplies a URL. */
export const EXTERNAL_LINKS = {
  git: 'https://git-scm.com/download/win',
  claude: 'https://claude.com/claude-code',
  repo: 'https://github.com/bikkulas/factsoft',
  releases: 'https://github.com/bikkulas/factsoft/releases',
} as const;

export type ExternalLink = keyof typeof EXTERNAL_LINKS;

export function externalLinkArg(value: unknown): ExternalLink {
  if (typeof value !== 'string' || !Object.hasOwn(EXTERNAL_LINKS, value)) {
    throw new IpcArgumentError('unknown link');
  }
  return value as ExternalLink;
}

/** Handlers that take nothing must be sent nothing. */
export function noArgs(args: unknown[]): void {
  if (args.some((a) => a !== undefined)) throw new IpcArgumentError('this call takes no arguments');
}

/**
 * True when two file: URLs name the same file. Compared as paths, not as
 * text: the URL a page reports can spell the same path differently from the
 * one built here (percent-encoding; drive-letter and name case on Windows).
 */
export function sameFileUrl(a: string, b: string, caseInsensitive: boolean = process.platform === 'win32'): boolean {
  try {
    const pa = fileURLToPath(a.split(/[?#]/)[0]);
    const pb = fileURLToPath(b.split(/[?#]/)[0]);
    return caseInsensitive ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
  } catch {
    return false;
  }
}

/**
 * Where a window may navigate: the launcher page, or the origin of the
 * factory that is open right now. Everything else is refused (and, when it is
 * a web link, handed to the default browser by the caller).
 */
export function navigationAllowed(target: string, launcherUrl: string, factoryOrigin: string | null): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.protocol === 'file:') return sameFileUrl(url.href, launcherUrl);
  return factoryOrigin !== null && url.protocol === 'http:' && url.origin === factoryOrigin;
}

/** True for links that may be handed to the operating system's browser. */
export function isWebLink(target: string): boolean {
  try {
    const { protocol } = new URL(target);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}
