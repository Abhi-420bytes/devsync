import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { DaemonClient, startDaemon, type RunningDaemon } from '@devsync/daemon';

/** The local dashboard server (§15): sign-in by one-time code, Host and Origin checks, method allow-list, live stream. */

const silent = createLogger({ name: 'test', level: 'silent' });
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

let base: string;
let repo: string;
let daemon: RunningDaemon;
let client: DaemonClient;
let projectId: string;
let port: number;

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string; json: unknown }

function http(method: string, path: string, opts: { body?: unknown; cookie?: string; host?: string; origin?: string | null; type?: string | null } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host: opts.host ?? `127.0.0.1:${port}` };
    if (opts.cookie) headers['cookie'] = opts.cookie;
    const origin = opts.origin === undefined ? (method === 'POST' ? `http://127.0.0.1:${port}` : null) : opts.origin;
    if (origin) headers['origin'] = origin;
    const type = opts.type === undefined ? (method === 'POST' ? 'application/json' : null) : opts.type;
    if (type) headers['content-type'] = type;
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function signIn(): Promise<string> {
  const { url } = await client.call<{ url: string }>('dashboard.open');
  const code = new URL(url).hash.replace('#code=', '');
  const r = await http('POST', '/api/session', { body: { code } });
  expect(r.status).toBe(200);
  const cookie = String(([] as string[]).concat(r.headers['set-cookie'] ?? [])[0]).split(';')[0] ?? '';
  return cookie;
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'dsd-'));
  repo = join(base, 'repo');
  const web = join(base, 'web');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(web, 'p', '_'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<html><script>window.x=1</script>home</html>');
  writeFileSync(join(web, 'p', '_', 'index.html'), '<html>project page</html>');
  writeFileSync(join(web, '404.html'), '<html>missing</html>');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: GIT_ENV });
  daemon = await startDaemon({ home: join(base, 'home'), logger: silent, dashboard: { port: 0, webRoot: web } });
  port = Number(new URL(daemon.dashboardUrl ?? '').port);
  client = await DaemonClient.connect(daemon.paths.socketPath);
  await client.call('identity.setDev', { email: 'alice@example.com', displayName: 'Alice Chen' });
  projectId = (await client.registerProject('Demo', repo)).projectId;
});

afterEach(async () => {
  client.close();
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
});

describe('local dashboard server', () => {
  it('listens on 127.0.0.1 only and serves pages for real project ids with a hashed CSP', async () => {
    expect(daemon.dashboardUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const home = await http('GET', '/');
    expect(home.status).toBe(200);
    expect(home.headers['content-security-policy']).toMatch(/script-src 'self' 'sha256-/);
    expect((await http('GET', `/p/${projectId}/`)).body).toBe('<html>project page</html>');
    expect(await http('GET', '/config.json')).toMatchObject({ status: 200, json: { target: 'local' } });
    // Cloud-only pages are not served here.
    expect((await http('GET', '/login/')).status).toBe(404);
  });

  it('refuses any other Host name (DNS rebinding), even with a valid session', async () => {
    const cookie = await signIn();
    for (const host of ['evil.example:80', `evil.example:${port}`, `127.0.0.1.nip.io:${port}`, `127.0.0.1:${port + 1}`]) {
      expect((await http('GET', '/', { host })).status, host).toBe(421);
      expect((await http('POST', '/api/project.list', { host, cookie })).status, host).toBe(421);
    }
    expect((await http('GET', '/', { host: `localhost:${port}` })).status).toBe(200);
  });

  it('signs in with a one-time code from the socket, once only', async () => {
    const { url } = await client.call<{ url: string }>('dashboard.open');
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/auth/#code=[A-Za-z0-9_-]{43}$`));
    const code = new URL(url).hash.replace('#code=', '');
    const first = await http('POST', '/api/session', { body: { code } });
    expect(first.status).toBe(200);
    const setCookie = String(([] as string[]).concat(first.headers['set-cookie'] ?? [])[0]);
    expect(setCookie).toMatch(/^devsync_dashboard=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800$/);
    expect((await http('POST', '/api/session', { body: { code } })).status).toBe(401);
    expect((await http('POST', '/api/session', { body: { code: 'guess' } })).status).toBe(401);
  });

  it('requires a session for the API, and our Origin and JSON for every POST', async () => {
    expect((await http('POST', '/api/project.list')).status).toBe(401);
    expect((await http('POST', '/api/project.list', { cookie: 'devsync_dashboard=forged' })).status).toBe(401);
    const cookie = await signIn();
    expect((await http('POST', '/api/project.list', { cookie })).status).toBe(200);
    expect((await http('POST', '/api/project.list', { cookie, origin: 'http://evil.example' })).status).toBe(403);
    expect((await http('POST', '/api/project.list', { cookie, origin: null })).status).toBe(403);
    expect((await http('POST', '/api/project.list', { cookie, type: 'text/plain' })).status).toBe(403);
    expect((await http('POST', '/api/session', { origin: 'http://evil.example', body: { code: 'x' } })).status).toBe(403);
    expect((await http('GET', '/api/project.list', { cookie })).status).toBe(404);
    expect((await http('POST', '/api/project.list', { cookie, body: 'x'.repeat(300 * 1024) })).status).toBe(413);
  });

  it('exposes only the methods people use, never hooks, MCP, raw events or sign-in codes', async () => {
    const cookie = await signIn();
    for (const m of ['hook.event', 'mcp.call', 'mcp.attach', 'events.append', 'events.list', 'identity.setDev', 'dashboard.open', 'auth.logout', 'project.register', 'editor.saved', 'system.health', 'constructor', '__proto__']) {
      expect((await http('POST', `/api/${m}`, { cookie, body: {} })).status, m).toBe(404);
    }
    const projects = await http('POST', '/api/project.list', { cookie });
    expect(projects.json).toMatchObject([{ projectId, name: 'Demo' }]);
  });

  it("answers 'not found' the same way for projects that don't exist and ones you can't see", async () => {
    const cookie = await signIn();
    const r = await http('POST', '/api/project.get', { cookie, body: { projectId: randomUUID() } });
    expect(r).toMatchObject({ status: 404, json: { error: { code: 'not_found', message: 'Not found' } } });
    expect((await http('GET', `/api/stream?projectId=${randomUUID()}`, { cookie })).status).toBe(404);
  });

  it('streams a change event when the project log grows', async () => {
    const cookie = await signIn();
    const got = await new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: `/api/stream?projectId=${projectId}`, headers: { host: `127.0.0.1:${port}`, cookie } }, (res) => {
        let text = '';
        let triggered = false;
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          text += c;
          if (!triggered && text.includes('event: ready')) {
            triggered = true;
            client.call('hook.event', { event: 'SessionStart', input: { cwd: repo, session_id: 'S1', source: 'startup' } }).catch(reject);
          }
          if (text.includes('event: change')) {
            req.destroy();
            resolve(text);
          }
        });
      });
      req.on('error', (e) => (String(e).includes('socket hang up') ? undefined : reject(e)));
      req.end();
      setTimeout(() => reject(new Error('no change event')), 8000).unref();
    });
    expect(got).toMatch(/event: change\ndata: \{"seq":\d+\}/);
  });

  it('signing out ends the session', async () => {
    const cookie = await signIn();
    expect((await http('POST', '/api/logout', { cookie })).status).toBe(200);
    expect((await http('POST', '/api/project.list', { cookie })).status).toBe(401);
  });

  it('is off unless asked for', async () => {
    const other = await startDaemon({ home: join(base, 'home2'), logger: silent });
    const c = await DaemonClient.connect(other.paths.socketPath);
    try {
      expect(other.dashboardUrl).toBeNull();
      await expect(c.call('dashboard.open')).rejects.toThrow(/dashboard is off/);
    } finally {
      c.close();
      await other.close();
    }
  });
});
