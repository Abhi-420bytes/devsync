import { StaticSite, notBuilt, type StaticResponse } from '@devsync/web-static';
import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * The cloud target of the dashboard (§15): sign-in and control-plane pages only, from the shared static export.
 * Project content is never served here; it lives in each member's local dashboard.
 */
export const CLOUD_ROUTES = [
  '/', '/login/', '/register/', '/verify-email/', '/forgot-password/', '/reset-password/', '/device/', '/invite/',
  '/account/', '/orgs/', '/projects/',
] as const;

const NOT_FOUND = { error: { code: 'not_found', message: 'Not found' } };

function send(reply: FastifyReply, r: StaticResponse) {
  return reply.code(r.status).headers(r.headers).send(r.body);
}

export function registerSite(app: FastifyInstance, webRoot: string | undefined): void {
  const site = webRoot ? new StaticSite({ root: webRoot, routes: CLOUD_ROUTES, idSegments: ['orgs', 'projects'] }) : null;
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/config.json', async (_req, reply) => reply.header('Cache-Control', 'no-store').send({ target: 'cloud' }));
  // Lowest priority: every API route registered above wins over this.
  app.get('/*', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '/';
    if (path === '/v1' || path.startsWith('/v1/')) return reply.code(404).send(NOT_FOUND);
    if (!site || !(await site.available())) return send(reply, notBuilt());
    return send(reply, await site.serve(path));
  });
}
