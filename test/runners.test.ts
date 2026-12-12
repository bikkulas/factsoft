import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { commandSpawn, samePath } from '../src/platform.ts';
import { claudeArgs, createRunner, runProcess, runShell, RunnerError } from '../src/runners.ts';
import type { RunnerRequest, StationKind } from '../src/types.ts';
import { cleanup, installProgram, isWindows, lf, nodeCmd, nodeScriptCmd, tmpRoot } from './helpers.ts';

let root = '';
let work = '';
let binDir = '';
let callLog = '';
let savedPath: string | undefined;

// A stand-in for the `claude` CLI: records how it was invoked, then replays a
// stream-json transcript chosen by FAKE_CLAUDE_MODE. The real CLI is never run.
// It is installed as `claude` on PATH: an sh launcher on POSIX, `claude.cmd`
// on Windows (the shape of the npm shim the real CLI has there).
const FAKE_CLAUDE = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', async () => {
  fs.writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
    args: process.argv.slice(2), stdin, cwd: process.cwd(),
    claudecode: process.env.CLAUDECODE ?? null,
  }));
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const init = { type: 'system', subtype: 'init', session_id: 's1', tools: ['Read'] };
  const assistant = (content, extra) => ({ type: 'assistant', message: { role: 'assistant', content }, ...extra });
  if (mode === 'ok') {
    emit(init);
    process.stdout.write('this line is not json\\n');
    emit(assistant([{ type: 'text', text: 'Looking at the code.\\n\\nSecond line.' }]));
    emit(assistant([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/slug.js' } }]));
    emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } });
    emit(assistant([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test\\nmore' } }]));
    emit(assistant([{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'All done.' }]));
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'Final answer \\u2713', total_cost_usd: 0.0421, num_turns: 3 });
  } else if (mode === 'chunked') {
    // one JSON line delivered in tiny pieces, splitting a multi-byte character
    const line = Buffer.from(JSON.stringify(assistant([{ type: 'text', text: 'h\\u00e9llo w\\u00f6rld \\u{1F3ED}' }])) + '\\n'
      + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'chunked \\u{1F3ED} ok', total_cost_usd: 1 }));
    for (let i = 0; i < line.length; i += 3) {
      process.stdout.write(line.subarray(i, i + 3));
      await new Promise((r) => setTimeout(r, 1));
    }
  } else if (mode === 'empty-result') {
    emit(assistant([{ type: 'text', text: 'subagent chatter' }], { parent_tool_use_id: 'toolu_1' }));
    emit(assistant([{ type: 'text', text: 'The answer is in the last message.' }]));
    emit({ type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0.5 });
  } else if (mode === 'is-error') {
    emit(init);
    emit({ type: 'result', subtype: 'success', is_error: true, result: 'Credit balance is too low', total_cost_usd: 0.01 });
    process.exitCode = 1;
  } else if (mode === 'max-turns') {
    emit({ type: 'result', subtype: 'error_max_turns', is_error: false, total_cost_usd: 0.2 });
  } else if (mode === 'crash') {
    emit(init);
    process.stderr.write('fatal: something exploded\\n');
    process.exitCode = 3;
  } else if (mode === 'no-result') {
    emit(assistant([{ type: 'text', text: 'I was cut off' }]));
  } else if (mode === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    fs.writeFileSync(process.env.FAKE_CLAUDE_PIDS, process.pid + ' ' + child.pid);
    emit(assistant([{ type: 'text', text: 'working…' }]));
    setInterval(() => {}, 1000);
  }
});
`;

// Copies stdin to stdout, then prints what the command runner put in the
// environment and the working directory; one progress line on stderr.
const ECHO_ENV = `
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const e = process.env;
  process.stdout.write(stdin + '|' + [e.FOUNDRY_ORDER, e.FOUNDRY_STATION, e.FOUNDRY_WRITES, process.cwd()].join('|') + '\\n');
  process.stderr.write('progress\\n');
});
`;

// A process tree: starts a child that shares its stdio, records both pids
// in the file named by argv[2], and never exits on its own.
const TREE = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
require('node:fs').writeFileSync(process.argv[2], process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`;

before(() => {
  root = tmpRoot('foundry-runners-');
  work = join(root, 'work');
  binDir = join(root, 'bin');
  callLog = join(root, 'claude-call.json');
  mkdirSync(work);
  mkdirSync(binDir);
  installProgram(binDir, 'claude', FAKE_CLAUDE);
  writeFileSync(join(root, 'echo-env.cjs'), ECHO_ENV);
  writeFileSync(join(root, 'tree.cjs'), TREE);
  savedPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
  process.env.FAKE_CLAUDE_LOG = callLog;
  process.env.FAKE_CLAUDE_PIDS = join(root, 'claude-pids');
  delete process.env.FOUNDRY_CLAUDE_BIN;
});

after(() => {
  process.env.PATH = savedPath;
  delete process.env.FAKE_CLAUDE_LOG;
  delete process.env.FAKE_CLAUDE_PIDS;
  delete process.env.FAKE_CLAUDE_MODE;
  cleanup(root);
});

interface Harness { req: RunnerRequest; logs: string[]; abort: AbortController }

function request(over: Partial<RunnerRequest> & { kind?: StationKind } = {}): Harness {
  const logs: string[] = [];
  const abort = new AbortController();
  const { kind, ...rest } = over;
  const req: RunnerRequest = {
    prompt: 'the prompt',
    cwd: work,
    writes: false,
    timeoutSec: 30,
    signal: abort.signal,
    onLog: (l) => logs.push(l),
    meta: { orderId: 'wo-0007', station: 'build', attempt: 2, kind: kind ?? 'agent' },
    ...rest,
  };
  return { req, logs, abort };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  // An orphan that was killed stays a zombie until init reaps it; that is dead.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return true; }
}

async function waitDead(pids: number[], ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pids.every((p) => !alive(p))) return true;
    await sleep(25);
  }
  return pids.every((p) => !alive(p));
}

async function waitForFile(path: string, ms = 5000): Promise<string> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      if (text.trim()) return text;
    }
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function rejection(p: Promise<unknown>): Promise<RunnerError> {
  try { await p; } catch (err) {
    assert.ok(err instanceof RunnerError, `expected RunnerError, got ${String(err)}`);
    return err;
  }
  assert.fail('expected the runner to throw');
}

// ------------------------------------------------------------------ factory

test('createRunner rejects unknown types and a command runner without a command', () => {
  assert.throws(() => createRunner({ type: 'nope' as never }, root), /unknown runner type/);
  assert.throws(() => createRunner({ type: 'command' }, root), /needs a "command"/);
});

// ------------------------------------------------------------------ command

test('command runner: prompt on stdin, stdout is the text, env is set, cwd is the workspace', async () => {
  const runner = createRunner({ type: 'command', command: nodeScriptCmd(join(root, 'echo-env.cjs')) }, root);
  // The prompt is data: nothing in it may be interpreted by either shell.
  const prompt = 'hello $(rm -rf nothing) `x` %PATH% "quoted" & echo pwned';
  const { req, logs } = request({ prompt, writes: true });
  const res = await runner.run(req);
  const [echoed, order, station, writes, cwd] = res.text.split('|');
  assert.deepEqual([echoed, order, station, writes], [prompt, 'wo-0007', 'build', '1']);
  assert.ok(cwd.endsWith('\n') && samePath(cwd.trim(), work), `runs in the workspace: ${cwd}`);
  assert.equal(res.costUsd, 0);
  assert.deepEqual(logs, ['progress']);

  // The command itself is a shell command line: the platform's shell expands its variables.
  const echoWrites = isWindows ? 'echo %FOUNDRY_WRITES%' : 'echo $FOUNDRY_WRITES';
  const ro = await createRunner({ type: 'command', command: echoWrites }, root).run(request().req);
  assert.equal(lf(ro.text), '0\n');
});

test('shell command lines keep their quoting: quoted program path and quoted arguments with spaces', async () => {
  const dir = join(root, 'dir with spaces');
  mkdirSync(dir);
  writeFileSync(join(dir, 'args.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const res = await runShell(nodeScriptCmd(join(dir, 'args.cjs'), 'one two', 'a&b', 'x y z'), { cwd: work });
  assert.equal(res.code, 0, res.combined);
  assert.deepEqual(JSON.parse(res.stdout), ['one two', 'a&b', 'x y z']);

  // Two commands chained the way a gate would write them work in both shells.
  const chained = await runShell(`${nodeCmd("console.log('first')")} && ${nodeCmd("console.log('second')")}`, { cwd: work });
  assert.deepEqual(lf(chained.stdout).trim().split('\n'), ['first', 'second']);
  const stops = await runShell(`${nodeCmd('process.exitCode=4')} && ${nodeCmd("console.log('never')")}`, { cwd: work });
  assert.equal(stops.code, 4);
  assert.equal(stops.stdout, '');
});

test('a program installed as a launcher on PATH receives its arguments intact', async () => {
  const shim = installProgram(binDir, 'show-args', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const args = ['--flag', 'two words', 'Read,Glob,Grep', 'a&b|c', 'semi;colon', 'paren(s)', 'caret^', 'C:\\dir\\'];
  const spec = commandSpawn(shim, args);
  const res = await runProcess(spec.file, spec.args, { cwd: work, windowsVerbatimArguments: spec.windowsVerbatimArguments });
  assert.equal(res.code, 0, res.combined);
  assert.deepEqual(JSON.parse(res.stdout), args);
});

test('command runner: non-zero exit throws with stderr in the message', async () => {
  const runner = createRunner({
    type: 'command', command: nodeCmd("console.log('partial');console.error('bad thing happened');process.exitCode=7"),
  }, root);
  const err = await rejection(runner.run(request().req));
  assert.equal(err.reason, 'failed');
  assert.match(err.message, /exited with 7/);
  assert.match(err.message, /bad thing happened/);
});

test('command runner: a command that ignores stdin does not break on a large prompt', async () => {
  const runner = createRunner({ type: 'command', command: 'echo done' }, root);
  const res = await runner.run(request({ prompt: 'x'.repeat(2_000_000) }).req);
  assert.equal(lf(res.text), 'done\n');
});

test('command runner: timeout kills the whole process tree', async () => {
  const pidFile = join(root, 'timeout.pids');
  const runner = createRunner({ type: 'command', command: nodeScriptCmd(join(root, 'tree.cjs'), pidFile) }, root);
  const started = Date.now();
  // Long enough for two Node processes to start on a slow machine before the timeout strikes.
  const err = await rejection(runner.run(request({ timeoutSec: 2.5 }).req));
  assert.equal(err.reason, 'timeout');
  assert.match(err.message, /timed out after 2\.5s/);
  assert.ok(Date.now() - started < 10_000, 'returned promptly');
  const pids = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
  assert.equal(pids.length, 2);
  assert.ok(await waitDead(pids), `the command and its child must be dead: ${pids.join(',')}`);
});

test('command runner: abort kills the whole process tree', async () => {
  const pidFile = join(root, 'abort.pids');
  const runner = createRunner({ type: 'command', command: nodeScriptCmd(join(root, 'tree.cjs'), pidFile) }, root);
  const { req, abort } = request();
  const running = rejection(runner.run(req));
  const pids = (await waitForFile(pidFile)).trim().split(' ').map(Number);
  assert.ok(pids.every(alive), 'processes are running before the abort');
  abort.abort();
  const err = await running;
  assert.equal(err.reason, 'aborted');
  assert.equal(err.name, 'AbortError');
  assert.ok(await waitDead(pids), `the command and its child must be dead: ${pids.join(',')}`);
});

// Windows has no SIGTERM a process could ignore: taskkill /F is the only, always forceful, way to stop a tree.
test('command runner: a child that ignores SIGTERM is SIGKILLed', { skip: isWindows && 'POSIX only: Windows has no SIGTERM to ignore' }, async () => {
  const pidFile = join(root, 'stubborn.pid');
  writeFileSync(join(root, 'stubborn.cjs'), `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(process.argv[2], String(process.pid));
    setInterval(() => {}, 100);
  `);
  const runner = createRunner({ type: 'command', command: nodeScriptCmd(join(root, 'stubborn.cjs'), pidFile) }, root);
  const { req, abort } = request();
  const running = rejection(runner.run(req));
  const pid = Number((await waitForFile(pidFile)).trim());
  abort.abort();
  const err = await running;
  assert.equal(err.reason, 'aborted');
  assert.ok(await waitDead([pid]));
});

test('command runner: an already aborted signal never starts the command', async () => {
  const marker = join(root, 'should-not-exist');
  const runner = createRunner({ type: 'command', command: nodeCmd("require('fs').writeFileSync(process.argv[1],'')", marker) }, root);
  const { req, abort } = request();
  abort.abort();
  const err = await rejection(runner.run(req));
  assert.equal(err.reason, 'aborted');
  assert.equal(existsSync(marker), false);
});

test('runProcess: combined output keeps the tail under the cap; missing program rejects', async () => {
  // stderr is written well after stdout so the order the two pipes are read in cannot vary.
  const noisy = "for(let i=0;i<2000;i++)console.log('line '+i);setTimeout(()=>{console.error('oops');process.exitCode=2},300)";
  const res = await runProcess(process.execPath, ['-e', noisy], { cwd: work, maxOutputBytes: 1024 });
  assert.equal(res.code, 2);
  assert.equal(res.timedOut, false);
  assert.equal(res.aborted, false);
  assert.ok(res.combined.startsWith('[... earlier output truncated ...]'));
  assert.ok(res.combined.includes('line 1999'));
  assert.ok(res.combined.includes('oops'));
  assert.ok(!res.combined.includes('line 0\n'));
  assert.ok(Buffer.byteLength(res.combined) < 1200);
  assert.equal(res.stderr, 'oops\n');

  await assert.rejects(
    runProcess('definitely-not-a-real-program-xyz', [], { cwd: work }),
    /cannot start definitely-not-a-real-program-xyz/,
  );
});

// --------------------------------------------------------------------- mock

test('mock runner without a script returns canned answers per kind', async () => {
  const runner = createRunner({ type: 'mock' }, root);
  const review = await runner.run(request({ kind: 'review' }).req);
  assert.match(review.text, /^VERDICT: PASS$/m);
  assert.equal(review.costUsd, 0);
  const agent = await runner.run(request({ kind: 'agent' }).req);
  assert.ok(agent.text.length > 0);
  assert.doesNotMatch(agent.text, /VERDICT/);
});

test('mock runner: script resolved relative to the factory dir; may write files; string or object result', async () => {
  writeFileSync(join(root, 'mock-script.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    let calls = 0;
    export default async function (req) {
      calls++;
      req.onLog('mock call ' + calls);
      if (req.meta.kind === 'review') return 'looks fine\\nVERDICT: PASS';
      if (req.writes) writeFileSync(join(req.cwd, 'built.txt'), req.prompt);
      return { text: 'built by ' + req.meta.orderId + ' #' + calls, costUsd: 0.25 };
    }
  `);
  const runner = createRunner({ type: 'mock', script: 'mock-script.mjs' }, root);
  const a = request({ writes: true, prompt: 'make it so' });
  const built = await runner.run(a.req);
  assert.deepEqual(built, { text: 'built by wo-0007 #1', costUsd: 0.25 });
  assert.equal(readFileSync(join(work, 'built.txt'), 'utf8'), 'make it so');
  assert.deepEqual(a.logs, ['mock call 1']);
  const review = await runner.run(request({ kind: 'review' }).req);
  assert.deepEqual(review, { text: 'looks fine\nVERDICT: PASS', costUsd: 0 });

  const abs = createRunner({ type: 'mock', script: join(root, 'mock-script.mjs') }, join(root, 'nonexistent'));
  assert.match((await abs.run(request({ kind: 'review' }).req)).text, /VERDICT: PASS/);
});

test('mock runner: script errors, bad return values and missing scripts throw RunnerError', async () => {
  writeFileSync(join(root, 'mock-throws.mjs'), `export default () => { throw new Error('kaboom'); };`);
  writeFileSync(join(root, 'mock-bad.mjs'), `export default () => 42;`);
  writeFileSync(join(root, 'mock-nodefault.mjs'), `export const x = 1;`);
  const run = (script: string) => rejection(createRunner({ type: 'mock', script }, root).run(request().req));
  assert.match((await run('mock-throws.mjs')).message, /mock script failed: kaboom/);
  assert.match((await run('mock-bad.mjs')).message, /must return a string or/);
  assert.match((await run('mock-nodefault.mjs')).message, /must default-export a function/);
  assert.match((await run('mock-missing.mjs')).message, /cannot load mock script/);
});

test('mock runner honours abort and timeout', async () => {
  writeFileSync(join(root, 'mock-slow.mjs'), `
    export default (req) => new Promise((resolve) => {
      const t = setTimeout(() => resolve('late'), 20000);
      req.signal.addEventListener('abort', () => clearTimeout(t));
      globalThis.__mockSlowTimer = t;
    });
  `);
  const runner = createRunner({ type: 'mock', script: 'mock-slow.mjs' }, root);
  const a = request();
  const running = rejection(runner.run(a.req));
  await sleep(50);
  a.abort.abort();
  assert.equal((await running).reason, 'aborted');

  const timedOut = await rejection(runner.run(request({ timeoutSec: 0.1 }).req));
  assert.equal(timedOut.reason, 'timeout');
  clearTimeout((globalThis as { __mockSlowTimer?: NodeJS.Timeout }).__mockSlowTimer);

  const pre = request();
  pre.abort.abort();
  assert.equal((await rejection(runner.run(pre.req))).reason, 'aborted');
});

// -------------------------------------------------------------- claude-code

test('claudeArgs: flags for read-only and writing runs', () => {
  assert.deepEqual(claudeArgs({ type: 'claude-code' }, false), [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
    // Read-only stations must not load settings, hooks, CLAUDE.md or MCP servers from the workspace.
    '--setting-sources', 'user', '--strict-mcp-config',
  ]);
  assert.deepEqual(claudeArgs({ type: 'claude-code', model: 'sonnet', maxTurns: 25 }, true), [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Glob,Grep,Edit,Write,Bash',
    '--model', 'sonnet', '--max-turns', '25',
  ]);
});

test('claude-code runner: parses stream-json, forwards text and tool use, returns result + cost', async () => {
  process.env.FAKE_CLAUDE_MODE = 'ok';
  process.env.CLAUDECODE = '1';
  try {
    const runner = createRunner({ type: 'claude-code', model: 'opus', maxTurns: 12 }, root);
    const { req, logs } = request({ prompt: 'Implement the thing.\nSecond line with "quotes" and $VARS', writes: true });
    const res = await runner.run(req);
    assert.equal(res.text, 'Final answer ✓');
    assert.equal(res.costUsd, 0.0421);
    assert.deepEqual(logs, [
      'Looking at the code.',
      'Second line.',
      '[tool] Read: src/slug.js',
      '[tool] Bash: npm test',
      'All done.',
    ]);
    const call = JSON.parse(readFileSync(callLog, 'utf8'));
    assert.equal(call.stdin, 'Implement the thing.\nSecond line with "quotes" and $VARS', 'prompt arrives on stdin, verbatim');
    assert.ok(samePath(call.cwd, work), `runs in the workspace: ${call.cwd}`);
    assert.equal(call.claudecode, null, 'nested-session marker is not inherited');
    assert.deepEqual(call.args, [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Glob,Grep,Edit,Write,Bash',
      '--model', 'opus', '--max-turns', '12',
    ]);
  } finally {
    delete process.env.CLAUDECODE;
  }
});

test('claude-code runner: read-only runs get the restricted tool set and no permission mode', async () => {
  process.env.FAKE_CLAUDE_MODE = 'ok';
  await createRunner({ type: 'claude-code' }, root).run(request({ kind: 'review' }).req);
  const call = JSON.parse(readFileSync(callLog, 'utf8'));
  assert.deepEqual(call.args, [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
    // Read-only stations must not load settings, hooks, CLAUDE.md or MCP servers from the workspace.
    '--setting-sources', 'user', '--strict-mcp-config',
  ]);
  assert.ok(!call.args.includes('--permission-mode'));
  assert.ok(!call.args.join(' ').includes('Write'));
});

test('claude-code runner: JSON lines split across chunks and multi-byte characters', async () => {
  process.env.FAKE_CLAUDE_MODE = 'chunked';
  const { req, logs } = request();
  const res = await createRunner({ type: 'claude-code' }, root).run(req);
  assert.equal(res.text, 'chunked \u{1F3ED} ok');
  assert.equal(res.costUsd, 1);
  assert.deepEqual(logs, ['héllo wörld \u{1F3ED}']);
});

test('claude-code runner: empty result text falls back to the last top-level assistant message', async () => {
  process.env.FAKE_CLAUDE_MODE = 'empty-result';
  const res = await createRunner({ type: 'claude-code' }, root).run(request().req);
  assert.equal(res.text, 'The answer is in the last message.');
  assert.equal(res.costUsd, 0.5);
});

test('claude-code runner: is_error result throws with the message and keeps the cost', async () => {
  process.env.FAKE_CLAUDE_MODE = 'is-error';
  const err = await rejection(createRunner({ type: 'claude-code' }, root).run(request().req));
  assert.equal(err.reason, 'failed');
  assert.match(err.message, /Credit balance is too low/);
  assert.match(err.message, /exit 1/);
  assert.equal(err.costUsd, 0.01);
});

test('claude-code runner: error subtype (max turns) throws even with exit 0', async () => {
  process.env.FAKE_CLAUDE_MODE = 'max-turns';
  const err = await rejection(createRunner({ type: 'claude-code' }, root).run(request().req));
  assert.match(err.message, /error_max_turns/);
  assert.equal(err.costUsd, 0.2);
});

test('claude-code runner: non-zero exit without a result throws with stderr', async () => {
  process.env.FAKE_CLAUDE_MODE = 'crash';
  const err = await rejection(createRunner({ type: 'claude-code' }, root).run(request().req));
  assert.match(err.message, /exit 3/);
  assert.match(err.message, /something exploded/);
});

test('claude-code runner: exit 0 without a result message is an error', async () => {
  process.env.FAKE_CLAUDE_MODE = 'no-result';
  const err = await rejection(createRunner({ type: 'claude-code' }, root).run(request().req));
  assert.match(err.message, /no result message/);
});

test('claude-code runner: abort kills claude and its children', async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang';
  const pidFile = process.env.FAKE_CLAUDE_PIDS as string;
  rmSync(pidFile, { force: true });
  const { req, abort, logs } = request();
  const running = rejection(createRunner({ type: 'claude-code' }, root).run(req));
  const pids = (await waitForFile(pidFile)).trim().split(' ').map(Number);
  assert.ok(pids.every(alive));
  abort.abort();
  const err = await running;
  assert.equal(err.reason, 'aborted');
  assert.ok(await waitDead(pids), `claude and its child must be dead: ${pids.join(',')}`);
  assert.deepEqual(logs, ['working…']);
});

test('claude-code runner: timeout kills claude and its children', async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang';
  const pidFile = process.env.FAKE_CLAUDE_PIDS as string;
  rmSync(pidFile, { force: true });
  const err = await rejection(createRunner({ type: 'claude-code' }, root).run(request({ timeoutSec: 3 }).req));
  assert.equal(err.reason, 'timeout');
  const pids = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
  assert.ok(await waitDead(pids), `claude and its child must be dead: ${pids.join(',')}`);
});

test('claude-code runner: a missing claude binary is a clear error', async () => {
  process.env.FOUNDRY_CLAUDE_BIN = join(root, 'no-such-claude');
  try {
    const err = await rejection(createRunner({ type: 'claude-code' }, root).run(request().req));
    assert.match(err.message, /cannot start .*no-such-claude/);
  } finally {
    delete process.env.FOUNDRY_CLAUDE_BIN;
  }
});
