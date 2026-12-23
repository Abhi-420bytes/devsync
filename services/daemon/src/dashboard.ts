import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DevSyncError, isDevSyncError, type ErrorCode, type Logger } from '@devsync/core';
import { StaticSite, idAfter, notBuilt } from '@devsync/web-static';

/**
 * The local dashboard (§15, local target): the static export plus a small JSON API, on 127.0.0.1 only.
 *
 * - Sign-in: `devsync dashboard` (or VS Code) gets a one-time code over the owner-only socket; the browser
 *   exchanges it for an HttpOnly, SameSite=Strict cookie that lasts 8 hours (§5).
 * - DNS rebinding: the Host header must name this server. CSRF: every POST needs our own Origin and JSON.
 * - Only the methods a person uses in the dashboard are reachable, never hooks, MCP or raw event appends.
 */

export const DASHBOARD_METHODS: ReadonlySet<string> = new Set([
  'identity.whoami', 'project.list', 'project.get', 'project.verify', 'settings.get', 'settings.update',
  'agents.list', 'changes.list', 'members.list', 'memory.search', 'tasks.list', 'facts.list',
  'decision.list', 'decision.decide', 'conflict.list', 'conflict.resolve', 'lock.list', 'lock.break',
  'update.draft', 'update.publish', 'update.discard', 'update.list', 'update.get', 'update.retract', 'notifications.list',
]);

const SESSION_MS = 8 * 3600_000;
const CODE_MS = 120_000;
const COOKIE = 'devsync_dashboard';
const MAX_BODY = 256 * 1024;
const STATUS: Readonly<Record<ErrorCode, number>> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, rate_limited: 429, limit_reached: 402, unavailable: 503, internal: 500,
};

class BodyTooLarge extends Error {}

const hash = (s: string) => createHash('sha256').update(s).digest();

export interface DashboardDeps {
  methods: Record<string, (params: unknown) => unknown>;
  latestSeq(projectId: string): number;
  /** The cloud origin when signed in to the cloud (for links to account and organization pages). */
  cloudUrl(): string | null;
  log: Logger;
}

export class Dashboard {
  private server: Server | null = null;
  private port = 0;
  private readonly site: StaticSite | null;
  private readonly sessions = new Map<string, number>();
  private readonly codes = new Map<string, number>();
  private failures: number[] = [];
  private readonly streams = new Set<ServerResponse>();

  constructor(private readonly deps: DashboardDeps, webRoot: string | null) {
    this.site = webRoot ? new StaticSite({ root: webRoot, routes: ['/', '/auth/', '/p/'], idSegments: ['p'] }) : null;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Listen on 127.0.0.1:`port`; if it is taken, on any free port. Returns the port. */
  async start(port: number): Promise<number> {
    const listen = (p: number) => new Promise<Server>((resolve, reject) => {
      const s = createServer((req, res) => void this.handle(req, res));
      s.once('error', reject);
      s.listen(p, '127.0.0.1', () => {
        s.off('error', reject);
        resolve(s);
      });
    });
    try {
      this.server = await listen(port);
    } catch (err) {
      if ((err as { code?: string }).code !== 'EADDRINUSE' || port === 0) throw err;
      this.deps.log.warn({ port }, 'dashboard port in use; using another');
      this.server = await listen(0);
    }
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  /** A sign-in link with a one-time code in the fragment (never sent to the server in a request line or logged). */
  open(): { url: string; expiresInSec: number } {
    if (!this.server) throw new DevSyncError('unavailable', 'The dashboard is not running');
    const code = randomBytes(32).toString('base64url');
    const now = Date.now();
    for (const [k, exp] of this.codes) if (exp < now) this.codes.delete(k);
    this.codes.set(hash(code).toString('hex'), now + CODE_MS);
    return { url: `${this.origin}/auth/#code=${code}`, expiresInSec: CODE_MS / 1000 };
  }

  async close(): Promise<void> {
    for (const s of this.streams) s.end();
    this.streams.clear();
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  // ── Requests ──

  private hostAllowed(host: string | undefined): boolean {
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
  }

  private send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    if (res.headersSent) return;
    const json = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Content-Length': String(json.length), ...extra,
    });
    res.end(json);
  }

  private error(res: ServerResponse, code: ErrorCode, message: string): void {
    this.send(res, STATUS[code], { error: { code, message: code === 'not_found' ? 'Not found' : message } });
  }

  private session(req: IncomingMessage): boolean {
    const cookies = String(req.headers.cookie ?? '').split(';').map((c) => c.trim());
    const raw = cookies.find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!raw) return false;
    const key = hash(raw).toString('hex');
    const exp = this.sessions.get(key);
    if (!exp) return false;
    if (exp < Date.now()) {
      this.sessions.delete(key);
      return false;
    }
    return true;
  }

  /** State changes must come from our own pages: same Origin, fetch metadata same-origin, JSON body. */
  private sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    const okOrigin = origin === `http://127.0.0.1:${this.port}` || origin === `http://localhost:${this.port}`;
    const site = req.headers['sec-fetch-site'];
    return okOrigin && (site === undefined || site === 'same-origin') && String(req.headers['content-type'] ?? '').startsWith('application/json');
  }

  private body(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      req.on('data', (c: Buffer) => {
        if (over) return;
        size += c.length;
        if (size > MAX_BODY) {
          over = true;
          reject(new BodyTooLarge());
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (over) return;
        if (size === 0) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new DevSyncError('invalid_input', 'Malformed request'));
        }
      });
      req.on('error', reject);
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // DNS rebinding: a page on another name resolving to 127.0.0.1 sends its own Host.
      if (!this.hostAllowed(req.headers.host)) return this.send(res, 421, { error: { code: 'forbidden', message: 'Unknown host' } });
      const url = new URL(req.url ?? '/', this.origin);
      const path = url.pathname;
      if (path.startsWith('/api/')) return await this.api(req, res, path.slice(5), url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return this.error(res, 'not_found', 'Not found');
      if (path === '/config.json') return this.send(res, 200, { target: 'local' });
      const out = this.site && (await this.site.available()) ? await this.site.serve(path) : notBuilt();
      res.writeHead(out.status, { ...out.headers, 'Content-Length': String(out.body.length) });
      res.end(req.method === 'HEAD' ? undefined : out.body);
    } catch (err) {
      this.deps.log.error({ err }, 'dashboard request failed');
      this.error(res, 'internal', 'Internal error');
    }
  }

  private async api(req: IncomingMessage, res: ServerResponse, name: string, url: URL): Promise<void> {
    if (name === 'stream' && req.method === 'GET') return this.stream(req, res, url);
    if (req.method !== 'POST') return this.error(res, 'not_found', 'Not found');
    if (!this.sameOrigin(req)) return this.error(res, 'forbidden', 'Cross-site request refused');

    if (name === 'session') return this.signIn(req, res);
    if (!this.session(req)) return this.error(res, 'unauthenticated', 'Sign in with `devsync dashboard`');
    if (name === 'logout') {
      const raw = String(req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
      if (raw) this.sessions.delete(hash(raw).toString('hex'));
      return this.send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    }
    if (name === 'context') return this.send(res, 200, { target: 'local', cloudUrl: this.deps.cloudUrl() });
    if (!DASHBOARD_METHODS.has(name)) return this.error(res, 'not_found', 'Not found');
    const method = this.deps.methods[name];
    if (!method) return this.error(res, 'not_found', 'Not found');
    let params: unknown;
    try {
      params = await this.body(req);
      const result = await method(params);
      this.send(res, 200, result ?? null);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        // Answer, then drop the connection rather than reading the rest.
        res.on('finish', () => req.destroy());
        return this.send(res, 413, { error: { code: 'invalid_input', message: 'Request body too large' } }, { Connection: 'close' });
      }
      if (isDevSyncError(err)) return this.error(res, err.code, err.message);
      this.deps.log.error({ err, method: name }, 'dashboard call failed');
      this.error(res, 'internal', 'Internal error');
    }
  }

  private async signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = Date.now();
    this.failures = this.failures.filter((t) => t > now - 60_000);
    if (this.failures.length >= 20) return this.error(res, 'rate_limited', 'Too many attempts; run `devsync dashboard` again in a minute');
    const body = (await this.body(req).catch(() => ({}))) as { code?: unknown };
    const code = typeof body.code === 'string' ? body.code : '';
    const key = hash(code);
    let match: string | null = null;
    for (const [k, exp] of this.codes) {
      if (exp >= now && timingSafeEqual(Buffer.from(k, 'hex'), key)) match = k;
    }
    if (!match) {
      this.failures.push(now);
      return this.error(res, 'unauthenticated', 'This sign-in link is invalid or expired. Run `devsync dashboard` again.');
    }
    this.codes.delete(match); // single use
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(hash(token).toString('hex'), now + SESSION_MS);
    this.send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
  }

  /** Server-sent events: `change` whenever the project's event log grows. The page reloads its data. */
  private stream(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.session(req)) return this.error(res, 'unauthenticated', 'Sign in with `devsync dashboard`');
    const projectId = idAfter(`/p/${url.searchParams.get('projectId') ?? ''}/`, 'p');
    if (!projectId) return this.error(res, 'not_found', 'Not found');
    let last: number;
    try {
      last = this.deps.latestSeq(projectId);
    } catch (err) {
      return isDevSyncError(err) ? this.error(res, err.code, err.message) : this.error(res, 'internal', 'Internal error');
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'keep-alive' });
    res.write(`event: ready\ndata: ${JSON.stringify({ seq: last })}\n\n`);
    this.streams.add(res);
    let beats = 0;
    const timer = setInterval(() => {
      try {
        const seq = this.deps.latestSeq(projectId);
        if (seq !== last) {
          last = seq;
          res.write(`event: change\ndata: ${JSON.stringify({ seq })}\n\n`);
        } else if (++beats % 15 === 0) res.write(': keep-alive\n\n');
        if (!this.session(req)) res.end();
      } catch {
        res.end();
      }
    }, 1000);
    timer.unref();
    const stop = () => {
      clearInterval(timer);
      this.streams.delete(res);
    };
    res.on('close', stop);
  }
}
