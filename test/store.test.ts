import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.ts';
import { cleanup, tmpRoot } from './helpers.ts';

function mem(): Store { return new Store(':memory:'); }

test('createOrder assigns monotonic wo-NNNN ids and sane defaults', () => {
  const s = mem();
  const before = Date.now();
  const a = s.createOrder('First', 'do the first thing', 'spec');
  const b = s.createOrder('Second', 'do the second thing', 'spec');
  assert.equal(a.id, 'wo-0001');
  assert.equal(b.id, 'wo-0002');
  assert.deepEqual(
    { ...a, createdAt: 0, updatedAt: 0 },
    {
      id: 'wo-0001', title: 'First', request: 'do the first thing', status: 'queued', station: 'spec',
      reworkCount: 0, feedback: null, branch: 'foundry/wo-0001', workspace: null, commit: null, baseSha: null,
      error: null, costUsd: 0, createdAt: 0, updatedAt: 0, finishedAt: null,
    },
  );
  assert.ok(a.createdAt >= before && a.createdAt <= Date.now());
  assert.equal(a.updatedAt, a.createdAt);
  s.close();
});

test('createOrder rejects empty title/request', () => {
  const s = mem();
  assert.throws(() => s.createOrder('  ', 'x', 'spec'), /title/);
  assert.throws(() => s.createOrder('t', '', 'spec'), /request/);
  assert.equal(s.listOrders().length, 0);
  // a rejected create must not burn an id
  assert.equal(s.createOrder('t', 'r', 'spec').id, 'wo-0001');
  s.close();
});

test('getOrder returns null for unknown ids; listOrders is newest first', () => {
  const s = mem();
  assert.equal(s.getOrder('wo-9999'), null);
  for (let i = 0; i < 12; i++) s.createOrder(`t${i}`, 'r', 'spec');
  const ids = s.listOrders().map((o) => o.id);
  assert.equal(ids[0], 'wo-0012');
  assert.equal(ids[11], 'wo-0001');
  s.close();
});

test('updateOrder patches fields, bumps updatedAt, ignores id/createdAt', () => {
  const s = mem();
  const o = s.createOrder('T', 'R', 'spec');
  const u = s.updateOrder(o.id, {
    status: 'running', station: 'build', reworkCount: 2, feedback: 'tests failed',
    workspace: '/tmp/ws', id: 'wo-evil', createdAt: 1,
  });
  assert.equal(u.id, o.id);
  assert.equal(u.createdAt, o.createdAt);
  assert.equal(u.status, 'running');
  assert.equal(u.station, 'build');
  assert.equal(u.reworkCount, 2);
  assert.equal(u.feedback, 'tests failed');
  assert.equal(u.workspace, '/tmp/ws');
  assert.ok(u.updatedAt >= o.updatedAt);
  const cleared = s.updateOrder(o.id, { feedback: null, station: null });
  assert.equal(cleared.feedback, null);
  assert.equal(cleared.station, null);
  assert.equal(cleared.reworkCount, 2, 'untouched fields survive');
  assert.deepEqual(s.getOrder(o.id), cleared);
  s.close();
});

test('updateOrder validates and throws for unknown orders', () => {
  const s = mem();
  const o = s.createOrder('T', 'R', 'spec');
  assert.throws(() => s.updateOrder('wo-0042', { status: 'failed' }), /unknown work order/);
  assert.throws(() => s.updateOrder(o.id, { status: 'bogus' as never }), /invalid order status/);
  assert.throws(() => s.updateOrder(o.id, { reworkCount: -1 }), /reworkCount/);
  assert.equal(s.getOrder(o.id)?.status, 'queued');
  s.close();
});

test('finishedAt follows terminal status and is cleared on retry', () => {
  const s = mem();
  const o = s.createOrder('T', 'R', 'spec');
  const failed = s.updateOrder(o.id, { status: 'failed', error: 'boom' });
  assert.equal(typeof failed.finishedAt, 'number');
  assert.equal(failed.error, 'boom');
  const requeued = s.updateOrder(o.id, { status: 'queued', error: null });
  assert.equal(requeued.finishedAt, null);
  const shipped = s.updateOrder(o.id, { status: 'shipped', commit: 'abc123', finishedAt: 12345 });
  assert.equal(shipped.finishedAt, 12345, 'explicit finishedAt wins');
  assert.equal(shipped.commit, 'abc123');
  s.close();
});

test('startRun computes attempts per (order, station); finishRun closes the run', () => {
  const s = mem();
  const a = s.createOrder('A', 'R', 'spec');
  const b = s.createOrder('B', 'R', 'spec');
  const r1 = s.startRun(a.id, 'build');
  assert.equal(r1.attempt, 1);
  assert.equal(r1.outcome, null);
  assert.equal(r1.finishedAt, null);
  assert.equal(r1.summary, null);
  const done = s.finishRun(r1.id, { outcome: 'fail', summary: 'no diff', output: 'log', costUsd: 0.25 });
  assert.equal(done.outcome, 'fail');
  assert.equal(done.summary, 'no diff');
  assert.equal(done.output, 'log');
  assert.equal(done.costUsd, 0.25);
  assert.ok((done.finishedAt ?? 0) >= done.startedAt);
  assert.equal(s.startRun(a.id, 'build').attempt, 2);
  assert.equal(s.startRun(a.id, 'verify').attempt, 1);
  assert.equal(s.startRun(b.id, 'build').attempt, 1);
  assert.deepEqual(s.listRuns(a.id).map((r) => [r.station, r.attempt]), [['build', 1], ['build', 2], ['verify', 1]]);
  assert.throws(() => s.startRun('wo-0099', 'build'), /unknown work order/);
  assert.throws(() => s.finishRun(9999, { outcome: 'pass', summary: '', output: '', costUsd: 0 }), /unknown station run/);
  s.close();
});

test('finishRun: first close wins', () => {
  const s = mem();
  const o = s.createOrder('A', 'R', 'spec');
  const r = s.startRun(o.id, 'build');
  s.finishRun(r.id, { outcome: 'cancelled', summary: 'cancelled', output: '', costUsd: 0 });
  const again = s.finishRun(r.id, { outcome: 'error', summary: 'late', output: 'x', costUsd: 9 });
  assert.equal(again.outcome, 'cancelled');
  assert.equal(again.summary, 'cancelled');
  assert.equal(s.getOrder(o.id)?.costUsd, 0);
  s.close();
});

test('order costUsd is the sum of its runs', () => {
  const s = mem();
  const o = s.createOrder('A', 'R', 'spec');
  const other = s.createOrder('B', 'R', 'spec');
  for (const cost of [0.1, 0.2, Number.NaN, -5]) {
    const r = s.startRun(o.id, 'build');
    s.finishRun(r.id, { outcome: 'pass', summary: '', output: '', costUsd: cost });
  }
  assert.ok(Math.abs((s.getOrder(o.id)?.costUsd ?? 0) - 0.3) < 1e-9);
  assert.equal(s.getOrder(other.id)?.costUsd, 0);
  // costUsd cannot be patched directly
  s.updateOrder(o.id, { costUsd: 100 });
  assert.ok(Math.abs((s.getOrder(o.id)?.costUsd ?? 0) - 0.3) < 1e-9);
  assert.ok(Math.abs(s.metrics().totalCostUsd - 0.3) < 1e-9);
  s.close();
});

test('latestOutput returns the latest passed run only', () => {
  const s = mem();
  const o = s.createOrder('A', 'R', 'spec');
  assert.equal(s.latestOutput(o.id, 'spec'), null);
  const r1 = s.startRun(o.id, 'spec');
  s.finishRun(r1.id, { outcome: 'pass', summary: 'ok', output: 'spec v1', costUsd: 0 });
  const r2 = s.startRun(o.id, 'spec');
  s.finishRun(r2.id, { outcome: 'pass', summary: 'ok', output: 'spec v2', costUsd: 0 });
  const r3 = s.startRun(o.id, 'spec');
  s.finishRun(r3.id, { outcome: 'fail', summary: 'bad', output: 'spec v3 (failed)', costUsd: 0 });
  s.startRun(o.id, 'spec'); // still running
  assert.equal(s.latestOutput(o.id, 'spec'), 'spec v2');
  assert.equal(s.latestOutput(o.id, 'plan'), null);
  s.close();
});

test('events: add, filter by order, afterId paging, limit', () => {
  const s = mem();
  const a = s.createOrder('A', 'R', 'spec');
  const b = s.createOrder('B', 'R', 'spec');
  const e1 = s.addEvent(a.id, 'order.created', { title: 'A' });
  const e2 = s.addEvent(b.id, 'order.created', { title: 'B' });
  const e3 = s.addEvent(null, 'factory.started', {});
  const e4 = s.addEvent(a.id, 'station.started', { station: 'spec', nested: { n: [1, 2] } });
  assert.deepEqual([e1.id, e2.id, e3.id, e4.id], [1, 2, 3, 4]);
  assert.equal(e3.orderId, null);
  assert.deepEqual(e4.data, { station: 'spec', nested: { n: [1, 2] } });
  assert.equal(typeof e1.ts, 'number');

  assert.deepEqual(s.listEvents({}).map((e) => e.id), [1, 2, 3, 4]);
  assert.deepEqual(s.listEvents({ orderId: a.id }).map((e) => e.id), [1, 4]);
  assert.deepEqual(s.listEvents({ afterId: 2 }).map((e) => e.id), [3, 4]);
  assert.deepEqual(s.listEvents({ afterId: 4 }), []);
  assert.deepEqual(s.listEvents({ afterId: 0, limit: 2 }).map((e) => e.id), [1, 2], 'replay: first N after id');
  assert.deepEqual(s.listEvents({ limit: 2 }).map((e) => e.id), [3, 4], 'no cursor: latest N, ascending');
  assert.deepEqual(s.listEvents({ orderId: a.id, afterId: 1 }).map((e) => e.id), [4]);
  assert.deepEqual(s.listEvents({ orderId: a.id })[1], e4, 'stored event round-trips');
  s.close();
});

test('metrics on an empty store', () => {
  const s = mem();
  assert.deepEqual(s.metrics(), {
    total: 0, queued: 0, running: 0, awaitingHuman: 0, shipped: 0, failed: 0, cancelled: 0,
    firstPassYield: null, reworkRate: null, avgCycleMs: null, totalCostUsd: 0, stations: [],
  });
  s.close();
});

test('metrics: counts, yield, rework rate, cycle time, station stats', () => {
  const s = mem();
  const o1 = s.createOrder('1', 'R', 'spec');   // shipped first pass
  const o2 = s.createOrder('2', 'R', 'spec');   // shipped after 2 reworks
  const o3 = s.createOrder('3', 'R', 'spec');   // failed after 3 reworks
  const o4 = s.createOrder('4', 'R', 'spec');   // running
  const o5 = s.createOrder('5', 'R', 'spec');   // awaiting human
  s.createOrder('6', 'R', 'spec');              // queued
  const o7 = s.createOrder('7', 'R', 'spec');   // cancelled

  s.updateOrder(o1.id, { status: 'shipped', finishedAt: o1.createdAt + 1000 });
  s.updateOrder(o2.id, { status: 'shipped', reworkCount: 2, finishedAt: o2.createdAt + 3000 });
  s.updateOrder(o3.id, { status: 'failed', reworkCount: 3 });
  s.updateOrder(o4.id, { status: 'running' });
  s.updateOrder(o5.id, { status: 'awaiting_human' });
  s.updateOrder(o7.id, { status: 'cancelled', reworkCount: 1 });

  const fin = (order: string, station: string, outcome: 'pass' | 'fail' | 'error' | 'cancelled', cost = 0) => {
    const r = s.startRun(order, station);
    s.finishRun(r.id, { outcome, summary: '', output: '', costUsd: cost });
  };
  fin(o1.id, 'build', 'pass', 1);
  fin(o2.id, 'build', 'pass', 0.5);
  fin(o2.id, 'verify', 'fail');
  fin(o2.id, 'build', 'error');
  fin(o3.id, 'verify', 'pass');
  fin(o7.id, 'verify', 'cancelled');
  s.startRun(o4.id, 'build'); // in flight

  const m = s.metrics();
  assert.equal(m.total, 7);
  assert.deepEqual(
    [m.queued, m.running, m.awaitingHuman, m.shipped, m.failed, m.cancelled],
    [1, 1, 1, 2, 1, 1],
  );
  assert.equal(m.firstPassYield, 0.5);
  assert.equal(m.reworkRate, (0 + 2 + 3 + 1) / 4);
  assert.equal(m.avgCycleMs, 2000);
  assert.equal(m.totalCostUsd, 1.5);
  assert.deepEqual(m.stations.map((x) => x.station), ['build', 'verify'], 'stations in first-seen order');
  const build = m.stations[0];
  assert.deepEqual([build.runs, build.pass, build.fail], [4, 2, 1]);
  assert.equal(typeof build.avgMs, 'number');
  const verify = m.stations[1];
  assert.deepEqual([verify.runs, verify.pass, verify.fail], [3, 1, 1]);
  s.close();
});

test('file database: persists across reopen, WAL mode, two connections share state', () => {
  const dir = tmpRoot('foundry-store-');
  try {
    const path = join(dir, 'nested', '.foundry', 'foundry.db'); // parent dirs are created
    const server = new Store(path);
    const cli = new Store(path);
    assert.ok(existsSync(path));

    const a = cli.createOrder('From CLI', 'R', 'spec');
    const b = server.createOrder('From server', 'R', 'spec');
    assert.equal(a.id, 'wo-0001');
    assert.equal(b.id, 'wo-0002', 'the id counter is shared between connections');
    assert.equal(server.getOrder(a.id)?.title, 'From CLI');

    // interleaved writes from both connections
    for (let i = 0; i < 20; i++) {
      (i % 2 ? cli : server).addEvent(a.id, 'tick', { i });
    }
    assert.equal(server.listEvents({ orderId: a.id }).length, 20);

    const run = server.startRun(a.id, 'spec');
    server.finishRun(run.id, { outcome: 'pass', summary: 'ok', output: 'the spec', costUsd: 0.5 });
    server.updateOrder(a.id, { status: 'running', station: 'plan' });
    server.close();
    cli.close();
    cli.close(); // idempotent

    const reopened = new Store(path);
    const o = reopened.getOrder(a.id);
    assert.equal(o?.status, 'running');
    assert.equal(o?.station, 'plan');
    assert.equal(o?.costUsd, 0.5);
    assert.equal(reopened.latestOutput(a.id, 'spec'), 'the spec');
    assert.equal(reopened.listOrders().length, 2);
    assert.equal(reopened.createOrder('Third', 'R', 'spec').id, 'wo-0003', 'counter survives reopen');
    assert.ok(existsSync(`${path}-wal`), 'database is in WAL mode');
    reopened.close();
  } finally {
    cleanup(dir);
  }
});

test('untrusted text is stored verbatim (no SQL interpretation)', () => {
  const s = mem();
  const nasty = `Robert'); DROP TABLE orders;-- "quoted" \u{1F3ED} <script>\n\ttab`;
  const o = s.createOrder(`x ${nasty}`, nasty, 'spec');
  assert.equal(s.getOrder(o.id)?.request, nasty);
  s.updateOrder(o.id, { feedback: nasty });
  assert.equal(s.getOrder(o.id)?.feedback, nasty);
  const e = s.addEvent(o.id, 'note', { text: nasty });
  assert.equal(s.listEvents({ orderId: o.id })[0].data.text, nasty);
  assert.equal(e.data.text, nasty);
  assert.equal(s.listOrders().length, 1);
  s.close();
});

test('NUL bytes do not truncate stored text', () => {
  const s = mem();
  const o = s.createOrder('T', 'before\u0000after', 'spec');
  assert.equal(s.getOrder(o.id)?.request, 'before\uFFFDafter');
  const r = s.startRun(o.id, 'verify');
  const done = s.finishRun(r.id, { outcome: 'fail', summary: 's\u0000s', output: 'binary\u0000junk\nFAILED test_x', costUsd: 0 });
  assert.equal(done.output, 'binary\uFFFDjunk\nFAILED test_x');
  assert.equal(s.updateOrder(o.id, { feedback: 'a\u0000b' }).feedback, 'a\uFFFDb');
  const e = s.addEvent(o.id, 'station.log', { line: 'x\u0000y' });
  assert.equal(s.listEvents({ orderId: o.id })[0].data.line, 'x\u0000y');
  assert.equal(e.data.line, 'x\u0000y');
  s.close();
});

test('claimOrder is a compare-and-set from queued to running', () => {
  const s = mem();
  const o = s.createOrder('Claim me', 'x', 'build');
  const claimed = s.claimOrder(o.id);
  assert.equal(claimed?.status, 'running');
  assert.equal(s.claimOrder(o.id), null, 'a second taker gets nothing');
  s.updateOrder(o.id, { status: 'failed' });
  assert.equal(s.claimOrder(o.id), null, 'only queued orders can be claimed');
  assert.equal(s.getOrder(o.id)!.status, 'failed');
  assert.equal(s.claimOrder('wo-9999'), null);
  s.close();
});

test('claimEngine: one live owner at a time; a dead owner is replaced', () => {
  const s = mem();
  const a = { pid: 111, token: 'a' };
  const b = { pid: 222, token: 'b' };
  assert.deepEqual(s.claimEngine(a, () => true), { ok: true });
  assert.deepEqual(s.claimEngine(a, () => true), { ok: true }, 're-claiming your own slot is fine');
  const refused = s.claimEngine(b, () => true);
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.holder.pid, 111);
  assert.equal(s.heartbeatEngine('a'), true);
  assert.equal(s.heartbeatEngine('b'), false);
  s.releaseEngine('b');   // not the holder: no effect
  assert.equal(s.engineLock()?.token, 'a');
  assert.deepEqual(s.claimEngine(b, () => false), { ok: true }, 'holder judged dead: taken over');
  assert.equal(s.engineLock()?.pid, 222);
  s.releaseEngine('b');
  assert.equal(s.engineLock(), null);
  s.close();
});

test('a database created before base_sha existed is migrated on open', () => {
  const dir = tmpRoot('foundry-store-mig-');
  const file = join(dir, 'old.db');
  const s1 = new Store(file);
  const o = s1.createOrder('Old', 'x', 'build');
  s1.close();
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE orders DROP COLUMN base_sha');
  raw.close();
  const s2 = new Store(file);
  assert.equal(s2.getOrder(o.id)!.baseSha, null);
  assert.equal(s2.updateOrder(o.id, { baseSha: 'abc1234' }).baseSha, 'abc1234');
  s2.close();
  cleanup(dir);
});

test('holdProcessLock: an operating-system lock next to the database, one holder at a time, gone with close()', () => {
  const dir = tmpRoot('foundry-store-lock-');
  try {
    const file = join(dir, 'foundry.db');
    const a = new Store(file);
    const b = new Store(file);
    assert.equal(a.hasProcessLock(), false);
    assert.equal(a.holdProcessLock(), 'held');
    assert.equal(a.holdProcessLock(), 'held', 'asking again keeps it');
    assert.equal(a.hasProcessLock(), true);
    assert.equal(b.holdProcessLock(), 'busy');
    assert.equal(b.hasProcessLock(), false);
    a.releaseProcessLock();
    assert.equal(b.holdProcessLock(), 'held');
    assert.equal(a.holdProcessLock(), 'busy');
    b.close();   // closing the store lets go of it
    assert.equal(a.holdProcessLock(), 'held');
    a.close();
    assert.equal(a.holdProcessLock(), 'none', 'a closed store holds nothing');
    const m = new Store(':memory:');
    assert.equal(m.holdProcessLock(), 'none', 'an in-memory database has no lock file');
    m.close();
  } finally {
    cleanup(dir);
  }
});
