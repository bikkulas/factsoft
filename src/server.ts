// HTTP front of the factory: REST + SSE over the Engine, and the static
// dashboard in web/. Localhost-only by default, with Host and Origin checks
// so a web page in the operator's browser cannot drive the factory.

import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, EngineError } from './engine.ts';
import type { FactoryEvent } from './types.ts';

export const DEFAULT_PORT = 4317;
export const DEFAULT_HOST = '127.0.0.1';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 200;
const MAX_NOTE_CHARS = 20_000;
const ORDER_EVENT_LIMIT = 2000;
const REPLAY_PAGE = 1000;
const REPLAY_MAX_EVENTS = 5000;            // a reconnecting stream gets at most this much history
const STREAM_BUFFER_LIMIT = 1024 * 1024;   // unsent bytes after which a stalled subscriber is dropped
const MAX_STREAMS = 64;
const DIFF_MAX_BYTES = 2 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export interface ServerOptions {
  /** Port to bind (default 4317); 0 picks a free port. */
  port?: number;
  /**
   * Address to bind (default 127.0.0.1). While this is a loopback address,
   * requests whose Host header is not a loopback name are refused (DNS
   * rebinding). Binding anything else is an explicit operator decision and
   * turns that check off.
   */
  host?: string;
  /** Directory of the static dashboard (default: `web/` next to `src/`). */
  webDir?: string;
  /**
   * A secret every `/api/*` request must present, as the cookie
   * `foundry_token` or the header `X-Foundry-Token`; without it the answer
   * is 401. For an embedder that is the only legitimate client (the desktop
   * app gives the cookie to its own window): the port is reachable by every
   * local process and every user logged on to the machine.
   */
  token?: string;
}

/** Name of the cookie (and, as `X-Foundry-Token`, the header) that carries `ServerOptions.token`. */
export const TOKEN_COOKIE = 'foundry_token';

export interface FoundryServer {
  listen(): Promise<{ port: number }>;
  close(): Promise<void>;
}

/** An error with an HTTP status; its message is safe to show to the client. */
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Hostname of a Host/authority value, lower-cased, without port or IPv6 brackets. */
function hostnameOf(authority: string): string | null {
  const value = authority.trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    const rest = value.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return value.slice(1, end);
  }
  const m = /^([^:\/\s@]+)(?::\d+)?$/.exec(value);
  return m ? m[1] : null;
}

function isLoopbackBind(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK_NAMES.has(h) || /^127(\.\d{1,3}){3}$/.test(h);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  sendJson(res, status, { error: message });
}

/** Reads and parses a JSON object body. An empty body is `{}`. */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      reject(new HttpError(413, 'request body is larger than 1 MB'));
      return;
    }
    if (type && type !== 'application/json') {
      req.resume();
      reject(new HttpError(415, 'request body must be application/json'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (err: HttpError): void => {
      if (done) return;
      done = true;
      chunks.length = 0;
      req.resume();   // drain what is left so the error response can be delivered
      reject(err);
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) fail(new HttpError(413, 'request body is larger than 1 MB'));
      else chunks.push(chunk);
    });
    req.on('error', () => fail(new HttpError(400, 'could not read the request body')));
    req.on('aborted', () => fail(new HttpError(400, 'request aborted')));
    req.on('end', () => {
      if (done) return;
      done = true;
      if (size === 0) {
        resolvePromise({});
        return;
      }
      if (!type) {
        reject(new HttpError(415, 'request body must be application/json'));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new HttpError(400, 'request body is not valid JSON'));
        return;
      }
      if (!isObject(parsed)) {
        reject(new HttpError(400, 'request body must be a JSON object'));
        return;
      }
      resolvePromise(parsed);
    });
  });
}

function parseEventId(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (!/^\d{1,15}$/.test(raw.trim())) throw new HttpError(400, 'event id must be a non-negative integer');
  return Number(raw.trim());
}

// Windows resolves more names to a file than the one spelled out: `a.js.` and
// `a.js ` (trailing dots/spaces are dropped), `a.js::$DATA` and `C:x` (streams,
// drives), `nul`/`con`/`com1` (devices, with any extension) and 8.3 short
// names (`INDEX~1.HTM`). None of them is a way to ask for a dashboard file,
// so they are refused on every platform.
const WINDOWS_ODD_SEGMENT = /[:*?"<>|]|[. ]$|~\d|^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\.|$)/i;

export function createServer(engine: Engine, opts: ServerOptions = {}): FoundryServer {
  const host = opts.host && opts.host.trim() ? opts.host.trim() : DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${String(opts.port)}`);
  }
  const enforceLocalHost = isLoopbackBind(host);
  if (opts.token !== undefined && opts.token.length < 16) throw new Error('token must be at least 16 characters');
  const token = opts.token === undefined ? null : Buffer.from(opts.token, 'utf8');
  const webDir = resolve(opts.webDir ?? join(fileURLToPath(new URL('.', import.meta.url)), '..', 'web'));
  const streams = new Set<ServerResponse>();   // every open event stream, replaying or live
  const live = new Set<ServerResponse>();      // those past their replay, receiving engine events
  let server: Server | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let closing: Promise<void> | null = null;

  // ------------------------------------------------------------------ SSE

  function writeEvent(res: ServerResponse, ev: FactoryEvent): boolean {
    return res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
  }

  function dropStream(res: ServerResponse): void {
    streams.delete(res);
    live.delete(res);
    if (!res.destroyed) res.destroy();
  }

  /**
   * Writes to one subscriber. A subscriber that has stopped reading is
   * dropped once its unsent backlog passes the limit, instead of buffering
   * every further event in memory; EventSource reconnects with Last-Event-ID
   * and replays what it missed.
   */
  function send(res: ServerResponse, write: () => void): void {
    try {
      if (res.writableLength > STREAM_BUFFER_LIMIT) {
        dropStream(res);
        return;
      }
      write();
    } catch {
      dropStream(res);
    }
  }

  const onEngineEvent = (ev: FactoryEvent): void => {
    for (const res of live) send(res, () => { writeEvent(res, ev); });
  };

  /** Resolves when the response can take more data, or is gone. */
  function drained(res: ServerResponse): Promise<void> {
    return new Promise((done) => {
      const finish = (): void => {
        res.off('drain', finish);
        res.off('close', finish);
        done();
      };
      res.on('drain', finish);
      res.on('close', finish);
    });
  }

  async function openStream(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const header = req.headers['last-event-id'];
    const after = parseEventId(typeof header === 'string' ? header : url.searchParams.get('after'));
    if (streams.size >= MAX_STREAMS) {
      res.setHeader('Retry-After', '5');
      throw new HttpError(503, 'too many event streams are open');
    }
    streams.add(res);
    const drop = (): void => { streams.delete(res); live.delete(res); };
    req.on('close', drop);
    res.on('close', drop);
    res.on('error', drop);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write('retry: 2000\n: connected\n\n');
    if (after !== undefined) {
      // History is replayed a page at a time, waiting for the client to read
      // (and yielding to the event loop) between pages, and only the most
      // recent REPLAY_MAX_EVENTS: older history is served by GET /api/events.
      let cursor = after;
      const newest = engine.store.listEvents({ limit: 1 })[0]?.id ?? 0;
      if (newest - cursor > REPLAY_MAX_EVENTS) {
        cursor = newest - REPLAY_MAX_EVENTS;
        res.write(`: replay starts after event ${cursor}; older events are at /api/events\n\n`);
      }
      for (;;) {
        if (res.destroyed || !streams.has(res)) return;
        const page = engine.store.listEvents({ afterId: cursor, limit: REPLAY_PAGE });
        let ok = true;
        for (const ev of page) ok = writeEvent(res, ev);
        // The last (short) page and the subscription below happen in one
        // synchronous block, so no event can fall between replay and live.
        if (page.length < REPLAY_PAGE) break;
        cursor = page[page.length - 1].id;
        if (ok) await new Promise<void>((next) => { setImmediate(next); });
        else await drained(res);
      }
    }
    live.add(res);
  }

  // ---------------------------------------------------------------- static

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'malformed path');
    }
    if (decoded.includes('\0') || decoded.includes('\\')) throw new HttpError(400, 'malformed path');
    if (decoded.split('/').some((part) => part === '..' || (part.startsWith('.') && part.length > 1)
      || WINDOWS_ODD_SEGMENT.test(part))) {
      throw new HttpError(404, 'not found');    // no traversal, no dotfiles, no Windows aliases
    }
    const rel = decoded === '/' || decoded === '' ? 'index.html' : decoded.replace(/^\/+/, '');
    const file = normalize(join(webDir, rel));
    if (file !== webDir && !file.startsWith(webDir + sep)) throw new HttpError(404, 'not found');
    let info;
    try {
      info = await stat(file);
    } catch {
      throw new HttpError(404, 'not found');
    }
    if (!info.isFile()) throw new HttpError(404, 'not found');
    const headers: Record<string, string | number> = {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await new Promise<void>((done) => {
      const stream = createReadStream(file);
      stream.on('error', () => { res.destroy(); done(); });
      res.on('close', () => { stream.destroy(); done(); });
      stream.pipe(res);
    });
  }

  // ------------------------------------------------------------------- API

  function optionalString(body: Record<string, unknown>, key: string, max: number): string | undefined {
    const v = body[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') throw new HttpError(400, `${key} must be a string`);
    if (v.length > max) throw new HttpError(400, `${key} is too long (max ${max} characters)`);
    return v;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        throw new HttpError(400, 'malformed path');
      }
    });
    const route = parts.join('/');
    const allow = (...methods: string[]): void => {
      if (!methods.includes(method)) {
        res.setHeader('Allow', methods.join(', '));
        throw new HttpError(405, `method ${method} is not allowed here`);
      }
    };

    if (route === 'factory') {
      allow('GET');
      sendJson(res, 200, { config: engine.config, metrics: engine.store.metrics() });
      return;
    }
    if (route === 'events') {
      allow('GET');
      const after = parseEventId(url.searchParams.get('after'));
      sendJson(res, 200, engine.store.listEvents(after === undefined ? {} : { afterId: after }));
      return;
    }
    if (route === 'stream') {
      allow('GET');
      await openStream(req, res, url);
      return;
    }
    if (route === 'orders') {
      allow('GET', 'POST');
      if (method === 'GET') {
        sendJson(res, 200, engine.store.listOrders());
        return;
      }
      const body = await readJsonBody(req);
      const title = body.title;
      const request = body.request;
      if (typeof title !== 'string' || !title.trim()) throw new HttpError(400, 'title is required');
      if (typeof request !== 'string' || !request.trim()) throw new HttpError(400, 'request is required');
      if (title.trim().length > MAX_TITLE_CHARS) {
        throw new HttpError(400, `title is too long (max ${MAX_TITLE_CHARS} characters)`);
      }
      sendJson(res, 201, engine.submit(title.trim(), request.trim()));
      return;
    }
    if (parts[0] === 'orders' && parts.length >= 2 && parts.length <= 3) {
      const id = parts[1];
      const action = parts[2];
      if (action === undefined) {
        allow('GET');
        const order = engine.store.getOrder(id);
        if (!order) throw new HttpError(404, `no work order ${id}`);
        sendJson(res, 200, {
          order,
          runs: engine.store.listRuns(id),
          events: engine.store.listEvents({ orderId: id, limit: ORDER_EVENT_LIMIT }),
        });
        return;
      }
      if (action === 'diff') {
        allow('GET');
        // Asynchronous and capped: a large diff must not stall the scheduler.
      sendJson(res, 200, { diff: await engine.diffAsync(id, DIFF_MAX_BYTES) });
        return;
      }
      if (action === 'cancel') {
        allow('POST');
        await readJsonBody(req);
        sendJson(res, 200, engine.cancel(id));
        return;
      }
      if (action === 'retry') {
        allow('POST');
        const body = await readJsonBody(req);
        const fromStation = optionalString(body, 'fromStation', 64);
        if (fromStation !== undefined && !engine.config.line.some((s) => s.id === fromStation)) {
          throw new HttpError(400, `unknown station: ${fromStation}`);
        }
        sendJson(res, 200, engine.retry(id, fromStation));
        return;
      }
      if (action === 'decision') {
        allow('POST');
        const body = await readJsonBody(req);
        if (typeof body.approve !== 'boolean') throw new HttpError(400, 'approve must be true or false');
        const note = optionalString(body, 'note', MAX_NOTE_CHARS);
        sendJson(res, 200, engine.decide(id, body.approve, note));
        return;
      }
    }
    throw new HttpError(404, 'not found');
  }

  // ------------------------------------------------------------- dispatch

  /**
   * Host / Origin policy. Throws HttpError(403) for requests a browser was
   * tricked into making: anything addressed to a non-loopback Host, every
   * cross-origin write, and cross-site reads of the API (a page cannot see
   * the response, but it could still make the factory do the work).
   */
  function checkOrigin(req: IncomingMessage, isApi: boolean): void {
    const hostHeader = req.headers.host;
    const hostName = typeof hostHeader === 'string' ? hostnameOf(hostHeader) : null;
    if (enforceLocalHost && (hostName === null || !LOOPBACK_NAMES.has(hostName))) {
      throw new HttpError(403, 'forbidden: this server only answers requests addressed to localhost');
    }
    const method = req.method ?? 'GET';
    const safe = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    if (safe && !isApi) return;             // static dashboard files
    if (safe) {
      // <img>, <script> and friends send no Origin on a GET; browsers do say where it came from.
      const site = req.headers['sec-fetch-site'];
      if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
        throw new HttpError(403, 'forbidden: cross-origin requests are not allowed');
      }
    }
    const origin = req.headers.origin;
    if (origin === undefined) return;       // not a browser cross-origin request (curl, CLI)
    let originHost: string | null = null;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') originHost = parsed.host.toLowerCase();
    } catch { /* "null" or garbage: treated as cross-origin */ }
    if (originHost === null || typeof hostHeader !== 'string' || originHost !== hostHeader.trim().toLowerCase()) {
      throw new HttpError(403, 'forbidden: cross-origin requests are not allowed');
    }
  }

  /** Throws HttpError(401) unless the request carries the server's token (when it has one). */
  function checkToken(req: IncomingMessage): void {
    if (token === null) return;
    const offered: string[] = [];
    const header = req.headers['x-foundry-token'];
    if (typeof header === 'string') offered.push(header);
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const eq = part.indexOf('=');
      if (eq !== -1 && part.slice(0, eq).trim() === TOKEN_COOKIE) offered.push(part.slice(eq + 1).trim());
    }
    const ok = offered.some((value) => {
      const given = Buffer.from(value, 'utf8');
      return given.length === token.length && timingSafeEqual(given, token);
    });
    if (!ok) throw new HttpError(401, 'unauthorized: this factory only answers its own window');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      let url: URL | null = null;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch { /* reported below, after the Host check */ }
      // Decided on the parsed path, exactly as the dispatch below does.
      const isApi = url === null || url.pathname === '/api' || url.pathname.startsWith('/api/');
      checkOrigin(req, isApi);
      if (isApi) checkToken(req);
      if (url === null) throw new HttpError(400, 'malformed URL');
      // new URL() resolves dot segments; refuse them outright in the raw target instead.
      const rawPath = (req.url ?? '/').split('?')[0];
      if (/(^|\/)(\.|%2e){2}(\/|$)/i.test(rawPath)) throw new HttpError(404, 'not found');
      if (isApi) {
        await handleApi(req, res, url);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        throw new HttpError(405, `method ${req.method ?? ''} is not allowed here`);
      }
      await serveStatic(req, res, url.pathname);
    } catch (err) {
      if (err instanceof HttpError) {
        // After a refused body the rest of the upload is not read: close the connection.
        sendError(res, err.status, err.message, err.status === 413 ? { Connection: 'close' } : {});
      } else if (err instanceof EngineError) {
        sendError(res, err.status, err.message);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        try {
          engine.store.addEvent(null, 'factory.error', { source: 'server', message });
        } catch { /* store closed */ }
        sendError(res, 500, 'internal server error');
      }
    }
  }

  // ------------------------------------------------------------ lifecycle

  function listen(): Promise<{ port: number }> {
    if (server) return Promise.reject(new Error('server is already listening'));
    const srv = createHttpServer((req, res) => { void handle(req, res); });
    server = srv;
    closing = null;
    srv.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    });
    return new Promise((resolvePromise, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server = null;
        const why = err.code === 'EADDRINUSE' ? `port ${port} on ${host} is already in use`
          : err.code === 'EACCES' ? `not permitted to bind ${host}:${port}`
          : err.message;
        reject(new Error(`cannot start the server: ${why}`));
      };
      srv.once('error', onError);
      srv.listen(port, host, () => {
        srv.off('error', onError);
        engine.on('event', onEngineEvent);
        heartbeat = setInterval(() => {
          for (const res of live) send(res, () => { res.write(': ping\n\n'); });
        }, HEARTBEAT_MS);
        heartbeat.unref();
        const addr = srv.address();
        resolvePromise({ port: typeof addr === 'object' && addr ? addr.port : port });
      });
    });
  }

  function close(): Promise<void> {
    if (closing) return closing;
    const srv = server;
    if (!srv) return Promise.resolve();
    closing = new Promise<void>((done) => {
      engine.off('event', onEngineEvent);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      for (const res of streams) res.end();
      streams.clear();
      live.clear();
      srv.close(() => {
        server = null;
        done();
      });
      srv.closeIdleConnections();
      // Give in-flight requests a moment, then drop whatever is left.
      const force = setTimeout(() => srv.closeAllConnections(), 1000);
      force.unref();
    });
    return closing;
  }

  return { listen, close };
}
