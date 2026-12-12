// Release workflow step (Windows only): runs the NSIS installer the way a
// user's double-click does, minus the window (/S), and checks what it left
// behind: the app in the user's profile (no administrator rights involved),
// the Start-menu and desktop shortcuts, the uninstaller. Prints the path of
// the installed Foundry.exe and writes it to $GITHUB_OUTPUT as `exe`.
//   node scripts/install-check.mjs <Foundry-Setup-x.y.z.exe>
// Failures are reported as "::error::" annotations.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

function fail(message) {
  const data = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  process.stdout.write(`::error title=Foundry installer check::${data}\n`);
  process.exit(1);
}

function warn(message) {
  process.stdout.write(`::warning title=Foundry installer check::${String(message).replace(/[\r\n]+/g, ' ')}\n`);
}

/** Files named `name` (case-insensitive) under `dir`, a few levels deep. */
function find(dir, name, depth = 3) {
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

if (process.platform !== 'win32') fail('the installer can only be checked on Windows');
const installer = resolve(process.argv[2] ?? '');
if (!process.argv[2] || !existsSync(installer)) fail(`installer not found: ${process.argv[2] ?? '(no path given)'}`);
process.stdout.write(`Installer: ${installer} (${(statSync(installer).size / 1024 / 1024).toFixed(1)} MB)\n`);

const local = process.env.LOCALAPPDATA;
const roaming = process.env.APPDATA;
const home = process.env.USERPROFILE;
if (!local || !roaming || !home) fail('LOCALAPPDATA, APPDATA or USERPROFILE is not set');

const run = spawnSync(installer, ['/S'], { stdio: 'inherit', timeout: 10 * 60 * 1000, windowsHide: true });
if (run.error) fail(`the installer could not be run: ${run.error.message}`);
if (run.status !== 0) fail(`the installer exited with code ${String(run.status)}${run.signal ? ` (signal ${run.signal})` : ''}`);

// A per-user install goes under %LOCALAPPDATA%\Programs; the installer may still be finishing for a moment.
const programs = join(local, 'Programs');
let exe = null;
for (let attempt = 0; attempt < 60 && !exe; attempt++) {
  exe = find(programs, 'Foundry.exe', 1)[0] ?? null;
  if (!exe) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}
if (!exe) {
  let seen = [];
  try { seen = readdirSync(programs); } catch { /* missing */ }
  fail(`the installer finished but Foundry.exe is not under ${programs} (found: ${seen.join(', ') || 'nothing'})`);
}
process.stdout.write(`Installed app: ${exe}\n`);

const startMenu = find(join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), 'Foundry.lnk');
if (startMenu.length) process.stdout.write(`Start-menu shortcut: ${startMenu[0]}\n`);
else fail('the installer did not create a Start-menu shortcut (Foundry.lnk)');

const desktop = [join(home, 'Desktop'), join(home, 'OneDrive', 'Desktop')].flatMap((dir) => find(dir, 'Foundry.lnk', 0));
if (desktop.length) process.stdout.write(`Desktop shortcut: ${desktop[0]}\n`);
else warn(`no Foundry.lnk on the desktop (looked in ${join(home, 'Desktop')})`);

const uninstaller = find(join(exe, '..'), 'Uninstall Foundry.exe', 0);
if (uninstaller.length) process.stdout.write(`Uninstaller: ${uninstaller[0]}\n`);
else warn(`no "Uninstall Foundry.exe" next to ${exe}`);

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `exe=${exe}\n`);
