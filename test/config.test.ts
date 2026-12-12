import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ConfigError, configPath, dbPath, defaultConfig, detectVerifyCommands, loadConfig, parseJson, saveConfig, validateConfig,
} from '../src/config.ts';
import type { FactoryConfig } from '../src/types.ts';
import { cleanup, tmpRoot } from './helpers.ts';

function tmp(): string { return tmpRoot('foundry-config-'); }

function problems(fn: () => unknown): string[] {
  try { fn(); } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`);
    return err.problems;
  }
  assert.fail('expected validation to fail');
}

function base(): FactoryConfig { return defaultConfig('/srv/repo'); }

test('defaultConfig is the documented default line and validates', () => {
  const c = defaultConfig('/srv/some-repo');
  assert.equal(c.repo, resolve('/srv/some-repo'));   // absolute for the platform: D:\srv\some-repo on Windows
  assert.equal(c.name, 'some-repo');
  assert.equal(c.concurrency, 2);
  assert.equal(c.maxRework, 3);
  assert.equal(c.runner, 'claude');
  assert.deepEqual(c.runners, { claude: { type: 'claude-code' } });
  assert.deepEqual(c.line.map((s) => [s.id, s.kind]), [
    ['spec', 'agent'], ['plan', 'agent'], ['build', 'agent'],
    ['verify', 'gate'], ['review', 'review'], ['ship', 'ship'],
  ]);
  const byId = Object.fromEntries(c.line.map((s) => [s.id, s]));
  assert.equal(byId.spec.writes, false);
  assert.equal(byId.plan.writes, false);
  assert.equal(byId.build.writes, true);
  assert.deepEqual(byId.verify.commands, []);
  assert.equal(byId.verify.reworkTo, 'build');
  assert.equal(byId.review.reworkTo, 'build');
  assert.equal(byId.ship.shipMode, 'branch');
  assert.ok(!c.line.some((s) => s.kind === 'human'));
  assert.match(byId.plan.prompt ?? '', /\{\{artifact:spec\}\}/);
  assert.match(byId.build.prompt ?? '', /\{\{feedback\}\}/);
  assert.match(byId.build.prompt ?? '', /\{\{artifact:plan\}\}/);
  assert.match(byId.review.prompt ?? '', /\{\{diff\}\}/);
  assert.match(byId.review.prompt ?? '', /VERDICT: PASS/);
  assert.match(byId.review.prompt ?? '', /VERDICT: FAIL/);
  assert.deepEqual(validateConfig(c), c);
});

test('defaultConfig resolves relative paths and falls back to "main" outside git', () => {
  const dir = tmp();
  try {
    const c = defaultConfig(dir);
    assert.equal(c.repo, resolve(dir));
    assert.equal(c.baseBranch, 'main');
  } finally { cleanup(dir); }
});

test('defaultConfig picks up the current branch of a git repo', () => {
  const dir = tmp();
  try {
    execFileSync('git', ['init', '-q', '-b', 'trunk', dir]);
    assert.equal(defaultConfig(dir).baseBranch, 'trunk');
  } finally { cleanup(dir); }
});

test('validateConfig returns a normalised copy without unknown keys', () => {
  const input = { ...base(), extra: 1 } as unknown as Record<string, unknown>;
  (input.line as Array<Record<string, unknown>>)[0].surprise = true;
  const out = validateConfig(input);
  assert.ok(!('extra' in out));
  assert.ok(!('surprise' in out.line[0]));
  assert.notEqual(out.line, input.line);
});

test('validateConfig accepts a human station, merge mode, per-station runner', () => {
  const c = base();
  c.runners.fake = { type: 'mock', script: 'mock.mjs' };
  c.runners.cmd = { type: 'command', command: 'cat' };
  c.runners.claude = { type: 'claude-code', model: 'sonnet', maxTurns: 40 };
  c.line.splice(5, 0, { id: 'approve', kind: 'human', title: 'Approve', reworkTo: 'build' });
  c.line[2].runner = 'fake';
  c.line[2].timeoutSec = 60;
  c.line[6].shipMode = 'merge';
  const out = validateConfig(c);
  assert.equal(out.line[5].kind, 'human');
  assert.equal(out.line[2].runner, 'fake');
  assert.equal(out.line[6].shipMode, 'merge');
  assert.deepEqual(out.runners.claude, { type: 'claude-code', model: 'sonnet', maxTurns: 40 });
});

test('validateConfig rejects non-objects', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    assert.deepEqual(problems(() => validateConfig(bad)), ['config must be a JSON object']);
  }
});

test('validateConfig reports every top-level problem at once', () => {
  const p = problems(() => validateConfig({
    name: '', repo: 'relative/path', baseBranch: '--upload-pack=evil', concurrency: 0, maxRework: -1,
    runner: 'nope', runners: {}, line: [],
  }));
  const text = p.join('\n');
  for (const needle of ['name', 'repo', 'baseBranch', 'concurrency', 'maxRework', 'runners', 'runner "nope"', 'line']) {
    assert.ok(text.includes(needle), `missing problem about ${needle}: ${text}`);
  }
});

test('validateConfig: numeric bounds', () => {
  for (const [key, value] of [['concurrency', 1.5], ['concurrency', '2'], ['concurrency', 1000], ['maxRework', 2.5], ['maxRework', null]] as const) {
    const c = { ...base(), [key]: value };
    assert.equal(problems(() => validateConfig(c)).length, 1, `${key}=${String(value)}`);
  }
  assert.equal(validateConfig({ ...base(), maxRework: 0 }).maxRework, 0);
});

test('validateConfig: branch names', () => {
  for (const bad of ['', '-x', 'a b', 'a..b', 'a~1', 'a:b', 'x.lock', 'a/', '/a', 'a@{1}']) {
    assert.equal(problems(() => validateConfig({ ...base(), baseBranch: bad })).length, 1, bad);
  }
  for (const good of ['main', 'release/2.x', 'feature_1-a']) {
    assert.equal(validateConfig({ ...base(), baseBranch: good }).baseBranch, good);
  }
});

test('validateConfig: runner definitions', () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ type: 'gpt' }, /type must be one of/],
    ['claude-code', /must be an object/],
    [{ type: 'command' }, /command is required/],
    [{ type: 'command', command: '   ' }, /command must be a non-empty string/],
    [{ type: 'claude-code', maxTurns: 0 }, /maxTurns/],
    [{ type: 'claude-code', model: '--dangerously-skip-permissions' }, /model must not start/],
    [{ type: 'mock', script: 7 }, /script must be a non-empty string/],
  ];
  for (const [runner, re] of cases) {
    const c = base() as unknown as Record<string, unknown>;
    c.runners = { claude: runner };
    const p = problems(() => validateConfig(c));
    assert.ok(p.some((x) => re.test(x)), `${JSON.stringify(runner)} -> ${p.join('; ')}`);
  }
});

test('validateConfig: station problems', () => {
  const mutate = (fn: (c: FactoryConfig) => void): string => {
    const c = base();
    fn(c);
    return problems(() => validateConfig(c)).join('\n');
  };
  assert.match(mutate((c) => { c.line[1].id = 'spec'; }), /"spec" is used more than once/);
  assert.match(mutate((c) => { c.line[0].id = 'has space'; }), /id must match/);
  assert.match(mutate((c) => { (c.line[0] as { kind: string }).kind = 'robot'; }), /kind must be one of/);
  assert.match(mutate((c) => { delete c.line[0].prompt; }), /agent stations need a non-empty prompt/);
  assert.match(mutate((c) => { c.line[4].prompt = '  '; }), /review stations need a non-empty prompt/);
  assert.match(mutate((c) => { c.line[3].reworkTo = 'nowhere'; }), /reworkTo "nowhere" is not a station/);
  assert.match(mutate((c) => { c.line[3].reworkTo = 'review'; }), /must be an earlier station/);
  assert.match(mutate((c) => { c.line[3].reworkTo = 'verify'; }), /must be an earlier station/);
  assert.match(mutate((c) => { c.line[2].reworkTo = 'spec'; }), /only gate, review and human/);
  assert.match(mutate((c) => { c.line[0].runner = 'ghost'; }), /runner "ghost" is not defined/);
  assert.match(mutate((c) => { (c.line[3] as { commands: unknown }).commands = 'npm test'; }), /commands must be an array/);
  assert.match(mutate((c) => { (c.line[3] as { env: unknown }).env = { 'BAD NAME': 'x' }; }), /env must be an object of variable names to strings/);
  assert.match(mutate((c) => { (c.line[3] as { env: unknown }).env = { OK: 1 }; }), /env must be an object/);
  assert.match(mutate((c) => { c.line[2].env = { A: 'b' }; }), /only gate stations may set env/);
  const withEnv = base();
  withEnv.line[3].env = { ELECTRON_RUN_AS_NODE: '1' };
  assert.deepEqual(validateConfig(withEnv).line[3].env, { ELECTRON_RUN_AS_NODE: '1' });
  assert.match(mutate((c) => { c.line[3].commands = ['npm test', '']; }), /commands must be an array of non-empty strings/);
  assert.match(mutate((c) => { c.line[0].commands = ['rm -rf /']; }), /only gate stations may have commands/);
  assert.match(mutate((c) => { c.line[3].timeoutSec = 0; }), /timeoutSec/);
  assert.match(mutate((c) => { (c.line[5] as { shipMode: string }).shipMode = 'yolo'; }), /shipMode must be/);
  assert.match(mutate((c) => { c.line[0].shipMode = 'merge'; }), /only ship stations may set shipMode/);
  assert.match(mutate((c) => { c.line[4].writes = true; }), /only agent stations may set writes/);
  assert.match(mutate((c) => { c.line.push({ id: 'ship2', kind: 'ship' }); }), /at most one ship station/);
  assert.match(mutate((c) => { c.line.push({ id: 'late', kind: 'gate', commands: ['true'] }); }), /ship station must be the last/);
  assert.match(mutate((c) => { (c.line as unknown[])[0] = 'spec'; }), /line\[0\] must be an object/);
});

test('validateConfig: a gate without commands gets an empty list', () => {
  const c = base();
  delete c.line[3].commands;
  assert.deepEqual(validateConfig(c).line[3].commands, []);
});

test('loadConfig: missing file, bad JSON, invalid content', () => {
  const dir = tmp();
  try {
    assert.throws(() => loadConfig(dir), /no factory config at .*factory\.json.*foundry init/);
    mkdirSync(join(dir, '.foundry'));
    writeFileSync(configPath(dir), '{ not json');
    assert.throws(() => loadConfig(dir), /is not valid JSON/);
    writeFileSync(configPath(dir), '[]');
    assert.throws(() => loadConfig(dir), ConfigError);
    writeFileSync(configPath(dir), JSON.stringify({ concurrency: 'many' }));
    assert.throws(() => loadConfig(dir), (err: unknown) =>
      err instanceof ConfigError && err.message.includes('factory.json') && /concurrency/.test(err.message));
  } finally { cleanup(dir); }
});

test('loadConfig fills defaults and pins repo to the directory', () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, '.foundry'));
    writeFileSync(configPath(dir), JSON.stringify({
      name: 'Widgets', repo: '/somewhere/else', concurrency: 4, baseBranch: 'develop',
    }));
    const c = loadConfig(dir);
    assert.equal(c.name, 'Widgets');
    assert.equal(c.repo, resolve(dir), 'repo follows the directory, not the stale value in the file');
    assert.equal(c.concurrency, 4);
    assert.equal(c.baseBranch, 'develop');
    assert.equal(c.maxRework, 3);
    assert.equal(c.line.length, 6);
  } finally { cleanup(dir); }
});

test('saveConfig writes a file loadConfig reads back; refuses invalid configs', () => {
  const dir = tmp();
  try {
    const c = defaultConfig(dir);
    c.line[3].commands = ['npm test'];
    c.maxRework = 5;
    const file = saveConfig(c);
    assert.equal(file, configPath(dir));
    assert.equal(dbPath(dir), join(resolve(dir), '.foundry', 'foundry.db'));
    assert.ok(readFileSync(file, 'utf8').endsWith('}\n'));
    assert.deepEqual(loadConfig(dir), c);
    assert.throws(() => saveConfig({ ...c, concurrency: 0 }), ConfigError);
    assert.deepEqual(loadConfig(dir), c, 'a rejected save leaves the old file intact');
  } finally { cleanup(dir); }
});

test('detectVerifyCommands', () => {
  const dir = tmp();
  try {
    assert.deepEqual(detectVerifyCommands(dir), []);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'tsc' } }));
    assert.deepEqual(detectVerifyCommands(dir), [], 'no test script');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }));
    assert.deepEqual(detectVerifyCommands(dir), [], 'npm init placeholder is not a test suite');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    assert.deepEqual(detectVerifyCommands(dir), ['npm test']);
    writeFileSync(join(dir, 'pytest.ini'), '[pytest]\n');
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\n');
    writeFileSync(join(dir, 'go.mod'), 'module x\n');
    assert.deepEqual(detectVerifyCommands(dir), ['npm test', 'pytest', 'cargo test', 'go test ./...']);
    writeFileSync(join(dir, 'package.json'), '{ broken');
    assert.deepEqual(detectVerifyCommands(dir), ['pytest', 'cargo test', 'go test ./...']);
  } finally { cleanup(dir); }
});

test('detectVerifyCommands: pyproject.toml', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "x"\n');
    assert.deepEqual(detectVerifyCommands(dir), ['pytest']);
  } finally { cleanup(dir); }
});

test('a UTF-8 byte order mark in front of factory.json or package.json is accepted (Windows editors write one)', () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, '.foundry'));
    writeFileSync(configPath(dir), `\uFEFF${JSON.stringify({ name: 'with-bom', baseBranch: 'main' })}`);
    assert.deepEqual([...readFileSync(configPath(dir)).subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the file really starts with a BOM');
    assert.equal(loadConfig(dir).name, 'with-bom');

    writeFileSync(join(dir, 'package.json'), `\uFEFF${JSON.stringify({ scripts: { test: 'node --test' } })}`);
    assert.deepEqual(detectVerifyCommands(dir), ['npm test'], 'the npm test gate is still detected');

    // Still JSON: a BOM anywhere else, or text that is not JSON, is refused as before.
    writeFileSync(configPath(dir), `\uFEFF\uFEFF{}`);
    assert.throws(() => loadConfig(dir), /not valid JSON/);
    assert.throws(() => parseJson('\uFEFF{ broken'), SyntaxError);
    assert.deepEqual(parseJson('\uFEFF[1]'), [1]);
  } finally {
    cleanup(dir);
  }
});

test('loadConfig asks git for the checked-out branch only when the file names no base branch', () => {
  const dir = tmp();
  const saved = { PATH: process.env.PATH, Path: process.env.Path };
  try {
    mkdirSync(join(dir, '.foundry'));
    writeFileSync(configPath(dir), JSON.stringify({ baseBranch: 'trunk' }));
    // With no git to be found, a config that names its base branch loads without starting anything.
    process.env.PATH = join(dir, 'empty');
    if (process.env.Path !== undefined) process.env.Path = join(dir, 'empty');
    assert.equal(loadConfig(dir).baseBranch, 'trunk');
    assert.equal(defaultConfig(dir).baseBranch, 'main', 'git missing: the documented fallback');
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.Path !== undefined) process.env.Path = saved.Path;
    cleanup(dir);
  }
});
