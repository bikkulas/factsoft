import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Engine, EngineError, parseVerdict, renderPrompt } from '../src/engine.ts';
import { Store } from '../src/store.ts';
import type {
  FactoryConfig, FactoryEvent, Runner, RunnerRequest, RunnerResult, StationConfig,
} from '../src/types.ts';
import { removePath } from '../src/platform.ts';
import { cleanup, fileContainsCmd, fileExistsCmd, isolatedGitEnv, nodeCmd, sleepCmd, tmpRoot } from './helpers.ts';

// ------------------------------------------------------------------ harness

const root = tmpRoot('foundry-engine-');
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };

before(() => { process.on('unhandledRejection', onUnhandled); });
after(() => {
  process.off('unhandledRejection', onUnhandled);
  cleanup(root);
  assert.deepEqual(unhandled, [], 'no unhandled rejections during the engine tests');
});

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: isolatedGitEnv(),
  }).trim();
}

let repoSeq = 0;
function makeRepo(): string {
  const repo = join(root, `repo-${++repoSeq}`);
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
  sh(repo, 'config', 'user.name', 'Test User');
  sh(repo, 'config', 'user.email', 'test@example.com');
  sh(repo, 'config', 'commit.gpgsign', 'false');
  // Byte-exact file assertions: no CRLF conversion on checkout (the Git for Windows default).
  sh(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# sample\n');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '--quiet', '-m', 'initial');
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.foundry/\n');
  return repo;
}

const BUILD: StationConfig = {
  id: 'build', kind: 'agent', writes: true,
  prompt: 'BUILD {{orderId}} {{title}}: {{request}}\nFEEDBACK[{{feedback}}]',
};
const VERIFY: StationConfig = { id: 'verify', kind: 'gate', commands: [fileExistsCmd('feature.txt'), fileContainsCmd('feature.txt', 'good')], reworkTo: 'build' };
const REVIEW: StationConfig = { id: 'review', kind: 'review', prompt: 'REVIEW {{request}}\n{{diff}}', reworkTo: 'build' };
const SHIP: StationConfig = { id: 'ship', kind: 'ship', shipMode: 'branch' };

function makeConfig(repo: string, line: StationConfig[], over: Partial<FactoryConfig> = {}): FactoryConfig {
  return {
    name: 'test', repo, baseBranch: 'main', concurrency: 2, maxRework: 3,
    runner: 'mock', runners: { mock: { type: 'mock' } }, line, ...over,
  };
}

type Handler = (req: RunnerRequest) => Promise<RunnerResult | string> | RunnerResult | string;

/** A scripted runner; records every request it receives. */
function scripted(handler: Handler): Runner & { calls: RunnerRequest[] } {
  const calls: RunnerRequest[] = [];
  return {
    calls,
    async run(req: RunnerRequest): Promise<RunnerResult> {
      calls.push(req);
      const out = await handler(req);
      return typeof out === 'string' ? { text: out, costUsd: 0 } : out;
    },
  };
}

/** Resolves never, rejects with an AbortError when the request is aborted. */
function hang(req: RunnerRequest): Promise<never> {
  return new Promise((_, reject) => {
    const fail = (): void => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    };
    if (req.signal.aborted) fail();
    else req.signal.addEventListener('abort', fail, { once: true });
  });
}

function writeFeature(req: RunnerRequest, text: string): void {
  writeFileSync(join(req.cwd, 'feature.txt'), text);
}

/** Builds correctly, approves reviews. */
const goodHandler: Handler = (req) => {
  if (req.meta.kind === 'review') return 'Looks right.\nVERDICT: PASS';
  if (req.writes) { writeFeature(req, 'good\n'); return 'built feature.txt'; }
  return `notes from ${req.meta.station}`;
};

interface Rig { engine: Engine; store: Store; repo: string; events: FactoryEvent[] }
const rigs: Rig[] = [];

function rig(line: StationConfig[], runner: Runner, over: Partial<FactoryConfig> = {}, repo = makeRepo(), store = new Store(':memory:')): Rig {
  const engine = new Engine(makeConfig(repo, line, over), store, { runners: { mock: runner }, pollMs: 25 });
  const events: FactoryEvent[] = [];
  engine.on('event', (e: FactoryEvent) => events.push(e));
  const r = { engine, store, repo, events };
  rigs.push(r);
  return r;
}

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.engine.stop();
    try { r.store.close(); } catch { /* already closed */ }
  }
});

function until(engine: Engine, pred: (e: FactoryEvent) => boolean, ms = 10_000): Promise<FactoryEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      engine.off('event', on);
      reject(new Error('timed out waiting for an event'));
    }, ms);
    const on = (e: FactoryEvent): void => {
      if (!pred(e)) return;
      clearTimeout(timer);
      engine.off('event', on);
      resolve(e);
    };
    engine.on('event', on);
  });
}

const types = (events: FactoryEvent[], orderId?: string): string[] =>
  events.filter((e) => !orderId || e.orderId === orderId).map((e) => e.type);
const outcomes = (store: Store, id: string): string[] =>
  store.listRuns(id).map((r) => `${r.station}#${r.attempt}:${r.outcome}`);

// -------------------------------------------------------------------- tests

describe('prompt rendering and verdicts', () => {
  const vars = {
    title: 'T', request: 'R {{title}}', orderId: 'wo-0001', feedback: '', diff: 'D',
    artifact: (id: string) => (id === 'spec' ? 'SPEC {{request}}' : ''),
  };

  test('fills known placeholders in a single pass and leaves unknown ones alone', () => {
    const out = renderPrompt('{{title}}|{{request}}|{{orderId}}|[{{feedback}}]|{{diff}}|{{artifact:spec}}|{{artifact:nope}}|{{unknown}}|{{ title }}|{{artifact}}|{{title:x}}', vars);
    assert.equal(out, 'T|R {{title}}|wo-0001|[]|D|SPEC {{request}}||{{unknown}}|T|{{artifact}}|{{title:x}}');
  });

  test('the last verdict line decides', () => {
    assert.equal(parseVerdict('fine\nVERDICT: PASS'), 'pass');
    assert.equal(parseVerdict('VERDICT: PASS\nactually no\nverdict:  fail - broken'), 'fail');
    assert.equal(parseVerdict('The VERDICT: PASS is not at line start'), null);
    assert.equal(parseVerdict('VERDICT: PASSED'), null);
    assert.equal(parseVerdict(''), null);
  });
});

describe('happy path', () => {
  test('an order runs down the line and ships a commit on its own branch', async () => {
    const spec: StationConfig = { id: 'spec', kind: 'agent', prompt: 'SPEC for {{title}} / {{request}} / {{nope}}' };
    const build: StationConfig = { ...BUILD, prompt: 'BUILD {{orderId}} spec=<{{artifact:spec}}> missing=<{{artifact:ghost}}> fb=<{{feedback}}>' };
    const runner = scripted((req) => {
      if (req.meta.station === 'spec') return { text: 'criteria: {{title}} must work', costUsd: 0.25 };
      if (req.meta.kind === 'review') return { text: 'ok\nVERDICT: PASS', costUsd: 0.5 };
      req.onLog('writing feature.txt');
      writeFeature(req, 'good\n');
      return { text: 'built it', costUsd: 1 };
    });
    const { engine, store, repo, events } = rig([spec, build, VERIFY, REVIEW, SHIP], runner);
    const mainBefore = sh(repo, 'rev-parse', 'main');

    const created = engine.submit('Add feature', 'Please add feature.txt');
    assert.equal(created.id, 'wo-0001');
    assert.equal(created.status, 'queued');
    assert.equal(created.station, 'spec');
    assert.equal(engine.diff(created.id), '', 'no diff before the order is picked up');

    engine.start();
    engine.start(); // idempotent
    await engine.idle();

    const order = store.getOrder(created.id)!;
    assert.equal(order.status, 'shipped');
    assert.equal(order.station, 'ship');
    assert.equal(order.reworkCount, 0);
    assert.equal(order.error, null);
    assert.equal(order.feedback, null);
    assert.equal(order.workspace, null, 'worktree reference dropped after shipping');
    assert.ok(order.finishedAt);
    assert.equal(order.costUsd, 1.75);

    // The commit is on the order branch, authored by Foundry, and main is untouched.
    assert.equal(sh(repo, 'rev-parse', 'foundry/wo-0001'), order.commit);
    assert.equal(sh(repo, 'log', '-1', '--format=%an <%ae>', order.commit!), 'Foundry <foundry@localhost>');
    assert.equal(sh(repo, 'log', '-1', '--format=%B', order.commit!), 'Add feature\n\nWork order wo-0001');
    assert.equal(sh(repo, 'show', `${order.commit}:feature.txt`), 'good');
    assert.equal(sh(repo, 'rev-parse', 'main'), mainBefore);
    assert.equal(existsSync(join(repo, '.foundry', 'workspaces', 'wo-0001')), false, 'worktree removed');
    assert.equal(sh(repo, 'status', '--porcelain'), '', 'main checkout stays clean');

    assert.deepEqual(outcomes(store, order.id), ['spec#1:pass', 'build#1:pass', 'verify#1:pass', 'review#1:pass', 'ship#1:pass']);
    assert.match(engine.diff(order.id), /\+good/);

    // Prompts: placeholders filled, unknown left, artifact text not re-scanned.
    const prompts = Object.fromEntries(runner.calls.map((c) => [c.meta.station, c]));
    assert.equal(prompts.spec.prompt, 'SPEC for Add feature / Please add feature.txt / {{nope}}');
    assert.equal(prompts.spec.writes, false);
    assert.equal(prompts.build.prompt, 'BUILD wo-0001 spec=<criteria: {{title}} must work> missing=<> fb=<>');
    assert.equal(prompts.build.writes, true);
    assert.equal(prompts.build.cwd, join(repo, '.foundry', 'workspaces', 'wo-0001'));
    assert.equal(prompts.build.timeoutSec, 900);
    assert.equal(prompts.review.writes, false);
    assert.match(prompts.review.prompt, /^REVIEW Please add feature\.txt\n/);
    assert.match(prompts.review.prompt, /\+good/, 'review prompt carries the diff');
    assert.deepEqual(prompts.review.meta, { orderId: 'wo-0001', station: 'review', attempt: 1, kind: 'review' });

    // Events: persisted, re-emitted, in a sensible order.
    const seen = types(events, order.id);
    assert.equal(seen[0], 'order.created');
    assert.equal(seen.at(-1), 'order.shipped');
    assert.equal(seen.filter((t) => t === 'station.started').length, 5);
    assert.equal(seen.filter((t) => t === 'station.finished').length, 5);
    assert.ok(events.some((e) => e.type === 'station.log' && e.data.line === 'writing feature.txt'));
    assert.deepEqual(store.listEvents({}).map((e) => e.id), events.map((e) => e.id), 'every store event was emitted');
    assert.ok(events.some((e) => e.type === 'factory.started'));
    assert.equal(store.metrics().shipped, 1);
  });

  test('a line without a ship station completes and keeps the workspace', async () => {
    const { engine, store } = rig([BUILD, VERIFY], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('No ship', 'just build');
    await engine.idle();
    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped');
    assert.equal(order.commit, null);
    assert.ok(order.workspace && existsSync(join(order.workspace, 'feature.txt')));
  });

  test('submit validates its input and unknown orders are reported', () => {
    const { engine } = rig([BUILD, SHIP], scripted(goodHandler));
    assert.throws(() => engine.submit('', 'x'), EngineError);
    assert.throws(() => engine.submit('x', '   '), EngineError);
    for (const call of [
      () => engine.cancel('wo-9999'), () => engine.retry('wo-9999'),
      () => engine.decide('wo-9999', true), () => engine.diff('wo-9999'),
    ]) {
      assert.throws(call, (e: unknown) => e instanceof EngineError && e.code === 'not_found' && e.status === 404);
    }
  });
});

describe('rework', () => {
  test('a failing gate sends the order back with its output as feedback', async () => {
    const runner = scripted((req) => {
      writeFeature(req, req.meta.attempt === 1 ? 'bad\n' : 'good\n');
      return `attempt ${req.meta.attempt}`;
    });
    // stderr is written a moment after stdout, so the order the two pipes are read in cannot vary.
    const gate: StationConfig = {
      ...VERIFY,
      commands: [nodeCmd("console.log('checking');if(!require('fs').readFileSync('feature.txt','utf8').includes('good'))setTimeout(()=>{console.error('feature.txt is wrong');process.exitCode=3},100)")],
    };
    const { engine, store, events } = rig([BUILD, gate, SHIP], runner);
    engine.start();
    const { id } = engine.submit('Gate rework', 'make it good');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped');
    assert.equal(order.reworkCount, 1);
    assert.equal(order.feedback, null, 'feedback cleared once the gate passes');
    assert.deepEqual(outcomes(store, id), ['build#1:pass', 'verify#1:fail', 'build#2:pass', 'verify#2:pass', 'ship#1:pass']);

    const failed = store.listRuns(id)[1];
    assert.match(failed.summary!, /exited with code 3/);
    assert.match(failed.output!, /checking\nfeature\.txt is wrong\n\[exited with code 3\]/);

    assert.match(runner.calls[0].prompt, /FEEDBACK\[\]$/);
    assert.match(runner.calls[1].prompt, /FEEDBACK\[[\s\S]*feature\.txt is wrong[\s\S]*\]$/, 'rework prompt carries the gate output');

    const rework = events.filter((e) => e.type === 'order.rework');
    assert.equal(rework.length, 1);
    assert.equal(rework[0].data.from, 'verify');
    assert.equal(rework[0].data.to, 'build');
    assert.equal(rework[0].data.reworkCount, 1);
    assert.equal(store.metrics().firstPassYield, 0);
  });

  test('a failing review sends the order back; feedback survives the gate and clears at review', async () => {
    const feedbackAtVerify: Array<string | null> = [];
    let reviews = 0;
    const runner = scripted((req) => {
      if (req.meta.kind === 'review') {
        reviews++;
        return reviews === 1 ? 'No test was added.\nVERDICT: FAIL' : 'Fine now.\nVERDICT: PASS';
      }
      writeFeature(req, 'good\n');
      return 'built';
    });
    const { engine, store, events } = rig([BUILD, VERIFY, REVIEW, SHIP], runner);
    engine.on('event', (e: FactoryEvent) => {
      if (e.type === 'station.finished' && e.data.station === 'verify') feedbackAtVerify.push(store.getOrder(e.orderId!)!.feedback);
    });
    engine.start();
    const { id } = engine.submit('Review rework', 'needs a test');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped');
    assert.equal(order.reworkCount, 1);
    assert.equal(order.feedback, null);
    assert.deepEqual(outcomes(store, id), [
      'build#1:pass', 'verify#1:pass', 'review#1:fail', 'build#2:pass', 'verify#2:pass', 'review#2:pass', 'ship#1:pass',
    ]);
    assert.match(runner.calls.filter((c) => c.meta.station === 'build')[1].prompt, /FEEDBACK\[No test was added\.\nVERDICT: FAIL\]/);
    assert.equal(feedbackAtVerify[0], null);
    assert.match(feedbackAtVerify[1] ?? '', /No test was added/, 'passing verify does not clear review feedback');
    assert.equal(events.filter((e) => e.type === 'order.rework')[0].data.from, 'review');
    assert.match(store.listRuns(id)[2].summary!, /review failed: No test was added/);
  });

  test('a review without a verdict line fails', async () => {
    const runner = scripted((req) => {
      if (req.meta.kind === 'review') return 'I have thoughts but no conclusion.';
      writeFeature(req, 'good\n');
      return 'built';
    });
    const review: StationConfig = { id: 'review', kind: 'review', prompt: 'REVIEW {{diff}}' }; // no reworkTo
    const { engine, store } = rig([BUILD, review, SHIP], runner);
    engine.start();
    const { id } = engine.submit('No verdict', 'x');
    await engine.idle();
    const order = store.getOrder(id)!;
    assert.equal(order.status, 'failed');
    assert.equal(order.error, 'review: reviewer gave no verdict');
    assert.equal(store.listRuns(id).at(-1)!.summary, 'reviewer gave no verdict');
    assert.equal(sh(order.workspace!, 'rev-parse', '--abbrev-ref', 'HEAD'), 'foundry/wo-0001', 'workspace kept for inspection');
  });

  test('the rework budget is bounded', async () => {
    const runner = scripted((req) => { writeFeature(req, `bad ${req.meta.attempt}\n`); return 'built badly'; });
    const { engine, store, events } = rig([BUILD, VERIFY, SHIP], runner, { maxRework: 2 });
    engine.start();
    const { id } = engine.submit('Never passes', 'x');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'failed');
    assert.equal(order.reworkCount, 2);
    assert.equal(order.station, 'verify');
    assert.match(order.error!, /^verify: .*exited with code 1 \(rework budget of 2 exhausted\)$/);
    assert.ok(order.finishedAt);
    assert.deepEqual(outcomes(store, id), [
      'build#1:pass', 'verify#1:fail', 'build#2:pass', 'verify#2:fail', 'build#3:pass', 'verify#3:fail',
    ]);
    assert.equal(events.filter((e) => e.type === 'order.rework').length, 2);
    assert.equal(events.filter((e) => e.type === 'order.failed').length, 1);
    assert.equal(sh(engine.config.repo, 'branch', '--list', 'foundry/wo-0001').replace(/^[+* ]+/, ''), 'foundry/wo-0001');
  });

  test('a writes station that changes nothing fails and reworks to itself', async () => {
    const runner = scripted((req) => {
      if (req.meta.attempt >= 2) writeFeature(req, 'good\n');
      return 'I did something, honest';
    });
    const { engine, store } = rig([BUILD, VERIFY, SHIP], runner);
    engine.start();
    const first = engine.submit('Lazy first time', 'x');
    await engine.idle();
    assert.equal(store.getOrder(first.id)!.status, 'shipped');
    assert.equal(store.getOrder(first.id)!.reworkCount, 1);
    assert.deepEqual(outcomes(store, first.id).slice(0, 2), ['build#1:fail', 'build#2:pass']);
    assert.match(store.listRuns(first.id)[0].summary!, /nothing was built/);
    assert.match(runner.calls[1].prompt, /FEEDBACK\[.*without changing any files/);

    const lazy = rig([BUILD, SHIP], scripted(() => 'nothing'), { maxRework: 1 });
    lazy.engine.start();
    const second = lazy.engine.submit('Always lazy', 'x');
    await lazy.engine.idle();
    assert.equal(lazy.store.getOrder(second.id)!.status, 'failed');
    assert.deepEqual(outcomes(lazy.store, second.id), ['build#1:fail', 'build#2:fail']);
  });

  test('a runner that throws fails the order with the error', async () => {
    const runner = scripted(() => { throw Object.assign(new Error('model exploded\nstack line'), { costUsd: 0.5 }); });
    const { engine, store } = rig([BUILD, VERIFY, SHIP], runner);
    engine.start();
    const { id } = engine.submit('Boom', 'x');
    await engine.idle();
    const order = store.getOrder(id)!;
    assert.equal(order.status, 'failed');
    assert.equal(order.error, 'build: model exploded');
    assert.equal(order.costUsd, 0.5, 'cost spent before the failure is kept');
    assert.deepEqual(outcomes(store, id), ['build#1:error']);
  });

  test('a gate passes its env to the commands, next to FOUNDRY_ORDER and FOUNDRY_STATION', async () => {
    const check = nodeCmd("const e=process.env;console.log([e.GATE_FLAVOUR,e.FOUNDRY_ORDER,e.FOUNDRY_STATION].join('/'))");
    const gate: StationConfig = { id: 'verify', kind: 'gate', commands: [check], env: { GATE_FLAVOUR: 'vanilla' } };
    const { engine, store } = rig([BUILD, gate, SHIP], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('Gate env', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'shipped', store.getOrder(id)!.error ?? '');
    assert.match(store.listRuns(id).find((r) => r.station === 'verify')!.output!, new RegExp(`vanilla/${id}/verify\\r?\\n\\[exit 0\\]`));
  });

  test('a gate command that times out fails the gate', async () => {
    const gate: StationConfig = { id: 'verify', kind: 'gate', commands: [sleepCmd(30)], timeoutSec: 1 };
    const { engine, store } = rig([BUILD, gate, SHIP], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('Slow gate', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'failed');
    assert.match(store.getOrder(id)!.error!, /timed out after 1s/);
  });
});

describe('human station', () => {
  const HUMAN: StationConfig = { id: 'approve', kind: 'human', reworkTo: 'build' };

  test('approve releases the order to the next station', async () => {
    const { engine, store, events } = rig([BUILD, HUMAN, SHIP], scripted(goodHandler), { concurrency: 1 });
    engine.start();
    const a = engine.submit('Needs approval', 'x');
    const b = engine.submit('Second', 'y');
    await engine.idle();

    // Both wait for a human even with one slot: waiting does not hold the slot.
    assert.equal(store.getOrder(a.id)!.status, 'awaiting_human');
    assert.equal(store.getOrder(b.id)!.status, 'awaiting_human');
    assert.equal(store.getOrder(a.id)!.station, 'approve');
    assert.deepEqual(outcomes(store, a.id), ['build#1:pass', 'approve#1:null']);
    assert.ok(events.some((e) => e.type === 'order.awaiting_human' && e.orderId === a.id));
    assert.match(engine.diff(a.id), /\+good/, 'uncommitted workspace changes show in the diff');

    assert.throws(() => engine.decide(a.id, 'yes' as unknown as boolean), EngineError);
    const decided = engine.decide(a.id, true, 'ship it');
    assert.equal(decided.status, 'queued');
    assert.equal(decided.station, 'ship');
    await engine.idle();

    assert.equal(store.getOrder(a.id)!.status, 'shipped');
    const run = store.listRuns(a.id)[1];
    assert.equal(run.outcome, 'pass');
    assert.equal(run.summary, 'approved: ship it');
    assert.throws(() => engine.decide(a.id, true), (e: unknown) => e instanceof EngineError && e.code === 'invalid_state');
    assert.equal(store.getOrder(b.id)!.status, 'awaiting_human', 'the other order is untouched');
  });

  test('reject feeds the note back as rework, then fails once the budget is gone', async () => {
    const runner = scripted(goodHandler);
    const { engine, store } = rig([BUILD, HUMAN, SHIP], runner, { maxRework: 1 });
    engine.start();
    const { id } = engine.submit('Picky human', 'x');
    await engine.idle();

    const back = engine.decide(id, false, 'use tabs, not spaces');
    assert.equal(back.status, 'queued');
    assert.equal(back.station, 'build');
    assert.equal(back.reworkCount, 1);
    assert.equal(back.feedback, 'use tabs, not spaces');
    await engine.idle();

    assert.match(runner.calls[1].prompt, /FEEDBACK\[use tabs, not spaces\]/);
    assert.equal(store.getOrder(id)!.status, 'awaiting_human');
    assert.deepEqual(outcomes(store, id), ['build#1:pass', 'approve#1:fail', 'build#2:pass', 'approve#2:null']);

    const failed = engine.decide(id, false);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /^approve: rejected by human reviewer \(rework budget of 1 exhausted\)$/);
    assert.equal(store.listRuns(id).at(-1)!.outcome, 'fail');
    await engine.idle();
  });

  test('approval clears the feedback a rejection produced; a waiting order can be cancelled', async () => {
    const { engine, store } = rig([BUILD, HUMAN, SHIP], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('Reject then approve', 'x');
    await engine.idle();
    engine.decide(id, false, 'nope');
    await engine.idle();
    assert.equal(store.getOrder(id)!.feedback, 'nope');
    const approved = engine.decide(id, true);
    assert.equal(approved.feedback, null);

    const other = engine.submit('Cancelled while waiting', 'x');
    await engine.idle();
    assert.equal(store.getOrder(other.id)!.status, 'awaiting_human');
    assert.equal(engine.cancel(other.id).status, 'cancelled');
    assert.deepEqual(outcomes(store, other.id), ['build#1:pass', 'approve#1:cancelled']);
    assert.throws(() => engine.decide(other.id, true), EngineError);
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'shipped');
  });
});

describe('cancel and retry', () => {
  test('cancel aborts the in-flight run and keeps the workspace', async () => {
    let signal: AbortSignal | null = null;
    const runner = scripted((req) => {
      signal = req.signal;
      writeFeature(req, 'half done\n');
      return hang(req);
    });
    const { engine, store, events } = rig([BUILD, VERIFY, SHIP], runner);
    engine.start();
    const { id } = engine.submit('Cancel me', 'x');
    await until(engine, (e) => e.type === 'station.started' && e.orderId === id);
    await new Promise((r) => setTimeout(r, 20));

    const cancelled = engine.cancel(id);
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.finishedAt);
    assert.equal(signal!.aborted, true, 'runner signal aborted');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'cancelled', 'the settling worker did not overwrite the cancel');
    assert.equal(order.station, 'build');
    assert.deepEqual(outcomes(store, id), ['build#1:cancelled']);
    assert.equal(readFileSync(join(order.workspace!, 'feature.txt'), 'utf8'), 'half done\n', 'workspace kept');
    assert.equal(types(events, id).filter((t) => t === 'order.cancelled').length, 1);
    assert.equal(types(events, id).includes('order.failed'), false);
    assert.throws(() => engine.cancel(id), (e: unknown) => e instanceof EngineError && e.code === 'invalid_state' && e.status === 409);
  });

  test('cancel kills a running gate command', async () => {
    const gate: StationConfig = { id: 'verify', kind: 'gate', commands: [sleepCmd(30)] };
    const { engine, store } = rig([BUILD, gate, SHIP], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('Cancel in gate', 'x');
    await until(engine, (e) => e.type === 'station.started' && e.data.station === 'verify');
    const t0 = Date.now();
    engine.cancel(id);
    await engine.idle();
    assert.ok(Date.now() - t0 < 5000, 'the gate did not run to completion');
    assert.equal(store.getOrder(id)!.status, 'cancelled');
    assert.deepEqual(outcomes(store, id), ['build#1:pass', 'verify#1:cancelled']);
  });

  test('a queued order can be cancelled before it starts', async () => {
    const runner = scripted(goodHandler);
    const { engine, store } = rig([BUILD, SHIP], runner);
    const { id } = engine.submit('Never started', 'x'); // engine not started yet
    assert.equal(engine.cancel(id).status, 'cancelled');
    engine.start();
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'cancelled');
    assert.equal(runner.calls.length, 0);
    assert.equal(store.listRuns(id).length, 0);
  });

  test('retry re-queues a cancelled order immediately, without overlapping the old run', async () => {
    let live = 0;
    let maxLive = 0;
    const runner = scripted(async (req) => {
      live++;
      maxLive = Math.max(maxLive, live);
      try {
        if (req.meta.attempt === 1) {
          // Settles late: the old run is still winding down when retry is called.
          await new Promise<void>((resolve) => req.signal.addEventListener('abort', () => setTimeout(resolve, 80), { once: true }));
          throw new Error('late failure after abort');
        }
        writeFeature(req, 'good\n');
        return 'built';
      } finally {
        live--;
      }
    });
    const { engine, store } = rig([BUILD, VERIFY, SHIP], runner);
    engine.start();
    const { id } = engine.submit('Cancel then retry', 'x');
    await until(engine, (e) => e.type === 'station.started');
    await new Promise((r) => setTimeout(r, 10));
    engine.cancel(id);
    const retried = engine.retry(id);
    assert.equal(retried.status, 'queued');
    assert.equal(retried.finishedAt, null);
    await engine.idle();

    assert.equal(store.getOrder(id)!.status, 'shipped');
    assert.equal(maxLive, 1, 'the new run waited for the aborted one to settle');
    assert.deepEqual(outcomes(store, id), ['build#1:cancelled', 'build#2:pass', 'verify#1:pass', 'ship#1:pass']);
  });

  test('retry restarts a failed order with a fresh budget, optionally from another station', async () => {
    let fixed = false;
    const runner = scripted((req) => { writeFeature(req, fixed ? 'good\n' : 'bad\n'); return 'built'; });
    const { engine, store, events } = rig([BUILD, VERIFY, SHIP], runner, { maxRework: 1 });
    engine.start();
    const { id } = engine.submit('Retry me', 'x');
    await engine.idle();
    const failed = store.getOrder(id)!;
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reworkCount, 1);
    assert.equal(failed.station, 'verify');

    assert.throws(() => engine.retry(id, 'nowhere'), (e: unknown) => e instanceof EngineError && e.code === 'invalid');
    assert.equal(store.getOrder(id)!.status, 'failed');

    // Default: resume at the station it failed at (still failing: the file is still bad).
    const again = engine.retry(id);
    assert.equal(again.status, 'queued');
    assert.equal(again.station, 'verify');
    assert.equal(again.error, null);
    assert.equal(again.reworkCount, 0);
    assert.equal(again.finishedAt, null);
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'failed');

    fixed = true;
    const fromBuild = engine.retry(id, 'build');
    assert.equal(fromBuild.station, 'build');
    assert.throws(() => engine.retry(id), (e: unknown) => e instanceof EngineError && e.code === 'invalid_state');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped');
    assert.equal(order.reworkCount, 0);
    assert.equal(order.error, null);
    assert.equal(events.filter((e) => e.type === 'order.retried').length, 2);
    assert.match(runner.calls.at(-1)!.prompt, /FEEDBACK\[[\s\S]*exited with code 1/, 'the retry still sees why it failed');
    assert.throws(() => engine.retry(id), EngineError);
  });
});

describe('durability', () => {
  test('a second engine over the same store recovers a crashed order', async () => {
    const repo = makeRepo();
    const dbFile = join(root, `crash-${repoSeq}.db`);
    const line = [BUILD, VERIFY, SHIP];

    // First process: dies while build is in flight.
    const store1 = new Store(dbFile);
    const first = rig(line, scripted((req) => { writeFeature(req, 'half\n'); return hang(req); }), {}, repo, store1);
    first.engine.start();
    const { id } = first.engine.submit('Survive a crash', 'x');
    await until(first.engine, (e) => e.type === 'station.started');
    await new Promise((r) => setTimeout(r, 20));
    await first.engine.stop();
    // Put the store back the way a hard crash leaves it: order running, run open, worktree gone.
    store1.updateOrder(id, { status: 'running' });
    const dangling = store1.startRun(id, 'build');
    const workspace = store1.getOrder(id)!.workspace!;
    store1.close();
    removePath(workspace);

    const store2 = new Store(dbFile);
    assert.equal(store2.getOrder(id)!.status, 'running');
    const second = rig(line, scripted(goodHandler), {}, repo, store2);
    second.engine.start();
    await second.engine.idle();

    const order = store2.getOrder(id)!;
    assert.equal(order.status, 'shipped');
    const runs = store2.listRuns(id);
    const interrupted = runs.find((r) => r.id === dangling.id)!;
    assert.equal(interrupted.outcome, 'error');
    assert.equal(interrupted.summary, 'interrupted');
    assert.equal(runs.every((r) => r.outcome !== null), true);
    assert.deepEqual(outcomes(store2, id).slice(-3), ['build#3:pass', 'verify#1:pass', 'ship#1:pass']);
    const recovered = second.events.filter((e) => e.type === 'order.recovered');
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].data.station, 'build');
    assert.ok(second.events.some((e) => e.type === 'station.log' && /recreated/.test(String(e.data.line))));
    assert.equal(sh(repo, 'show', `${order.commit}:feature.txt`), 'good');
  });

  test('recovery re-attaches to an order branch that already has commits', async () => {
    const repo = makeRepo();
    const store = new Store(':memory:');
    const order = store.createOrder('Half shipped', 'x', 'build');
    // A previous process committed on the order branch, then died at verify.
    const ws = join(repo, '.foundry', 'workspaces', order.id);
    sh(repo, 'worktree', 'add', '--quiet', '-b', order.branch, ws, 'main');
    writeFileSync(join(ws, 'feature.txt'), 'good\n');
    sh(ws, 'add', '-A');
    sh(ws, 'commit', '--quiet', '-m', 'wip');
    removePath(ws);
    store.updateOrder(order.id, { status: 'running', station: 'verify', workspace: ws });
    store.startRun(order.id, 'verify');

    const runner = scripted(goodHandler);
    const { engine } = rig([BUILD, VERIFY, SHIP], runner, {}, repo, store);
    engine.start();
    await engine.idle();
    const done = store.getOrder(order.id)!;
    assert.equal(done.status, 'shipped', done.error ?? '');
    assert.equal(runner.calls.length, 0, 'build was not repeated');
    assert.deepEqual(outcomes(store, order.id), ['verify#1:error', 'verify#2:pass', 'ship#1:pass']);
    assert.equal(done.commit, sh(repo, 'rev-parse', order.branch));
  });

  test('awaiting-human orders survive a restart untouched', async () => {
    const repo = makeRepo();
    const store = new Store(':memory:');
    const line: StationConfig[] = [BUILD, { id: 'approve', kind: 'human' }, SHIP];
    const first = rig(line, scripted(goodHandler), {}, repo, store);
    first.engine.start();
    const { id } = first.engine.submit('Wait for me', 'x');
    await first.engine.idle();
    await first.engine.stop();
    assert.equal(store.getOrder(id)!.status, 'awaiting_human');

    const second = new Engine(makeConfig(repo, line), store, { runners: { mock: scripted(goodHandler) }, pollMs: 25 });
    try {
      second.start();
      await second.idle();
      assert.equal(store.getOrder(id)!.status, 'awaiting_human');
      assert.deepEqual(outcomes(store, id), ['build#1:pass', 'approve#1:null']);
      second.decide(id, true);
      await second.idle();
      assert.equal(store.getOrder(id)!.status, 'shipped');
    } finally {
      await second.stop();
    }
  });

  test('stop() aborts in-flight work, settles, and a restart resumes it', async () => {
    let allowFinish = false;
    const runner = scripted((req) => {
      if (!allowFinish) return hang(req);
      writeFeature(req, 'good\n');
      return 'built';
    });
    const { engine, store, events } = rig([BUILD, VERIFY, SHIP], runner, { concurrency: 1 });
    engine.start();
    const a = engine.submit('In flight', 'x');
    const b = engine.submit('Still queued', 'y');
    await until(engine, (e) => e.type === 'station.started');
    await new Promise((r) => setTimeout(r, 10));

    const stopping = engine.stop();
    assert.equal(engine.stop(), stopping, 'stop is idempotent while stopping');
    await stopping;
    await engine.idle(); // resolves: nothing is running and nothing will be picked up

    assert.equal(store.getOrder(a.id)!.status, 'queued');
    assert.equal(store.getOrder(a.id)!.station, 'build');
    assert.equal(store.getOrder(b.id)!.status, 'queued');
    assert.deepEqual(outcomes(store, a.id), ['build#1:cancelled']);
    assert.match(store.listRuns(a.id)[0].summary!, /factory stopped/);
    assert.ok(events.some((e) => e.type === 'factory.stopped'));
    const countAfterStop = events.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(events.length, countAfterStop, 'nothing happens after stop');
    assert.equal(runner.calls.length, 1, 'the queued order was not started during stop');

    allowFinish = true;
    engine.start();
    await engine.idle();
    assert.equal(store.getOrder(a.id)!.status, 'shipped');
    assert.equal(store.getOrder(b.id)!.status, 'shipped');
    await engine.stop();
    await engine.stop(); // stopping a stopped engine is a no-op
  });

  test('orders queued by another process are picked up by polling', async () => {
    const { engine, store } = rig([BUILD, SHIP], scripted(goodHandler));
    engine.start();
    await engine.idle();
    const order = store.createOrder('From the CLI', 'x', 'build'); // not via engine.submit
    await until(engine, (e) => e.type === 'order.shipped' && e.orderId === order.id);
    await engine.idle();
    assert.equal(store.getOrder(order.id)!.status, 'shipped');
  });

  test('a listener that throws does not wedge the line', async () => {
    const { engine, store } = rig([BUILD, VERIFY, SHIP], scripted(goodHandler));
    engine.on('event', () => { throw new Error('bad listener'); });
    engine.start();
    const { id } = engine.submit('Robust', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'shipped');
  });

  test('a missing base branch fails the order instead of hanging it', async () => {
    const { engine, store } = rig([BUILD, SHIP], scripted(goodHandler), { baseBranch: 'does-not-exist' });
    engine.start();
    const { id } = engine.submit('No base', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'failed');
    assert.match(store.getOrder(id)!.error!, /does-not-exist/);
  });
});

describe('concurrency', () => {
  test('never works more orders than config.concurrency, oldest first', async () => {
    let live = 0;
    let maxLive = 0;
    // The first agent call stays live until a second one has started (or 10 s
    // pass), so the overlap does not depend on how fast this machine creates
    // the second order's worktree: Windows runners can take longer than any
    // fixed short delay.
    let overlapped = false;   // a second call has started, or the first one is waiting for it
    let secondStarted: () => void = () => {};
    const runner = scripted(async (req) => {
      live++;
      maxLive = Math.max(maxLive, live);
      if (live >= 2) {
        overlapped = true;
        secondStarted();
      } else if (!overlapped) {
        overlapped = true;   // only the first call waits; without a second one the assertion below fails
        let timer: NodeJS.Timeout | undefined;
        await new Promise<void>((r) => { secondStarted = r; timer = setTimeout(r, 10_000); });
        clearTimeout(timer);
      }
      await new Promise((r) => setTimeout(r, 30));
      live--;
      if (req.meta.kind === 'review') return 'VERDICT: PASS';
      writeFeature(req, 'good\n');
      return 'built';
    });
    const { engine, store, events } = rig([BUILD, VERIFY, REVIEW, SHIP], runner, { concurrency: 2 });
    const ids = ['a', 'b', 'c', 'd', 'e'].map((t) => engine.submit(`Order ${t}`, 'x').id);
    engine.start();
    let maxRunning = 0;
    engine.on('event', () => {
      maxRunning = Math.max(maxRunning, store.listOrders().filter((o) => o.status === 'running').length);
    });
    await engine.idle();

    assert.equal(maxLive, 2, 'exactly the configured number ran at once');
    assert.ok(maxRunning <= 2);
    const startOrder = events.filter((e) => e.type === 'order.started').map((e) => e.orderId);
    assert.deepEqual(startOrder, ids, 'picked up oldest first');
    for (const id of ids) assert.equal(store.getOrder(id)!.status, 'shipped');
    const m = store.metrics();
    assert.equal(m.shipped, 5);
    assert.equal(m.running + m.queued, 0);
  });

  test('a cancelled slot is reused', async () => {
    const runner = scripted((req) => {
      if (req.meta.orderId === 'wo-0001') return hang(req);
      writeFeature(req, 'good\n');
      return 'built';
    });
    const { engine, store } = rig([BUILD, SHIP], runner, { concurrency: 1 });
    engine.start();
    const a = engine.submit('Stuck', 'x');
    const b = engine.submit('Waiting', 'y');
    await until(engine, (e) => e.type === 'station.started');
    assert.equal(store.getOrder(b.id)!.status, 'queued');
    engine.cancel(a.id);
    await engine.idle();
    assert.equal(store.getOrder(a.id)!.status, 'cancelled');
    assert.equal(store.getOrder(b.id)!.status, 'shipped');
  });
});

describe('ship', () => {
  const MERGE: StationConfig = { id: 'ship', kind: 'ship', shipMode: 'merge' };

  test('merge mode lands the commit on the base branch', async () => {
    const { engine, store, repo } = rig([BUILD, VERIFY, MERGE], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('Merge me', 'x');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped', order.error ?? '');
    assert.equal(sh(repo, 'rev-parse', 'main'), order.commit, 'fast-forwarded');
    assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'good\n', 'main checkout updated');
    assert.equal(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.match(store.listRuns(id).at(-1)!.summary!, /^merged [0-9a-f]{10} into main$/);
    assert.match(engine.diff(id), /\+good/, 'diff still available after the merge');
    assert.equal(existsSync(join(repo, '.foundry', 'workspaces', id)), false);
  });

  test('merge mode creates a merge commit when the base branch moved', async () => {
    const { engine, store, repo } = rig([BUILD, { id: 'approve', kind: 'human' }, MERGE], scripted(goodHandler));
    engine.start();
    const { id } = engine.submit('Diverged', 'x');
    await engine.idle();
    writeFileSync(join(repo, 'other.txt'), 'meanwhile\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '--quiet', '-m', 'meanwhile on main');
    engine.decide(id, true);
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped', order.error ?? '');
    assert.notEqual(sh(repo, 'rev-parse', 'main'), order.commit);
    assert.equal(sh(repo, 'merge-base', '--is-ancestor', order.commit!, 'main') , '');
    assert.equal(sh(repo, 'log', '-1', '--format=%an', 'main'), 'Foundry');
    assert.ok(existsSync(join(repo, 'feature.txt')) && existsSync(join(repo, 'other.txt')));
  });

  test('merge mode refuses a dirty main checkout; the branch keeps the commit and retry ships it', async () => {
    const { engine, store, repo } = rig([BUILD, VERIFY, MERGE], scripted(goodHandler));
    writeFileSync(join(repo, 'app.txt'), 'v2 (uncommitted)\n');
    const mainBefore = sh(repo, 'rev-parse', 'main');
    engine.start();
    const { id } = engine.submit('Dirty main', 'x');
    await engine.idle();

    const failed = store.getOrder(id)!;
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /^ship: main checkout has uncommitted changes; not merging/);
    assert.equal(failed.commit, null);
    assert.equal(sh(repo, 'rev-parse', 'main'), mainBefore, 'base branch untouched');
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'v2 (uncommitted)\n', 'local edits untouched');
    assert.equal(sh(repo, 'show', 'foundry/wo-0001:feature.txt'), 'good', 'the order branch holds the commit');
    assert.equal(sh(repo, 'log', '-1', '--format=%s', 'foundry/wo-0001'), 'Dirty main');
    assert.match(store.listRuns(id).at(-1)!.output!, /Committed [0-9a-f]{40} on foundry\/wo-0001/);

    sh(repo, 'checkout', '--quiet', '--', 'app.txt');
    engine.retry(id);
    await engine.idle();
    const shipped = store.getOrder(id)!;
    assert.equal(shipped.status, 'shipped', shipped.error ?? '');
    assert.equal(sh(repo, 'rev-parse', 'main'), shipped.commit);
    assert.equal(sh(repo, 'rev-parse', 'foundry/wo-0001'), shipped.commit, 'no second commit was needed');
  });

  test('merge mode refuses when the main checkout is on another branch', async () => {
    const { engine, store, repo } = rig([BUILD, MERGE], scripted(goodHandler));
    sh(repo, 'checkout', '--quiet', '-b', 'side');
    engine.start();
    const { id } = engine.submit('Wrong branch', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'failed');
    assert.match(store.getOrder(id)!.error!, /main checkout is on "side", not "main"/);
    assert.equal(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'side');
  });

  test('shipping with nothing to commit fails', async () => {
    const { engine, store } = rig([{ id: 'think', kind: 'agent', prompt: 'think about {{title}}' }, SHIP], scripted(() => 'thought'));
    engine.start();
    const { id } = engine.submit('Empty', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'failed');
    assert.match(store.getOrder(id)!.error!, /^ship: nothing to ship/);
  });
});

// ------------------------------------------------- regressions from review

const MERGE_SHIP: StationConfig = { id: 'ship', kind: 'ship', shipMode: 'merge' };

// A git hook that just takes `seconds`. Git runs hooks with its own sh on
// every platform (Git for Windows bundles one), so the hook is an sh script;
// the waiting is done by Node, because `sleep` need not be on PATH there.
function installHook(repo: string, name: string, seconds: number): void {
  const file = join(repo, '.git', 'hooks', name);
  const node = process.execPath.replace(/\\/g, '/');
  writeFileSync(file, `#!/bin/sh\n"${node}" -e "setTimeout(() => {}, ${seconds * 1000})"\n`);
  chmodSync(file, 0o755);
}

async function waitUntil(what: string, probe: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('merge-mode ship is re-runnable', () => {
  test('a crash after the merge landed: the re-run ship sees the work is already in base', async () => {
    const repo = makeRepo();
    const store = new Store(':memory:');
    const first = rig([BUILD, MERGE_SHIP], scripted(goodHandler), {}, repo, store);
    first.engine.start();
    const { id } = first.engine.submit('Merged then crashed', 'x');
    await first.engine.idle();
    const shipped = store.getOrder(id)!;
    assert.equal(shipped.status, 'shipped', shipped.error ?? '');
    const tip = sh(repo, 'rev-parse', shipped.branch);
    assert.equal(sh(repo, 'rev-parse', 'main'), tip);
    assert.notEqual(shipped.baseSha, tip, 'the fork point was recorded before the merge');
    await first.engine.stop();

    // What a kill between `git merge` and recording the result leaves behind.
    store.updateOrder(id, { status: 'running', station: 'ship', commit: null });
    store.startRun(id, 'ship');

    const second = rig([BUILD, MERGE_SHIP], scripted(goodHandler), {}, repo, store);
    second.engine.start();
    await second.engine.idle();
    const again = store.getOrder(id)!;
    assert.equal(again.status, 'shipped', again.error ?? '');
    assert.equal(again.commit, tip);
    assert.equal(again.workspace, null);
    const last = store.listRuns(id).at(-1)!;
    assert.equal(last.outcome, 'pass');
    assert.match(last.summary!, /already merged into main/);
    assert.equal(sh(repo, 'rev-parse', 'main'), tip, 'nothing new was committed or merged');
  });

  for (const how of ['stop', 'cancel'] as const) {
    test(`${how}() while the merge is in flight: the order is recorded as shipped`, async () => {
      const { engine, store, repo, events } = rig([BUILD, MERGE_SHIP], scripted(goodHandler));
      installHook(repo, 'post-merge', 1);   // holds the merge open after main has the work
      engine.start();
      const { id } = engine.submit('Interrupted merge', 'x');
      await waitUntil('the merge to land on main', () => existsSync(join(repo, 'feature.txt')));
      assert.equal(store.getOrder(id)!.status, 'running');

      if (how === 'stop') await engine.stop();
      else {
        assert.equal(engine.cancel(id).status, 'cancelled');
        await engine.idle();
      }

      const order = store.getOrder(id)!;
      assert.equal(order.status, 'shipped', 'main has the merge, so the audit trail says shipped');
      assert.equal(order.commit, sh(repo, 'rev-parse', 'main'));
      assert.equal(order.workspace, null);
      assert.deepEqual(outcomes(store, id), ['build#1:pass', 'ship#1:pass']);
      assert.ok(events.some((e) => e.type === 'station.log' && /already merged into main/.test(String(e.data.line))));
      assert.ok(events.some((e) => e.type === 'order.shipped' && e.orderId === id));
    });
  }

  test('a cancel that arrives while the order waits for its turn to merge is honoured', async () => {
    const line: StationConfig[] = [BUILD, { id: 'approve', kind: 'human' }, MERGE_SHIP];
    const { engine, store, repo } = rig(line, scripted((req) => {
      writeFileSync(join(req.cwd, `${req.meta.orderId}.txt`), 'good\n');
      return 'built';
    }));
    installHook(repo, 'post-merge', 1);
    engine.start();
    const a = engine.submit('First in the queue', 'x');
    const b = engine.submit('Cancelled in the queue', 'y');
    await engine.idle();
    engine.decide(a.id, true);
    await waitUntil('the first merge to land', () => existsSync(join(repo, `${a.id}.txt`)));
    engine.decide(b.id, true);
    await until(engine, (e) => e.type === 'station.started' && e.orderId === b.id && e.data.station === 'ship');
    await new Promise((r) => setTimeout(r, 200));   // b has committed and is queued behind a's merge
    engine.cancel(b.id);
    await engine.idle();
    assert.equal(store.getOrder(a.id)!.status, 'shipped');
    assert.equal(store.getOrder(b.id)!.status, 'cancelled');
    assert.equal(existsSync(join(repo, `${b.id}.txt`)), false, 'the cancelled order was not merged');
  });
});

describe('concurrent merge-mode ships', () => {
  test('two orders shipping at once merge one after the other', async () => {
    const line: StationConfig[] = [BUILD, { id: 'approve', kind: 'human' }, MERGE_SHIP];
    const { engine, store, repo } = rig(line, scripted((req) => {
      writeFileSync(join(req.cwd, `${req.meta.orderId}.txt`), 'good\n');
      return 'built';
    }));
    engine.start();
    const a = engine.submit('Left', 'x');
    const b = engine.submit('Right', 'y');
    await engine.idle();
    // main moves on, so both merges are real (non-fast-forward) merges, and slow ones.
    writeFileSync(join(repo, 'other.txt'), 'meanwhile\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '--quiet', '-m', 'meanwhile on main');
    installHook(repo, 'pre-merge-commit', 0.5);
    engine.decide(a.id, true);
    engine.decide(b.id, true);
    await engine.idle();

    for (const { id } of [a, b]) {
      const order = store.getOrder(id)!;
      assert.equal(order.status, 'shipped', `${id}: ${order.error ?? ''}`);
      assert.equal(readFileSync(join(repo, `${id}.txt`), 'utf8'), 'good\n');
    }
    assert.equal(sh(repo, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(sh(repo, 'rev-list', '--count', '--merges', 'main'), '2');
  });

  test('a conflicting merge is aborted and leaves the main checkout clean', async () => {
    const line: StationConfig[] = [BUILD, { id: 'approve', kind: 'human' }, MERGE_SHIP];
    const { engine, store, repo } = rig(line, scripted((req) => {
      writeFileSync(join(req.cwd, 'app.txt'), 'from the order\n');
      return 'built';
    }));
    engine.start();
    const { id } = engine.submit('Conflict', 'x');
    await engine.idle();
    writeFileSync(join(repo, 'app.txt'), 'from main\n');
    sh(repo, 'commit', '--quiet', '-am', 'main edits the same line');
    const mainBefore = sh(repo, 'rev-parse', 'main');
    engine.decide(id, true);
    await engine.idle();
    const order = store.getOrder(id)!;
    assert.equal(order.status, 'failed');
    assert.match(order.error!, /could not merge foundry\/wo-0001 into main/);
    assert.equal(sh(repo, 'rev-parse', 'main'), mainBefore);
    assert.equal(sh(repo, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(existsSync(join(repo, '.git', 'MERGE_HEAD')), false);
  });
});

describe('one engine per database', () => {
  test('a second engine on the same database refuses to start until the first stops', async () => {
    const repo = makeRepo();
    const dbFile = join(root, `lock-${repoSeq}.db`);
    const store1 = new Store(dbFile);
    const store2 = new Store(dbFile);
    const runner1 = scripted((req) => { writeFeature(req, 'good\n'); return hang(req); });
    const first = rig([BUILD, SHIP], runner1, {}, repo, store1);
    const runner2 = scripted(goodHandler);
    const second = rig([BUILD, SHIP], runner2, {}, repo, store2);
    first.engine.start();
    const { id } = first.engine.submit('Mine', 'x');
    await until(first.engine, (e) => e.type === 'station.started');

    assert.throws(() => second.engine.start(), (err: unknown) =>
      err instanceof EngineError && err.code === 'invalid_state' && /already running/.test(err.message));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runner2.calls.length, 0, 'the second engine did not touch the order');
    assert.deepEqual(outcomes(store1, id), ['build#1:null'], 'the live run was not closed as interrupted');
    assert.equal(second.events.length, 0);

    await first.engine.stop();
    second.engine.start();   // the slot is free again
    await second.engine.idle();
    assert.equal(store2.getOrder(id)!.status, 'shipped');
    await second.engine.stop();
    store1.close();
    store2.close();
  });

  test('the lock of a process that died is taken over', async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid!;   // has exited: nobody has this pid now
    const { engine, store } = rig([BUILD, SHIP], scripted(goodHandler));
    assert.deepEqual(store.claimEngine({ pid: dead, token: 'ghost' }, () => true), { ok: true });
    engine.start();
    const { id } = engine.submit('After a crash', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'shipped');
    assert.equal(store.engineLock()!.pid, process.pid);
    await engine.stop();
    assert.equal(store.engineLock(), null, 'stop() gives the slot back');
  });

  test('a lock left by a killed process does not block the repository, even when its pid is in use again', async () => {
    // What a forced kill or a Windows logoff leaves behind: the row of an engine that never released
    // it, with a fresh heartbeat. Windows hands pids out again quickly, so "a process with that pid
    // exists" says nothing; here the pid belongs to an unrelated live process.
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const gone = new Promise((done) => { other.on('exit', done); });
    try {
      const dbFile = join(root, `reused-pid-${++repoSeq}.db`);
      const store = new Store(dbFile);
      assert.deepEqual(store.claimEngine({ pid: other.pid!, token: 'ghost' }, () => true), { ok: true });
      assert.equal(store.engineLock()!.pid, other.pid);
      const { engine } = rig([BUILD, SHIP], scripted(goodHandler), {}, makeRepo(), store);
      engine.start();   // must not throw "already running"
      assert.equal(store.engineLock()!.pid, process.pid);
      const { id } = engine.submit('After a kill', 'x');
      await engine.idle();
      assert.equal(store.getOrder(id)!.status, 'shipped');
    } finally {
      other.kill();
      await gone;
    }
  });

  test('an engine in another process holds the repository until that process dies, then it is free at once', { timeout: 60_000 }, async () => {
    const repo = makeRepo();
    const dbFile = join(root, `other-process-${repoSeq}.db`);
    const script = join(root, `holder-${repoSeq}.mjs`);
    const src = (name: string): string => JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', name)).href);
    writeFileSync(script, `
import { Engine } from ${src('engine.ts')};
import { Store } from ${src('store.ts')};
const [db, repo] = process.argv.slice(2);
const store = new Store(db);
const engine = new Engine({
  name: 'holder', repo, baseBranch: 'main', concurrency: 1, maxRework: 1, runner: 'mock',
  runners: { mock: { type: 'mock' } }, line: [{ id: 'ship', kind: 'ship', shipMode: 'branch' }],
}, store);
engine.start();
process.stdout.write('started\\n');
setInterval(() => {}, 1000);
`);
    const holder = spawn(process.execPath, ['--no-warnings', script, dbFile, repo], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    holder.stdout.on('data', (c: Buffer) => { output += c.toString(); });
    holder.stderr.on('data', (c: Buffer) => { output += c.toString(); });
    const exited = new Promise<void>((done) => { holder.on('exit', () => done()); });
    const store = new Store(dbFile);
    try {
      const deadline = Date.now() + 30_000;
      while (!output.includes('started')) {
        assert.ok(holder.exitCode === null && Date.now() < deadline, `the holder did not start: ${output}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      const { engine } = rig([BUILD, SHIP], scripted(goodHandler), {}, repo, store);
      assert.throws(() => engine.start(), (err: unknown) =>
        err instanceof EngineError && err.code === 'invalid_state' && err.message.includes(`process ${holder.pid}`));
      assert.equal(store.hasProcessLock(), false, 'a refused start keeps nothing');

      // Killed outright: no handler runs, the row stays behind with a heartbeat that is seconds old.
      holder.kill('SIGKILL');
      await exited;
      assert.equal(store.engineLock()!.pid, holder.pid, 'the dead engine never released its row');
      engine.start();
      assert.equal(store.engineLock()!.pid, process.pid);
      await engine.stop();
      assert.equal(store.engineLock(), null);
      assert.equal(store.hasProcessLock(), false, 'stop() gives the operating-system lock back');
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      await exited;
    }
  });

  test('an order taken by someone else between scheduling and pickup is left alone', async () => {
    const runner = scripted(goodHandler);
    const { engine, store } = rig([BUILD, SHIP], runner);
    const order = store.createOrder('Raced', 'x', 'build');
    // The other taker wins the compare-and-set as this engine is about to launch the order.
    const realClaim = store.claimOrder.bind(store);
    store.claimOrder = (id: string) => { store.updateOrder(id, { status: 'running' }); return realClaim(id); };
    engine.start();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(runner.calls.length, 0);
    assert.deepEqual(outcomes(store, order.id), []);
    store.claimOrder = realClaim;
    store.updateOrder(order.id, { status: 'cancelled' });
  });
});

describe('diff of a shipped order', () => {
  test('covers every commit of the order after a merge, not only the last one', async () => {
    let attempt = 0;
    const { engine, store, repo } = rig([BUILD, MERGE_SHIP], scripted((req) => {
      attempt++;
      writeFileSync(join(req.cwd, `file${attempt}.txt`), `content ${attempt}\n`);
      return 'built';
    }));
    writeFileSync(join(repo, 'app.txt'), 'v2 (uncommitted)\n');   // dirty main: the first ship commits but cannot merge
    engine.start();
    const { id } = engine.submit('Two commits', 'x');
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'failed');
    sh(repo, 'checkout', '--quiet', '--', 'app.txt');
    engine.retry(id, 'build');
    await engine.idle();

    const order = store.getOrder(id)!;
    assert.equal(order.status, 'shipped', order.error ?? '');
    assert.equal(order.workspace, null);
    assert.equal(sh(repo, 'rev-list', '--count', `${order.baseSha}..${order.branch}`), '2');
    for (const diff of [engine.diff(id), await engine.diffAsync(id)]) {
      assert.match(diff, /file1\.txt/);
      assert.match(diff, /\+content 1/);
      assert.match(diff, /file2\.txt/);
      assert.match(diff, /\+content 2/);
    }
    const capped = await engine.diffAsync(id, 150);
    assert.match(capped, /\[diff truncated: \d+ more bytes\]/);
    assert.ok(capped.length < engine.diff(id).length);
    await assert.rejects(engine.diffAsync('wo-9999'), EngineError);
  });

  test('without a recorded fork point, a merged order is diffed against the merge commit\'s first parent', async () => {
    let attempt = 0;
    const line: StationConfig[] = [BUILD, { id: 'approve', kind: 'human', reworkTo: 'build' }, MERGE_SHIP];
    const { engine, store, repo } = rig(line, scripted((req) => {
      attempt++;
      writeFileSync(join(req.cwd, `file${attempt}.txt`), `content ${attempt}\n`);
      return 'built';
    }));
    engine.start();
    const { id } = engine.submit('Legacy', 'x');
    await engine.idle();
    execFileSync('git', ['add', '-A'], { cwd: store.getOrder(id)!.workspace! });
    execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-qm', 'first'], { cwd: store.getOrder(id)!.workspace! });
    engine.decide(id, false, 'more');
    await engine.idle();
    writeFileSync(join(repo, 'other.txt'), 'meanwhile\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '--quiet', '-m', 'meanwhile on main');
    engine.decide(id, true);
    await engine.idle();
    assert.equal(store.getOrder(id)!.status, 'shipped', store.getOrder(id)!.error ?? '');
    store.updateOrder(id, { baseSha: null });   // an order from before the fork point was recorded
    const diff = engine.diff(id);
    assert.match(diff, /file1\.txt/);
    assert.match(diff, /file2\.txt/);
    assert.doesNotMatch(diff, /other\.txt/);
  });
});

describe('feedback at budget exhaustion', () => {
  test('"nothing was built" does not replace the review feedback the order was reworking', async () => {
    let builds = 0;
    const runner = scripted((req) => {
      if (req.meta.kind === 'review') return 'Please rename foo to bar in f.txt.\nVERDICT: FAIL';
      builds++;
      if (builds === 1) writeFeature(req, 'foo\n');
      else if (builds === 2) unlinkSync(join(req.cwd, 'feature.txt'));   // the rework attempt ends with nothing
      else writeFeature(req, 'bar\n');
      return 'built';
    });
    const { engine, store, events } = rig([BUILD, REVIEW, SHIP], runner, { maxRework: 1 });
    engine.start();
    const { id } = engine.submit('Keep the feedback', 'x');
    await engine.idle();

    const failed = store.getOrder(id)!;
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /^build: nothing was built.*rework budget of 1 exhausted/);
    assert.match(failed.feedback!, /Please rename foo to bar in f\.txt\./, 'the reviewer\'s request survives');
    assert.match(failed.feedback!, /finished without changing any files/);
    const failEvent = events.find((e) => e.type === 'order.failed')!;
    assert.equal(failEvent.data.feedbackFrom, 'review', 'the feedback still belongs to the review');

    engine.retry(id, 'build');
    await until(engine, (e) => e.type === 'station.finished' && e.data.station === 'build' && e.data.attempt === 3);
    assert.match(runner.calls.at(-1)!.prompt, /FEEDBACK\[[\s\S]*Please rename foo to bar in f\.txt\./);
    assert.match(store.getOrder(id)!.feedback ?? '', /Please rename foo to bar/, 'a passing build does not clear review feedback');
    await engine.idle();
  });
});
