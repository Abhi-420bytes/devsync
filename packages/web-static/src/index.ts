import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

/**
 * Serves the dashboard's static export (§15) for the daemon (local target) and the cloud (cloud target).
 *
 * - Pages for dynamic segments are exported once with the id `_`; a real UUID in that segment is mapped onto it.
 * - Only the routes of the target are served; everything else is a 404 page.
 * - HTML gets a Content-Security-Policy that allows the page's own inline scripts by hash and nothing else inline.
 */

export interface SiteOptions {
  /** The export folder (`apps/web/out`). */
  root: string;
  /** Route prefixes this target serves, e.g. `/p/`. `/` alone means only the home page. Assets are always served. */
  routes: readonly string[];
  /** Path segments followed by an id, e.g. `p`, `orgs`, `projects`. */
  idSegments: readonly string[];
  /** Extra `connect-src` sources (the cloud's own origin needs none). */
  connectSrc?: readonly string[];
}

export interface StaticResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/x-component; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALWAYS = ['/_next/', '/favicon.ico', '/icon.svg'];
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

/** `/p/<uuid>/memory/` → `/p/_/memory/`. Anything that isn't a UUID after an id segment is left alone (and won't exist). */
export function mapIds(path: string, idSegments: readonly string[]): string {
  const parts = path.split('/');
  for (let i = 1; i < parts.length - 1; i++) {
    if (idSegments.includes(parts[i] ?? '') && UUID.test(parts[i + 1] ?? '')) parts[i + 1] = '_';
  }
  return parts.join('/');
}

/** The id that follows `segment` in a path, if it is a UUID. */
export function idAfter(path: string, segment: string): string | null {
  const parts = path.split('/');
  const i = parts.indexOf(segment);
  const id = i >= 0 ? parts[i + 1] : undefined;
  return id && UUID.test(id) ? id.toLowerCase() : null;
}

/** The CSP for an HTML page: its inline scripts by SHA-256, scripts and styles otherwise only from this origin. */
export function cspFor(html: string, connectSrc: readonly string[] = []): string {
  const hashes = new Set<string>();
  for (const m of html.matchAll(INLINE_SCRIPT)) {
    const body = m[1] ?? '';
    if (body.trim()) hashes.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  return [
    "default-src 'none'",
    `script-src 'self' ${[...hashes].join(' ')}`.trim(),
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${connectSrc.length ? ` ${connectSrc.join(' ')}` : ''}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; ');
}

function securityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

export class StaticSite {
  private readonly cache = new Map<string, { body: Buffer; csp: string | null; mtimeMs: number }>();

  constructor(private readonly opts: SiteOptions) {}

  /** True when the export exists. */
  async available(): Promise<boolean> {
    for (const f of ['index.html', '404.html']) {
      try {
        if ((await stat(join(this.opts.root, f))).isFile()) return true;
      } catch {
        // try the next
      }
    }
    return false;
  }

  private routeAllowed(path: string): boolean {
    if (ALWAYS.some((a) => path === a || path.startsWith(a))) return true;
    return this.opts.routes.some((r) => (r === '/' ? path === '/' || path === '/index.html' : path === r.replace(/\/$/, '') || path.startsWith(r)));
  }

  private async load(rel: string): Promise<{ body: Buffer; csp: string | null } | null> {
    const file = normalize(join(this.opts.root, rel));
    if (!file.startsWith(normalize(this.opts.root) + sep)) return null;
    let st;
    try {
      st = await stat(file);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    const hit = this.cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit;
    const body = await readFile(file);
    const csp = extname(file) === '.html' ? cspFor(body.toString('utf8'), this.opts.connectSrc) : null;
    const entry = { body, csp, mtimeMs: st.mtimeMs };
    if (body.length < 4 * 1024 * 1024) this.cache.set(file, entry);
    return entry;
  }

  /** Answer a GET or HEAD for `rawPath` (the URL path, still percent-encoded, without the query). */
  async serve(rawPath: string): Promise<StaticResponse> {
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return this.notFound();
    }
    if (path.includes('\0') || path.includes('\\') || path.split('/').includes('..') || !path.startsWith('/')) return this.notFound();
    if (!this.routeAllowed(path)) return this.notFound();
    const mapped = mapIds(path, this.opts.idSegments);
    const candidates = mapped.endsWith('/') ? [`${mapped}index.html`] : extname(mapped) ? [mapped] : [`${mapped}/index.html`, `${mapped}.html`];
    for (const c of candidates) {
      const f = await this.load(c);
      if (!f) continue;
      const type = TYPES[extname(c)] ?? 'application/octet-stream';
      const headers: Record<string, string> = { ...securityHeaders(), 'Content-Type': type };
      if (f.csp) headers['Content-Security-Policy'] = f.csp;
      headers['Cache-Control'] = c.startsWith('/_next/static/') ? 'public, max-age=31536000, immutable' : 'no-store';
      return { status: 200, headers, body: f.body };
    }
    return this.notFound();
  }

  private async notFound(): Promise<StaticResponse> {
    const page = await this.load('/404.html');
    const headers: Record<string, string> = { ...securityHeaders(), 'Cache-Control': 'no-store' };
    if (page) return { status: 404, headers: { ...headers, 'Content-Type': TYPES['.html'] ?? 'text/html', 'Content-Security-Policy': page.csp ?? "default-src 'none'" }, body: page.body };
    return { status: 404, headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': "default-src 'none'" }, body: Buffer.from('Not found') };
  }
}

/** Shown when the dashboard has not been built. */
export function notBuilt(): StaticResponse {
  return {
    status: 503,
    headers: { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'no-store' },
    body: Buffer.from('The DevSync dashboard has not been built. Run: pnpm --filter @devsync/web build'),
  };
}
