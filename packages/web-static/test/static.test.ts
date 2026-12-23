import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StaticSite, cspFor, idAfter, mapIds } from '../src/index.js';

let root: string;
const put = (rel: string, body: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const ID = '0190a1b2-0000-7000-8000-00000000abcd';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dws-'));
  put('index.html', '<html><script>self.a=1</script><script src="/_next/static/x.js"></script></html>');
  put('404.html', '<html>missing</html>');
  put('p/_/index.html', '<html>project</html>');
  put('p/_/memory/index.html', '<html>memory</html>');
  put('p/_/memory/__next.p.$d$project.memory.__PAGE__.txt', 'rsc');
  put('login/index.html', '<html>login</html>');
  put('_next/static/x.js', 'console.log(1)');
  writeFileSync(join(tmpdir(), 'secret.txt'), 'outside');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('mapIds and idAfter', () => {
  it('maps a UUID after an id segment onto the exported placeholder', () => {
    expect(mapIds(`/p/${ID}/memory/`, ['p'])).toBe('/p/_/memory/');
    expect(mapIds(`/orgs/${ID}/projects/${ID}/`, ['orgs', 'projects'])).toBe('/orgs/_/projects/_/');
    expect(mapIds('/p/not-an-id/memory/', ['p'])).toBe('/p/not-an-id/memory/');
    expect(idAfter(`/p/${ID.toUpperCase()}/x`, 'p')).toBe(ID);
    expect(idAfter('/p/_/x', 'p')).toBeNull();
  });
});

describe('cspFor', () => {
  it('allows exactly the inline scripts by hash', () => {
    const csp = cspFor('<script>a()</script><script src="/x.js"></script><script type="application/json">{}</script>');
    const h = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
    expect(csp).toContain(`script-src 'self' ${h('a()')} ${h('{}')}`);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
  });
});

describe('StaticSite', () => {
  const site = () => new StaticSite({ root, routes: ['/', '/p/'], idSegments: ['p'] });

  it('serves pages for real ids from the placeholder, with security headers', async () => {
    const r = await site().serve(`/p/${ID}/memory/`);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('<html>memory</html>');
    expect(r.headers['Content-Security-Policy']).toContain("default-src 'none'");
    expect(r.headers['X-Frame-Options']).toBe('DENY');
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect((await site().serve(`/p/${ID}/memory`)).status).toBe(200);
    expect((await site().serve(`/p/${ID}/memory/__next.p.$d$project.memory.__PAGE__.txt`)).body.toString()).toBe('rsc');
  });

  it('serves assets with a long cache, and the home page with its inline script allowed', async () => {
    expect((await site().serve('/_next/static/x.js')).headers['Cache-Control']).toContain('immutable');
    const home = await site().serve('/');
    expect(home.headers['Content-Security-Policy']).toMatch(/script-src 'self' 'sha256-/);
  });

  it('refuses routes of the other target, traversal and odd paths with the 404 page', async () => {
    for (const p of ['/login/', '/p/../../secret.txt', '/p/%2e%2e/%2e%2e/secret.txt', '/p/_/%00', '/%E0%A4%A', '/p\\..\\x', 'relative']) {
      const r = await site().serve(p);
      expect(r.status, p).toBe(404);
      expect(r.body.toString(), p).not.toContain('outside');
    }
    expect((await site().serve('/p/not-an-id/memory/')).status).toBe(404);
  });
});
