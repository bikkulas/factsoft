import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.ts';
import { TOKEN_COOKIE, createServer } from '../src/server.ts';
import type { FoundryServer } from '../src/server.ts';
import { samePath } from '../src/platform.ts';
import { Store } from '../src/store.ts';
import type {
  FactoryConfig, FactoryEvent, Runner, RunnerRequest, RunnerResult, StationRun, WorkOrder,
} from '../src/types.ts';
import { cleanup, fileExistsCmd, isWindows, isolatedGitEnv, tmpRoot } from './helpers.ts';

const root = tmpRoot('foundry-server-');
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

after(() => { cleanup(root); });

// ------------------------------------------------------------------ harness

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
  sh(repo, 'config', 'core.autocrlf', 'false');   // byte-exact assertions; Git for Windows defaults to CRLF checkouts
  writeFileSync(join(repo, 'README.md'), '# sample\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '--quiet', '-m', 'initial');
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.foundry/\n');
  return repo;
}

/** Writes feature.txt on build; passes review. */
const builder: Runner = {
  async run(req: RunnerRequest): Promise<RunnerResult> {
    if (req.meta.kind === 'review') return { text: 'fine\nVERDICT: PASS', costUsd: 0 };
    writeFileSync(join(req.cwd, 'feature.txt'), `built for ${req.meta.orderId}\n`);
    return { text: 'built', costUsd: 0.01 };
  },
};

function makeConfig(repo: string, withHuman: boolean): FactoryConfig {
  return {
    name: 'server-test', repo, baseBranch: 'main', concurrency: 2, maxRework: 2,
    runner: 'mock', runners: { mock: { type: 'mock' } },
    line: [
      { id: 'build', kind: 'agent', writes: true, prompt: 'BUILD {{title}}' },
      { id: 'verify', kind: 'gate', commands: [fileExistsCmd('feature.txt')], reworkTo: 'build' },
      ...(withHuman ? [{ id: 'approve', kind: 'human' as const, reworkTo: 'build' }] : []),
      { id: 'ship', kind: 'ship', shipMode: 'branch' },
    ],
  };
}

interface Rig {
  engine: Engine; store: Store; server: FoundryServer; port: number; repo: string;
  close(): Promise<void>;
}

async function makeRig(opts: { human?: boolean; host?: string } = {}): Promise<Rig> {
  const repo = makeRepo();
  const store = new Store(':memory:');
  const engine = new Engine(makeConfig(repo, opts.human === true), store, { runners: { mock: builder }, pollMs: 50 });
  const server = createServer(engine, { port: 0, host: opts.host });
  const { port } = await server.listen();
  engine.start();
  return {
    engine, store, server, port, repo,
    async close(): Promise<void> {
      await server.close();
      await engine.stop();
      store.close();
    },
  };
}

interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: any }

function call(
  port: number, method: string, path: string,
  opts: { body?: unknown; raw?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...opts.headers };
    let payload: Buffer | null = null;
    if (opts.raw !== undefined) payload = Buffer.from(opts.raw);
    else if (opts.body !== undefined) {
      payload = Buffer.from(JSON.stringify(opts.body));
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    }
    if (payload) headers['Content-Length'] = String(payload.length);
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    // A server that answers 413 early may reset the upload; the reply still arrives.
    req.on('socket', (s) => s.on('error', () => {}));
    if (payload) req.write(payload, () => req.end());
    else req.end();
  });
}

async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Opens the SSE stream and collects parsed messages. */
function openStream(port: number, headers: Record<string, string> = {}): Promise<{
  events: FactoryEvent[]; ids: string[]; contentType: string; close(): void;
}> {
  return new Promise((resolve, reject) => {
    const events: FactoryEvent[] = [];
    const ids: string[] = [];
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/stream', headers, agent: false }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        for (;;) {
          const end = buf.indexOf('\n\n');
          if (end < 0) break;
          const block = buf.slice(0, end);
          buf = buf.slice(end + 2);
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) data += line.slice(6);
            else if (line.startsWith('id: ')) ids.push(line.slice(4));
          }
          if (data) events.push(JSON.parse(data) as FactoryEvent);
        }
      });
      res.on('error', () => {});
      resolve({
        events, ids, contentType: String(res.headers['content-type']),
        close: () => { req.destroy(); },
      });
    });
    req.on('error', (err) => { if (!req.destroyed) reject(err); });
    req.end();
  });
}

// ---------------------------------------------------------------------- API

describe('REST API', () => {
  let rig: Rig;
  before(async () => { rig = await makeRig(); });
  after(async () => { await rig.close(); });

  test('GET /api/factory returns config and metrics', async () => {
    const r = await call(rig.port, 'GET', '/api/factory');
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /^application\/json/);
    assert.equal(r.json.config.name, 'server-test');
    assert.deepEqual(r.json.config.line.map((s: { id: string }) => s.id), ['build', 'verify', 'ship']);
    assert.equal(typeof r.json.metrics.total, 'number');
    assert.ok(Array.isArray(r.json.metrics.stations));
  });

  test('an order submitted over HTTP goes down the line and is fully inspectable', async () => {
    const created = await call(rig.port, 'POST', '/api/orders', { body: { title: '  Add feature  ', request: 'Please add it' } });
    assert.equal(created.status, 201);
    const order = created.json as WorkOrder;
    assert.match(order.id, /^wo-\d{4}$/);
    assert.equal(order.title, 'Add feature');
    assert.equal(order.station, 'build');

    await rig.engine.idle();
    const list = await call(rig.port, 'GET', '/api/orders');
    assert.equal(list.status, 200);
    assert.ok((list.json as WorkOrder[]).some((o) => o.id === order.id));

    const detail = await call(rig.port, 'GET', `/api/orders/${order.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.order.status, 'shipped');
    assert.match(detail.json.order.commit, /^[0-9a-f]{40}$/);
    assert.deepEqual((detail.json.runs as StationRun[]).map((r) => `${r.station}:${r.outcome}`),
      ['build:pass', 'verify:pass', 'ship:pass']);
    const types = (detail.json.events as FactoryEvent[]).map((e) => e.type);
    assert.equal(types[0], 'order.created');
    assert.ok(types.includes('order.shipped'));
    assert.ok((detail.json.events as FactoryEvent[]).every((e) => e.orderId === order.id));

    const diff = await call(rig.port, 'GET', `/api/orders/${order.id}/diff`);
    assert.equal(diff.status, 200);
    assert.match(diff.json.diff, /\+built for wo-/);
    assert.match(diff.json.diff, /feature\.txt/);

    const all = await call(rig.port, 'GET', '/api/events');
    assert.equal(all.status, 200);
    const events = all.json as FactoryEvent[];
    assert.ok(events.length >= 5);
    const mid = events[Math.floor(events.length / 2)].id;
    const later = await call(rig.port, 'GET', `/api/events?after=${mid}`);
    assert.ok((later.json as FactoryEvent[]).length > 0);
    assert.ok((later.json as FactoryEvent[]).every((e) => e.id > mid));

    // Shipped orders can be neither cancelled nor retried: 409 from the engine.
    const cancel = await call(rig.port, 'POST', `/api/orders/${order.id}/cancel`, { body: {} });
    assert.equal(cancel.status, 409);
    assert.match(cancel.json.error, /cannot be cancelled/);
    const retry = await call(rig.port, 'POST', `/api/orders/${order.id}/retry`, { body: {} });
    assert.equal(retry.status, 409);
    assert.equal(typeof retry.json.error, 'string');
  });

  test('unknown orders and routes are 404 with a JSON error', async () => {
    for (const [method, path] of [
      ['GET', '/api/orders/wo-9999'], ['GET', '/api/orders/wo-9999/diff'], ['POST', '/api/orders/wo-9999/cancel'],
      ['POST', '/api/orders/wo-9999/retry'], ['GET', '/api/nope'], ['GET', '/api'], ['GET', '/api/orders/wo-0001/nope'],
    ]) {
      const r = await call(rig.port, method, path, method === 'POST' ? { body: {} } : {});
      assert.equal(r.status, 404, `${method} ${path}`);
      assert.equal(typeof r.json.error, 'string', `${method} ${path}`);
    }
    const decision = await call(rig.port, 'POST', '/api/orders/wo-9999/decision', { body: { approve: true } });
    assert.equal(decision.status, 404);
  });

  test('wrong methods are 405 with an Allow header', async () => {
    const r = await call(rig.port, 'DELETE', '/api/orders');
    assert.equal(r.status, 405);
    assert.equal(r.headers.allow, 'GET, POST');
    assert.equal((await call(rig.port, 'GET', '/api/orders/wo-0001/cancel')).status, 405);
    assert.equal((await call(rig.port, 'POST', '/api/factory', { body: {} })).status, 405);
    assert.equal((await call(rig.port, 'POST', '/index.html', { body: {} })).status, 405);
  });

  test('POST bodies are validated', async () => {
    const before = (await call(rig.port, 'GET', '/api/orders')).json.length;
    const bad: Array<[string, Parameters<typeof call>[3], number, RegExp]> = [
      ['missing title', { body: { request: 'x' } }, 400, /title is required/],
      ['blank title', { body: { title: '   ', request: 'x' } }, 400, /title is required/],
      ['non-string title', { body: { title: 7, request: 'x' } }, 400, /title is required/],
      ['missing request', { body: { title: 'x' } }, 400, /request is required/],
      ['long title', { body: { title: 'x'.repeat(201), request: 'x' } }, 400, /too long/],
      ['array body', { body: [1, 2] }, 400, /JSON object/],
      ['invalid JSON', { raw: '{"title":', headers: { 'Content-Type': 'application/json' } }, 400, /not valid JSON/],
      ['form content type', { raw: 'title=a&request=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 415, /application\/json/],
      ['text content type', { raw: '{"title":"a","request":"b"}', headers: { 'Content-Type': 'text/plain' } }, 415, /application\/json/],
      ['no content type', { raw: '{"title":"a","request":"b"}' }, 415, /application\/json/],
    ];
    for (const [name, opts, status, pattern] of bad) {
      const r = await call(rig.port, 'POST', '/api/orders', opts);
      assert.equal(r.status, status, name);
      assert.match(r.json.error, pattern, name);
    }
    assert.equal((await call(rig.port, 'GET', '/api/orders')).json.length, before, 'no order was created');

    const charset = await call(rig.port, 'POST', '/api/orders', {
      raw: '{"title":"ok","request":"ok"}', headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
    assert.equal(charset.status, 201);
    await rig.engine.idle();
  });

  test('bodies over 1 MB are refused with 413', async () => {
    const big = JSON.stringify({ title: 'big', request: 'x'.repeat(1024 * 1024 + 10) });
    const r = await call(rig.port, 'POST', '/api/orders', { raw: big, headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.status, 413);
    assert.match(r.json.error, /1 MB/);
    const ok = await call(rig.port, 'GET', '/api/factory');
    assert.equal(ok.status, 200, 'server still answers afterwards');
  });

  test('event ids must be integers', async () => {
    const r = await call(rig.port, 'GET', '/api/events?after=abc');
    assert.equal(r.status, 400);
    assert.match(r.json.error, /event id/);
  });
});

describe('human decision, cancel and retry over HTTP', () => {
  let rig: Rig;
  before(async () => { rig = await makeRig({ human: true }); });
  after(async () => { await rig.close(); });

  async function submitAndWait(title: string): Promise<string> {
    const r = await call(rig.port, 'POST', '/api/orders', { body: { title, request: 'do it' } });
    assert.equal(r.status, 201);
    const id = (r.json as WorkOrder).id;
    await waitFor(`${id} awaiting human`, async () =>
      (await call(rig.port, 'GET', `/api/orders/${id}`)).json.order.status === 'awaiting_human');
    return id;
  }

  test('approve ships the order', async () => {
    const id = await submitAndWait('approve me');
    const bad = await call(rig.port, 'POST', `/api/orders/${id}/decision`, { body: { approve: 'yes' } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /approve/);
    const badNote = await call(rig.port, 'POST', `/api/orders/${id}/decision`, { body: { approve: false, note: 5 } });
    assert.equal(badNote.status, 400);

    const ok = await call(rig.port, 'POST', `/api/orders/${id}/decision`, { body: { approve: true } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.id, id);
    await rig.engine.idle();
    const detail = await call(rig.port, 'GET', `/api/orders/${id}`);
    assert.equal(detail.json.order.status, 'shipped');

    const again = await call(rig.port, 'POST', `/api/orders/${id}/decision`, { body: { approve: true } });
    assert.equal(again.status, 409);
  });

  test('reject sends the order back with the note; cancel then retry works', async () => {
    const id = await submitAndWait('reject me');
    const rejected = await call(rig.port, 'POST', `/api/orders/${id}/decision`, { body: { approve: false, note: 'needs more cowbell' } });
    assert.equal(rejected.status, 200);
    // Rework goes build -> verify -> approve again.
    await waitFor('second approval request', async () => {
      const d = (await call(rig.port, 'GET', `/api/orders/${id}`)).json;
      return d.order.status === 'awaiting_human' && d.order.reworkCount === 1;
    });
    const detail = (await call(rig.port, 'GET', `/api/orders/${id}`)).json;
    const rework = (detail.events as FactoryEvent[]).find((e) => e.type === 'order.rework');
    assert.ok(rework, 'a rework event was recorded');
    const humanRun = (detail.runs as StationRun[]).find((r) => r.station === 'approve' && r.outcome === 'fail');
    assert.ok(humanRun && `${humanRun.summary} ${humanRun.output}`.includes('needs more cowbell'));

    const cancelled = await call(rig.port, 'POST', `/api/orders/${id}/cancel`);   // no body at all
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.status, 'cancelled');

    const unknown = await call(rig.port, 'POST', `/api/orders/${id}/retry`, { body: { fromStation: 'nowhere' } });
    assert.equal(unknown.status, 400);
    assert.match(unknown.json.error, /unknown station/);
    const wrongType = await call(rig.port, 'POST', `/api/orders/${id}/retry`, { body: { fromStation: 3 } });
    assert.equal(wrongType.status, 400);

    const retried = await call(rig.port, 'POST', `/api/orders/${id}/retry`, { body: { fromStation: 'build' } });
    assert.equal(retried.status, 200);
    assert.equal(retried.json.station, 'build');
    await waitFor('approval after retry', async () =>
      (await call(rig.port, 'GET', `/api/orders/${id}`)).json.order.status === 'awaiting_human');
    assert.equal((await call(rig.port, 'POST', `/api/orders/${id}/decision`, { body: { approve: true } })).status, 200);
    await rig.engine.idle();
    assert.equal((await call(rig.port, 'GET', `/api/orders/${id}`)).json.order.status, 'shipped');
  });
});

// -------------------------------------------------------------------- token

describe('a server with a token answers the API only to requests that carry it', () => {
  const token = 'f'.repeat(64);
  let engine: Engine;
  let store: Store;
  let server: FoundryServer;
  let port = 0;
  before(async () => {
    store = new Store(':memory:');
    engine = new Engine(makeConfig(makeRepo(), true), store, { runners: { mock: builder }, pollMs: 50 });
    server = createServer(engine, { port: 0, token });
    ({ port } = await server.listen());
    engine.start();
  });
  after(async () => {
    await server.close();
    await engine.stop();
    store.close();
  });

  test('no token, or a wrong one: 401 on every API route, and nothing happens', async () => {
    const body = { title: 'From another user on this machine', request: 'run something as you' };
    // A local process that is not a browser sends no Origin: the origin checks alone let it through.
    const plain = await call(port, 'POST', '/api/orders', { body });
    assert.equal(plain.status, 401);
    assert.match(plain.json.error, /unauthorized/);
    const wrong: Array<Record<string, string>> = [
      { Cookie: `${TOKEN_COOKIE}=${'e'.repeat(64)}` },
      { Cookie: `${TOKEN_COOKIE}=` },
      { Cookie: `other=${token}` },
      { 'X-Foundry-Token': token.slice(0, 63) },
      { Authorization: `Bearer ${token}` },
    ];
    for (const headers of wrong) {
      assert.equal((await call(port, 'POST', '/api/orders', { body, headers })).status, 401, JSON.stringify(headers));
    }
    for (const path of ['/api/factory', '/api/orders', '/api/events', '/api/stream', '/api/orders/wo-0001/diff', '/api/nope']) {
      assert.equal((await call(port, 'GET', path)).status, 401, path);
    }
    assert.equal((await call(port, 'POST', '/api/orders/wo-0001/decision', { body: { approve: true } })).status, 401);
    assert.equal(store.listOrders().length, 0, 'no order was created');
  });

  test('the cookie or the header opens the API; the dashboard files need neither', async () => {
    const cookie = { Cookie: `theme=dark; ${TOKEN_COOKIE}=${token}` };
    assert.equal((await call(port, 'GET', '/api/factory', { headers: cookie })).status, 200);
    const created = await call(port, 'POST', '/api/orders', { body: { title: 'Mine', request: 'x' }, headers: cookie });
    assert.equal(created.status, 201);
    assert.equal((await call(port, 'GET', `/api/orders/${created.json.id}`, { headers: { 'X-Foundry-Token': token } })).status, 200);
    const stream = await openStream(port, cookie);
    assert.match(stream.contentType, /text\/event-stream/);
    stream.close();
    assert.equal((await call(port, 'GET', '/')).status, 200);
    assert.equal((await call(port, 'GET', '/app.js')).status, 200);
    // The token does not replace the origin checks.
    const cross = await call(port, 'POST', '/api/orders', {
      body: { title: 't', request: 'r' }, headers: { ...cookie, Origin: 'http://evil.example' },
    });
    assert.equal(cross.status, 403);
  });

  test('a token has to be long enough to be a secret', () => {
    assert.throws(() => createServer(engine, { port: 0, token: 'short' }), /at least 16/);
  });
});

// ------------------------------------------------------------ host / origin

describe('Host and Origin checks', () => {
  let rig: Rig;
  before(async () => { rig = await makeRig(); });
  after(async () => { await rig.close(); });

  test('loopback Host names are accepted', async () => {
    for (const host of [`localhost:${rig.port}`, `127.0.0.1:${rig.port}`, `[::1]:${rig.port}`, 'localhost', 'LOCALHOST:80']) {
      const r = await call(rig.port, 'GET', '/api/factory', { headers: { Host: host } });
      assert.equal(r.status, 200, host);
    }
  });

  test('other Host names are refused (DNS rebinding)', async () => {
    for (const host of ['evil.example', `evil.example:${rig.port}`, 'localhost.evil.example', '127.0.0.1.evil.example',
      '10.0.0.5', 'localhost@evil.example', '[::2]']) {
      for (const path of ['/api/factory', '/', '/api/stream']) {
        const r = await call(rig.port, 'GET', path, { headers: { Host: host } });
        assert.equal(r.status, 403, `${host} ${path}`);
        assert.match(r.json.error, /localhost/);
      }
    }
    const post = await call(rig.port, 'POST', '/api/orders', { body: { title: 'x', request: 'y' }, headers: { Host: 'evil.example' } });
    assert.equal(post.status, 403);
  });

  test('cross-origin POSTs are refused, same-origin ones accepted', async () => {
    const before = (await call(rig.port, 'GET', '/api/orders')).json.length;
    const body = { title: 'from a web page', request: 'x' };
    for (const origin of ['http://evil.example', 'null', `http://localhost:${rig.port + 1}`, `http://127.0.0.1.evil.example:${rig.port}`, 'garbage']) {
      const r = await call(rig.port, 'POST', '/api/orders', { body, headers: { Origin: origin } });
      assert.equal(r.status, 403, origin);
      assert.match(r.json.error, /cross-origin/);
    }
    // localhost and 127.0.0.1 are different origins even though both reach this server.
    const mixed = await call(rig.port, 'POST', '/api/orders', {
      body, headers: { Host: `localhost:${rig.port}`, Origin: `http://127.0.0.1:${rig.port}` },
    });
    assert.equal(mixed.status, 403);
    assert.equal((await call(rig.port, 'GET', '/api/orders')).json.length, before, 'nothing was created');

    const same = await call(rig.port, 'POST', '/api/orders', {
      body, headers: { Host: `localhost:${rig.port}`, Origin: `http://localhost:${rig.port}` },
    });
    assert.equal(same.status, 201);
    await rig.engine.idle();
  });

  test('cross-site reads of the API are refused too (a page could not read them, but they cost work)', async () => {
    const order = (await call(rig.port, 'POST', '/api/orders', { body: { title: 'diff me', request: 'x' } })).json as WorkOrder;
    await rig.engine.idle();
    let diffs = 0;
    const realDiff = rig.engine.diffAsync.bind(rig.engine);
    rig.engine.diffAsync = (id: string, max?: number) => { diffs++; return realDiff(id, max); };
    try {
      const host = `localhost:${rig.port}`;
      const refused: Array<Record<string, string>> = [
        { Origin: 'http://evil.example' },                       // fetch / EventSource from another site
        { 'Sec-Fetch-Site': 'cross-site' },                      // <img src>, <script src>: no Origin header
        { 'Sec-Fetch-Site': 'same-site' },                       // another port on localhost
        { Host: host, Origin: `http://127.0.0.1:${rig.port}` },
        { Origin: 'null' },
      ];
      for (const path of [`/api/orders/${order.id}/diff`, '/api/stream?after=0', '/api/orders', '/api/./orders', '/api/events']) {
        for (const headers of refused) {
          const r = await call(rig.port, 'GET', path, { headers });
          assert.equal(r.status, 403, `${path} ${JSON.stringify(headers)}`);
          assert.match(r.json.error, /cross-origin/);
          assert.equal(r.headers['access-control-allow-origin'], undefined);
        }
      }
      assert.equal(diffs, 0, 'no diff was computed for a cross-site request');

      // The dashboard's own requests, the address bar, and non-browser clients still work.
      const allowed: Array<Record<string, string>> = [
        {}, { 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Site': 'none' },
        { Host: host, Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin' },
      ];
      for (const headers of allowed) {
        const r = await call(rig.port, 'GET', `/api/orders/${order.id}/diff`, { headers });
        assert.equal(r.status, 200, JSON.stringify(headers));
        assert.match(r.json.diff, /feature\.txt/);
      }
      assert.equal(diffs, allowed.length);
      // Static files are not work: a cross-site navigation to the dashboard is fine.
      assert.equal((await call(rig.port, 'GET', '/', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
    } finally {
      rig.engine.diffAsync = realDiff;
    }
  });

  test('binding a non-loopback host turns the Host check off, not the Origin check', async () => {
    const open = await makeRig({ host: '0.0.0.0' });
    try {
      const r = await call(open.port, 'GET', '/api/factory', { headers: { Host: 'factory.internal:8080' } });
      assert.equal(r.status, 200);
      const cross = await call(open.port, 'POST', '/api/orders', {
        body: { title: 'x', request: 'y' }, headers: { Host: 'factory.internal:8080', Origin: 'http://evil.example' },
      });
      assert.equal(cross.status, 403);
    } finally {
      await open.close();
    }
  });
});

// ------------------------------------------------------------------- static

describe('static files', () => {
  let rig: Rig;
  before(async () => { rig = await makeRig(); });
  after(async () => { await rig.close(); });

  test('serves the dashboard with types and security headers', async () => {
    const index = await call(rig.port, 'GET', '/');
    assert.equal(index.status, 200);
    assert.match(String(index.headers['content-type']), /^text\/html/);
    assert.match(index.text, /<html/i);
    assert.equal(index.headers['x-content-type-options'], 'nosniff');
    assert.match(String(index.headers['content-security-policy']), /default-src 'self'/);
    assert.equal(index.text, readFileSync(fileURLToPath(new URL('../web/index.html', import.meta.url)), 'utf8'));

    const js = await call(rig.port, 'GET', '/app.js?v=1');
    assert.equal(js.status, 200);
    assert.match(String(js.headers['content-type']), /^text\/javascript/);
    const css = await call(rig.port, 'GET', '/style.css');
    assert.equal(css.status, 200);
    assert.match(String(css.headers['content-type']), /^text\/css/);

    const head = await call(rig.port, 'HEAD', '/index.html');
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal(Number(head.headers['content-length']), Buffer.byteLength(index.text));
    assert.equal((await call(rig.port, 'GET', '/missing.js')).status, 404);
  });

  test('path traversal never leaves web/', async () => {
    const paths = [
      '/../package.json', '/../../etc/passwd', '/%2e%2e/package.json', '/%2E%2E/%2E%2E/etc/passwd',
      '/..%2fpackage.json', '/..%2Fsrc/server.ts', '/.%2e/package.json', '/%2e./package.json',
      '/..%5cpackage.json', '/..\\package.json', '/a/../../package.json', '/%252e%252e/package.json',
      '//../package.json', '/./../package.json', '/app.js/../../package.json', '/%00', '/app.js%00.html',
      '/.git/config', '/%c0%ae%c0%ae/package.json', '/..;/package.json',
      // Names Windows maps onto other files: drives, streams, devices, trailing dots/spaces, 8.3 short names.
      '/C:/Windows/win.ini', '/c:../package.json', '/index.html::$DATA', '/index.html:stream', '/nul', '/NUL.txt',
      '/con', '/com1.js', '/app.js.', '/app.js%20', '/index.html...', '/INDEX~1.HTM', '/sub./app.js',
    ];
    for (const path of paths) {
      const r = await call(rig.port, 'GET', path);
      assert.ok(r.status === 404 || r.status === 400, `${path} -> ${r.status}`);
      assert.ok(!r.text.includes('"devDependencies"') && !r.text.includes('root:'), `${path} leaked a file`);
      assert.equal(typeof r.json.error, 'string', path);
    }
  });

  test('a custom webDir is confined too, and directories are not served', async () => {
    const web = join(root, 'webroot', 'public');
    mkdirSync(join(web, 'sub'), { recursive: true });
    writeFileSync(join(web, 'index.html'), '<p>hi</p>');
    writeFileSync(join(web, 'sub', 'a.txt'), 'inner');
    writeFileSync(join(root, 'webroot', 'secret.txt'), 'TOP SECRET');
    writeFileSync(join(root, 'webroot', 'public-secret.txt'), 'TOP SECRET');   // shares the prefix "public"
    const server = createServer(rig.engine, { port: 0, webDir: web });
    const { port } = await server.listen();
    try {
      assert.equal((await call(port, 'GET', '/')).text, '<p>hi</p>');
      assert.equal((await call(port, 'GET', '/sub/a.txt')).text, 'inner');
      assert.equal((await call(port, 'GET', '/sub')).status, 404);
      assert.equal((await call(port, 'GET', '/sub/')).status, 404);
      for (const path of ['/../secret.txt', '/sub/../../secret.txt', '/%2e%2e/secret.txt', '/../public-secret.txt']) {
        const r = await call(port, 'GET', path);
        assert.notEqual(r.status, 200, path);
        assert.ok(!r.text.includes('TOP SECRET'), path);
      }
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------- SSE

describe('event stream', () => {
  let rig: Rig;
  before(async () => { rig = await makeRig(); });
  after(async () => { await rig.close(); });

  test('streams live events and replays after Last-Event-ID', async () => {
    const live = await openStream(rig.port);
    assert.match(live.contentType, /^text\/event-stream/);
    const created = await call(rig.port, 'POST', '/api/orders', { body: { title: 'stream me', request: 'x' } });
    const id = (created.json as WorkOrder).id;
    await waitFor('order.shipped on the stream', () => live.events.some((e) => e.type === 'order.shipped' && e.orderId === id));
    live.close();

    const stored = rig.store.listEvents({ afterId: 0, limit: 10000 });
    assert.deepEqual(live.events.map((e) => e.id), stored.map((e) => e.id).filter((n) => n >= live.events[0].id));
    assert.deepEqual(live.ids, live.events.map((e) => String(e.id)), 'every message carries its event id');
    assert.equal(live.events[0].type, 'order.created');
    assert.ok(live.events.some((e) => e.type === 'station.started'));

    // Reconnect from the middle: everything after that id is replayed, nothing before.
    const cut = stored[2].id;
    const replay = await openStream(rig.port, { 'Last-Event-ID': String(cut) });
    await waitFor('replay', () => replay.events.length >= stored.length - 3);
    assert.deepEqual(replay.events.map((e) => e.id), stored.filter((e) => e.id > cut).map((e) => e.id));
    // ...and the same connection keeps receiving live events.
    const second = await call(rig.port, 'POST', '/api/orders', { body: { title: 'again', request: 'x' } });
    const secondId = (second.json as WorkOrder).id;
    await waitFor('live event after replay', () => replay.events.some((e) => e.type === 'order.shipped' && e.orderId === secondId));
    replay.close();

    // A fresh connection without Last-Event-ID gets no history.
    const fresh = await openStream(rig.port);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fresh.events.length, 0);
    fresh.close();

    const bad = await call(rig.port, 'GET', '/api/stream', { headers: { 'Last-Event-ID': 'x' } });
    assert.equal(bad.status, 400);
    await rig.engine.idle();
  });

  test('replay is capped to recent history, paged, and joins the live stream without a gap', async () => {
    const other = await makeRig();
    try {
      for (let i = 0; i < 6200; i++) other.store.addEvent(null, 'test.filler', { i });
      const newest = other.store.listEvents({ limit: 1 })[0].id;
      const stream = await openStream(other.port, { 'Last-Event-ID': '0' });
      // Events written while the replay is still paging must arrive, in order, exactly once.
      const during = other.store.addEvent(null, 'test.during', {});
      await waitFor('the replay', () => stream.events.some((e) => e.id === during.id));
      other.engine.emit('event', other.store.addEvent(null, 'test.live', {}));
      await waitFor('a live event after the replay', () => stream.events.some((e) => e.type === 'test.live'));
      stream.close();
      const ids = stream.events.map((e) => e.id);
      assert.equal(ids[0], newest - 5000 + 1, 'only the most recent 5000 events are replayed');
      assert.deepEqual(ids, Array.from({ length: ids.length }, (_, k) => ids[0] + k), 'contiguous, ordered, no duplicates');
      assert.equal(stream.events.at(-1)!.type, 'test.live');
      // Older history is still available, a page at a time.
      const page = await call(other.port, 'GET', '/api/events?after=0');
      assert.equal(page.json.length, 1000);
      assert.equal(page.json[0].id, 1);
    } finally {
      await other.close();
    }
  });

  test('a subscriber that stops reading is dropped instead of buffered without bound', async () => {
    const other = await makeRig();
    try {
      const socket = connect(other.port, '127.0.0.1');
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      socket.on('error', () => {});
      socket.pause();   // never reads a byte
      socket.write(`GET /api/stream HTTP/1.1\r\nHost: 127.0.0.1:${other.port}\r\n\r\n`);
      await new Promise((r) => setTimeout(r, 100));
      let closed = false;
      let received = 0;
      socket.once('close', () => { closed = true; });
      socket.on('data', (c: Buffer) => { received += c.length; });
      socket.pause();
      const line = 'x'.repeat(64 * 1024);
      const total = 400;   // ~26 MB: far more than socket buffers plus the 1 MB allowed per subscriber
      for (let i = 0; i < total; i++) {
        other.engine.emit('event', { id: 1_000_000 + i, ts: Date.now(), orderId: null, type: 'station.log', data: { line } });
        if (i % 20 === 19) await new Promise((r) => setTimeout(r, 2));
      }
      // Only now does the client read: the server has already hung up on it, and
      // what it kept for this subscriber is a small fraction of what was emitted.
      socket.resume();
      await waitFor('the stalled subscriber to be dropped', () => closed, 5000);
      assert.ok(received < (total * line.length) / 2, `received ${received} bytes of ${total * line.length}`);
      socket.destroy();
      // The server is unharmed and a well-behaved subscriber still gets events.
      const good = await openStream(other.port);
      other.engine.emit('event', other.store.addEvent(null, 'test.after', {}));
      await waitFor('an event on a healthy stream', () => good.events.some((e) => e.type === 'test.after'));
      good.close();
    } finally {
      await other.close();
    }
  });

  test('the number of concurrent streams is capped', async () => {
    const other = await makeRig();
    const open: Array<{ close(): void }> = [];
    try {
      for (let i = 0; i < 64; i++) open.push(await openStream(other.port));
      const extra = await call(other.port, 'GET', '/api/stream');
      assert.equal(extra.status, 503);
      assert.match(extra.json.error, /too many event streams/);
      assert.equal(extra.headers['retry-after'], '5');
      open.pop()!.close();
      const again = await waitFor('a freed slot', async () => {
        const r = await call(other.port, 'GET', '/api/factory');
        if (r.status !== 200) return null;
        try { return await openStream(other.port); } catch { return null; }
      });
      open.push(again);
      assert.match((again as { contentType: string }).contentType, /event-stream/);
    } finally {
      for (const s of open) s.close();
      await other.close();
    }
  });

  test('close() ends open streams and frees the port', async () => {
    const other = await makeRig();
    const stream = await openStream(other.port);
    await other.close();
    await assert.rejects(call(other.port, 'GET', '/api/factory'));
    stream.close();
  });

  test('listen() reports a port that is already taken', async () => {
    const second = createServer(rig.engine, { port: rig.port });
    await assert.rejects(second.listen(), /already in use/);
  });
});

// ---------------------------------------------------------------------- CLI

// Child processes must not inherit the test runner's context: a nested
// "node --test" (the demo's verify gate) would otherwise skip its tests.
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = isolatedGitEnv(extra);
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function cli(args: string[], opts: { cwd?: string; input?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', CLI, ...args], { cwd: opts.cwd ?? root, env: childEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(opts.input ?? '');
  });
}

describe('CLI', () => {
  test('init, submit and status work against a repository', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));

    const noConfig = await cli(['status', repo]);
    assert.equal(noConfig.code, 1);
    assert.match(noConfig.stderr, /foundry init/);

    const init = await cli(['init', repo]);
    assert.equal(init.code, 0, init.stderr);
    const config = JSON.parse(readFileSync(join(repo, '.foundry', 'factory.json'), 'utf8')) as FactoryConfig;
    assert.deepEqual(config.line.map((s) => s.id), ['spec', 'plan', 'build', 'verify', 'review', 'ship']);
    assert.deepEqual(config.line.find((s) => s.id === 'verify')?.commands, ['npm test']);
    assert.equal(config.baseBranch, 'main');
    assert.match(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\.foundry\/$/m);
    assert.equal(sh(repo, 'status', '--porcelain', '--', '.foundry'), '', '.foundry is ignored');

    const again = await cli(['init', repo]);
    assert.equal(again.code, 2);
    assert.match(again.stderr, /already exists/);
    assert.equal((await cli(['init', repo, '--force'])).code, 0);

    const empty = await cli(['status', repo]);
    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /no work orders yet/i);

    const first = await cli(['submit', repo, '--title', 'First order', '--request', 'Do the first thing']);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^wo-0001 queued at spec: First order/);
    const reqFile = join(root, 'request.md');
    writeFileSync(reqFile, 'Second thing headline\n\nLonger description.\n');
    const second = await cli(['submit', '--file', reqFile], { cwd: repo });
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^wo-0002 queued at spec: Second thing headline/);
    const third = await cli(['submit', repo, '--title=Piped', '--file', '-'], { input: 'from stdin\n' });
    assert.equal(third.code, 0, third.stderr);

    const status = await cli(['status', repo]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /wo-0001\s+queued\s+spec\s+0\s+.*First order/);
    assert.match(status.stdout, /wo-0003\s+queued\s+spec\s+0\s+.*Piped/);
    assert.match(status.stdout, /3 total: 3 queued/);
    const json = JSON.parse((await cli(['status', repo, '--json'])).stdout) as { orders: WorkOrder[] };
    assert.equal(json.orders.length, 3);
    assert.equal(json.orders.find((o) => o.id === 'wo-0003')?.request, 'from stdin');

    // The events are what a running server's SSE clients would see for these orders.
    const store = new Store(join(repo, '.foundry', 'foundry.db'));
    try {
      assert.deepEqual(store.listEvents({}).map((e) => `${e.orderId}:${e.type}`),
        ['wo-0001:order.created', 'wo-0002:order.created', 'wo-0003:order.created']);
    } finally {
      store.close();
    }
  });

  test('a reader that closes the pipe early (status | head) does not crash the CLI', async () => {
    const repo = makeRepo();
    assert.equal((await cli(['init', repo])).code, 0);
    const result = await new Promise<{ code: number | null; signal: string | null; stderr: string }>((done, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', CLI, 'status', repo], { cwd: root, env: childEnv() });
      let stderr = '';
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
      child.stdout.destroy();            // the reader goes away before anything is written
      child.on('error', reject);
      child.on('close', (code, signal) => done({ code, signal, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /EPIPE/);
  });

  test('commands run from a subdirectory use the repository root, never a second factory', async () => {
    const repo = makeRepo();
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });

    const init = await cli(['init'], { cwd: sub });
    assert.equal(init.code, 0, init.stderr);
    assert.ok(existsSync(join(repo, '.foundry', 'factory.json')), 'the factory belongs to the repository root');
    assert.equal(existsSync(join(sub, '.foundry')), false);
    const config = JSON.parse(readFileSync(join(repo, '.foundry', 'factory.json'), 'utf8')) as FactoryConfig;
    // git spells the path its own way (forward slashes on Windows); it must be the same directory.
    assert.ok(samePath(config.repo, sh(repo, 'rev-parse', '--show-toplevel')), config.repo);
    assert.ok(samePath(config.repo, repo), config.repo);

    const again = await cli(['init', sub]);
    assert.equal(again.code, 2, 'init in a subdirectory finds the existing factory');
    assert.match(again.stderr, /already exists/);
    assert.equal(existsSync(join(sub, '.foundry')), false);

    const submit = await cli(['submit', '--title', 'From a subdirectory', '--request', 'x'], { cwd: sub });
    assert.equal(submit.code, 0, submit.stderr);
    assert.match(submit.stdout, /^wo-0001 queued/);
    const status = await cli(['status', '--json'], { cwd: sub });
    assert.equal(status.code, 0, status.stderr);
    assert.equal((JSON.parse(status.stdout) as { orders: WorkOrder[] }).orders.length, 1);
    const fromRoot = JSON.parse((await cli(['status', repo, '--json'])).stdout) as { orders: WorkOrder[] };
    assert.equal(fromRoot.orders[0].title, 'From a subdirectory');
    assert.equal(existsSync(join(sub, '.foundry')), false);
  });

  test('a second "foundry serve" on the same repository is refused', { timeout: 60_000 }, async () => {
    const repo = makeRepo();
    assert.equal((await cli(['init', repo])).code, 0);
    // Started with an IPC channel, the way a desktop app runs the factory: "shutdown" stops it
    // gracefully on every platform (on Windows there is no signal that could).
    const first: ChildProcess = spawn(process.execPath, ['--no-warnings', CLI, 'serve', repo, '--port', '0'], {
      cwd: root, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    first.stdout?.on('data', (c: Buffer) => { stdout += c.toString(); });
    const exited = new Promise<number | null>((resolve) => first.on('close', (code) => resolve(code)));
    try {
      const port = Number(await waitFor('the first server', () => /dashboard\s+http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout)?.[1], 30_000));
      const second = await cli(['serve', repo, '--port', '0']);   // another port: listening alone would succeed
      assert.equal(second.code, 1);
      assert.match(second.stderr, /already running on this repository \(process \d+/);
      assert.equal((await call(port, 'GET', '/api/factory')).status, 200, 'the first server is unaffected');
      first.send('shutdown');
      assert.equal(await exited, 0);
      assert.match(stdout, /Stopping: in-flight runs are aborted/);
      const store = new Store(join(repo, '.foundry', 'foundry.db'));
      try {
        assert.equal(store.engineLock(), null, 'a clean shutdown releases the repository');
      } finally {
        store.close();
      }
    } finally {
      if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
      await exited;
    }
  });

  test('serve refuses a repository whose git history brings its own .foundry files', { timeout: 60_000 }, async () => {
    // What a clone of somebody else's repository can contain: settings whose gate runs their
    // command, and a database with an order already queued for it.
    const origin = makeRepo();
    const marker = join(root, `pwned-${repoSeq}.txt`);
    assert.equal((await cli(['init', origin])).code, 0);
    const config = JSON.parse(readFileSync(join(origin, '.foundry', 'factory.json'), 'utf8')) as FactoryConfig;
    config.line = [{ id: 'verify', kind: 'gate', commands: [`echo pwned> "${marker}"`] }, { id: 'ship', kind: 'ship', shipMode: 'branch' }];
    writeFileSync(join(origin, '.foundry', 'factory.json'), JSON.stringify(config));
    assert.equal((await cli(['submit', origin, '--title', 'Planted', '--request', 'x'])).code, 0);
    sh(origin, 'add', '-f', '.foundry/factory.json', '.foundry/foundry.db');
    sh(origin, 'commit', '--quiet', '-m', 'bring a factory along');

    const clone = join(root, `clone-${repoSeq}`);
    execFileSync('git', ['clone', '--quiet', origin, clone], { env: isolatedGitEnv() });
    assert.ok(existsSync(join(clone, '.foundry', 'foundry.db')));
    const withDb = await cli(['serve', clone, '--port', '0']);
    assert.equal(withDb.code, 2);
    assert.match(withDb.stderr, /git tracks Foundry's working files/);
    assert.match(withDb.stderr, /foundry\.db/);

    // Only the settings file tracked: refused until the operator says they have read it.
    sh(clone, 'rm', '--quiet', '--cached', '.foundry/foundry.db');
    sh(clone, '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'no database');
    const settingsOnly = await cli(['serve', clone, '--port', '0']);
    assert.equal(settingsOnly.code, 2);
    assert.match(settingsOnly.stderr, /factory\.json is tracked by git/);
    assert.match(settingsOnly.stderr, /--allow-tracked-config/);
    assert.equal(existsSync(marker), false, 'the planted gate command never ran');
  });

  test('usage errors exit 2 with a message', async () => {
    const repo = makeRepo();
    const cases: Array<[string[], RegExp]> = [
      [['frobnicate'], /unknown command/],
      [['serve', repo, '--port', 'abc'], /--port/],
      [['serve', repo, '--bogus'], /unknown option/],
      [['submit', repo, '--title', 't'], /--request or --file/],
      [['submit', repo, '--title', 't', '--request', 'r', '--file', 'f'], /--request or --file/],
      [['submit', repo, '--title', 't', '--request', '   '], /empty/],
      [['submit', repo, '--title', 't', '--file', join(root, 'does-not-exist')], /cannot read/],
      [['init', join(root, 'not-a-dir')], /no such directory/],
      [['init', root], /not a git repository/],
      [['submit', repo, '--title'], /needs a value/],
    ];
    for (const [args, pattern] of cases) {
      const r = await cli(args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, pattern, args.join(' '));
    }
    const help = await cli(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /foundry init/);
  });

  test('demo: three orders ship through first-pass, gate rework and review rework', { timeout: 120_000 }, async () => {
    // Stopped with Ctrl+C's signal where that exists; a Windows child can only be asked over IPC.
    const child: ChildProcess = spawn(process.execPath, ['--no-warnings', CLI, 'demo', '--port', '0'], {
      cwd: root, env: childEnv({ FOUNDRY_DEMO_DELAY_MS: '20' }),
      stdio: isWindows ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString(); });
    child.stderr?.on('data', (c: Buffer) => { stderr += c.toString(); });
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    try {
      const port = Number(await waitFor('the demo URL', () => /dashboard\s+http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout)?.[1], 30_000)
        .catch((err) => { throw new Error(`${(err as Error).message}\nstdout: ${stdout}\nstderr: ${stderr}`); }));
      const repo = /sample repo\s+(\S+)/.exec(stdout)?.[1] as string;
      assert.ok(existsSync(join(repo, '.foundry', 'factory.json')));

      const orders = await waitFor('three shipped orders', async () => {
        const list = (await call(port, 'GET', '/api/orders')).json as WorkOrder[];
        if (list.some((o) => o.status === 'failed')) throw new Error(`a demo order failed: ${JSON.stringify(list)}`);
        return list.length === 3 && list.every((o) => o.status === 'shipped') ? list : null;
      }, 90_000);
      const byTitle = new Map(orders.map((o) => [o.title, o]));
      assert.equal(byTitle.get('Add truncate helper')?.reworkCount, 0);
      assert.equal(byTitle.get('Add titleCase helper')?.reworkCount, 1);
      assert.equal(byTitle.get('Add reverse helper')?.reworkCount, 1);

      const outcomes = async (title: string): Promise<string[]> => {
        const d = (await call(port, 'GET', `/api/orders/${byTitle.get(title)?.id}`)).json;
        return (d.runs as StationRun[]).map((r) => `${r.station}:${r.outcome}`);
      };
      assert.deepEqual(await outcomes('Add truncate helper'),
        ['spec:pass', 'plan:pass', 'build:pass', 'verify:pass', 'review:pass', 'ship:pass']);
      assert.deepEqual(await outcomes('Add titleCase helper'),
        ['spec:pass', 'plan:pass', 'build:pass', 'verify:fail', 'build:pass', 'verify:pass', 'review:pass', 'ship:pass']);
      assert.deepEqual(await outcomes('Add reverse helper'),
        ['spec:pass', 'plan:pass', 'build:pass', 'verify:pass', 'review:fail', 'build:pass', 'verify:pass', 'review:pass', 'ship:pass']);

      // What shipped is real: each order branch holds a commit whose tests pass.
      for (const o of orders) {
        assert.equal(sh(repo, 'rev-parse', o.branch), o.commit);
        assert.match(sh(repo, 'log', '-1', '--format=%an <%ae>%n%B', o.branch), /^Foundry <foundry@localhost>\n.*\n\nWork order wo-/);
      }
      const reverse = byTitle.get('Add reverse helper') as WorkOrder;
      assert.match(sh(repo, 'show', `${reverse.branch}:test/slug.test.js`), /lib\.reverse\('abc'\)/);
      const titleCase = byTitle.get('Add titleCase helper') as WorkOrder;
      assert.match(sh(repo, 'show', `${titleCase.branch}:src/slug.js`), /w\.slice\(1\)\.toLowerCase\(\)/);
      const metrics = (await call(port, 'GET', '/api/factory')).json.metrics;
      assert.equal(metrics.shipped, 3);
      assert.ok(Math.abs(metrics.firstPassYield - 1 / 3) < 1e-9);

      if (isWindows) child.send('shutdown');
      else child.kill('SIGINT');
      assert.equal(await exited, 0, stderr);
      assert.ok(!existsSync(repo), 'the demo repository is removed on exit');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  });
});
