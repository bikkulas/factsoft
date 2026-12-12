// Builds the desktop app's JavaScript into build/: the main process (the
// Foundry core from ../src and electron-updater bundled in, as plain JS — the
// packaged app does not rely on Node's TypeScript type stripping or on
// node_modules) and the preload script.

import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build');
rmSync(out, { recursive: true, force: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  external: ['electron'],
  logLevel: 'info',
  legalComments: 'none',
  absWorkingDir: root,
};

// ES module, like the core it bundles (which uses import.meta and dynamic import()).
// electron-updater, bundled in too, is CommonJS and calls require() for Node's
// own modules and for electron: an ES module has no require, so it gets one.
await build({
  ...common,
  entryPoints: ['src/main.ts'],
  outfile: join(out, 'main.mjs'),
  format: 'esm',
  banner: { js: "import { createRequire as __foundryCreateRequire } from 'node:module'; const require = __foundryCreateRequire(import.meta.url);" },
});
// A sandboxed preload script must be a single CommonJS file.
await build({ ...common, entryPoints: ['src/preload.ts'], outfile: join(out, 'preload.cjs'), format: 'cjs', platform: 'browser' });
