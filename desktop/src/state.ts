// What the app remembers between launches, as small JSON files in Electron's
// userData directory: the recent factories and the window's size and place.
// A missing or damaged file is the same as an empty one.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Recent { path: string; name: string; openedAt: number }
export interface WindowState { x?: number; y?: number; width: number; height: number; maximized: boolean }
export interface Rect { x: number; y: number; width: number; height: number }

/** A factory settings file (by content hash) the user agreed to run, for one repository. */
export interface Trusted { path: string; hash: string }

export const MAX_RECENTS = 10;
export const MAX_TRUSTED = 200;
export const DEFAULT_WINDOW: WindowState = { width: 1280, height: 820, maximized: false };
const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(tmp, file);
  } catch { /* remembering is best effort: a read-only profile must not break the app */ }
}

function isRecent(v: unknown): v is Recent {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.path === 'string' && r.path.length > 0 && typeof r.name === 'string'
    && typeof r.openedAt === 'number' && Number.isFinite(r.openedAt);
}

export function loadRecents(file: string): Recent[] {
  const data = readJson(file);
  return Array.isArray(data) ? data.filter(isRecent).slice(0, MAX_RECENTS) : [];
}

/** Puts `entry` first, dropping an older entry for the same path (`same` compares two paths). */
export function withRecent(list: Recent[], entry: Recent, same: (a: string, b: string) => boolean): Recent[] {
  return [entry, ...list.filter((r) => !same(r.path, entry.path))].slice(0, MAX_RECENTS);
}

export function withoutRecent(list: Recent[], path: string, same: (a: string, b: string) => boolean): Recent[] {
  return list.filter((r) => !same(r.path, path));
}

export function saveRecents(file: string, list: Recent[]): void {
  writeJson(file, list.slice(0, MAX_RECENTS));
}

function isTrustedEntry(v: unknown): v is Trusted {
  if (typeof v !== 'object' || v === null) return false;
  const t = v as Record<string, unknown>;
  return typeof t.path === 'string' && t.path.length > 0 && typeof t.hash === 'string' && /^[0-9a-f]{64}$/.test(t.hash);
}

export function loadTrusted(file: string): Trusted[] {
  const data = readJson(file);
  return Array.isArray(data) ? data.filter(isTrustedEntry).slice(0, MAX_TRUSTED) : [];
}

/** True when exactly this settings file was confirmed for this repository (`same` compares two paths). */
export function isTrusted(list: Trusted[], path: string, hash: string, same: (a: string, b: string) => boolean): boolean {
  return list.some((t) => t.hash === hash && same(t.path, path));
}

/** Records `entry`, replacing what was confirmed for the same repository before. */
export function withTrusted(list: Trusted[], entry: Trusted, same: (a: string, b: string) => boolean): Trusted[] {
  return [entry, ...list.filter((t) => !same(t.path, entry.path))].slice(0, MAX_TRUSTED);
}

export function saveTrusted(file: string, list: Trusted[]): void {
  writeJson(file, list.slice(0, MAX_TRUSTED));
}

/**
 * The saved window state, made safe for the screens that exist now: sizes are
 * clamped, and a position is kept only while enough of the window would be
 * visible on some display (a second monitor may have been unplugged).
 */
export function loadWindowState(file: string, displays: Rect[]): WindowState {
  const data = readJson(file);
  if (typeof data !== 'object' || data === null) return { ...DEFAULT_WINDOW };
  const d = data as Record<string, unknown>;
  const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined);
  const width = Math.max(MIN_WIDTH, Math.min(int(d.width) ?? DEFAULT_WINDOW.width, 10_000));
  const height = Math.max(MIN_HEIGHT, Math.min(int(d.height) ?? DEFAULT_WINDOW.height, 10_000));
  const state: WindowState = { width, height, maximized: d.maximized === true };
  const x = int(d.x);
  const y = int(d.y);
  if (x !== undefined && y !== undefined) {
    const visible = displays.some((s) => {
      const overlapX = Math.min(x + width, s.x + s.width) - Math.max(x, s.x);
      const overlapY = Math.min(y + height, s.y + s.height) - Math.max(y, s.y);
      // The title bar has to be reachable: 100 px of width, and the top edge on screen.
      return overlapX >= 100 && overlapY >= 50 && y >= s.y - 10;
    });
    if (visible) {
      state.x = x;
      state.y = y;
    }
  }
  return state;
}

export function saveWindowState(file: string, state: WindowState): void {
  writeJson(file, state);
}
