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
const child = spawn(process.execPath, ['--no-warnings', cli, ...process.argv.slice(2)], { stdio: 'inherit' });

// Ctrl+C reaches the child through the terminal's process group; signals sent
// to this pid alone are passed on. Either way the child decides when to exit.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}
child.on('error', (err) => {
  process.stderr.write(`foundry: cannot start node: ${err.message}\n`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  process.exit(signal ? 1 : code ?? 0);
});
