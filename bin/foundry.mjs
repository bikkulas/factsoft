#!/usr/bin/env node
// Shim: runs the TypeScript CLI directly under Node (type stripping).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`foundry needs Node >= 22.18 (this is ${process.versions.node})\n`);
  process.exit(1);
}

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// A parent that talks to this process over IPC (a desktop app asking for a
// graceful "shutdown") is really talking to the CLI: pass the channel on.
const hasIpc = typeof process.send === 'function';
const child = spawn(process.execPath, ['--no-warnings', cli, ...process.argv.slice(2)], {
  stdio: hasIpc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
});
if (hasIpc) {
  process.on('message', (message) => { if (child.connected) child.send(message); });
  process.on('disconnect', () => { if (child.connected) child.disconnect(); });
  child.on('message', (message) => { if (process.connected) process.send(message); });
}

// POSIX: Ctrl+C reaches the child through the terminal's process group;
// signals sent to this pid alone are passed on. Windows: Ctrl+C, Ctrl+Break
// and closing the console reach every process attached to the console, and
// "forwarding" would terminate the child outright (there are no signals to
// deliver), so the shim only has to stay alive. Either way the child decides
// when to exit.
const windows = process.platform === 'win32';
for (const signal of windows ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (!windows && child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}
child.on('error', (err) => {
  process.stderr.write(`foundry: cannot start node: ${err.message}\n`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : code ?? 0);
});
