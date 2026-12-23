import cookie from '@fastify/cookie';
import { isUuid, isDevSyncError, DevSyncError, type ErrorCode } from '@devsync/core';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { LimitReachedError, noteLimitReached } from '../modules/plans.js';
import { authenticate } from './authenticate.js';
import type { AuthContext, Deps, RouteDef } from './types.js';

const STATUS: Record<ErrorCode, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  limit_reached: 402,
  unavailable: 503,
  internal: 500,
};

export function errorBody(code: ErrorCode | string, message: string) {
  return { error: { code, message } };
}

/** Same body for "doesn't exist" and "not yours" (§8.1). */
export const NOT_FOUND_BODY = errorBody('not_found', 'Not found');

function originOf(url: string): string {
  return new URL(url).origin;
}

export async function buildApp(deps: Deps, routes: readonly RouteDef[], onRoute?: (method: string, url: string) => void): Promise<FastifyInstance> {
  const options: FastifyServerOptions = { loggerInstance: deps.log as unknown as FastifyBaseLogger, bodyLimit: 64 * 1024, return503OnClosing: true };
  // One trusted hop (the host's proxy) when configured; otherwise X-Forwarded-For is ignored.
  if (deps.config.trustProxy === true) options.trustProxy = (_address: string, hop: number) => hop === 0;
  const app: FastifyInstance = Fastify(options);
  await app.register(cookie);
  if (onRoute) {
    app.addHook('onRoute', (r) => {
      for (const m of [r.method].flat()) if (m !== 'HEAD') onRoute(m, r.url);
    });
  }
  const cloudOrigin = originOf(deps.config.publicUrl);

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (deps.config.secureCookies) reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    return payload;
  });

  app.setErrorHandler(async (err, req, reply) => {
    // The request's transaction is over by now: the billing notice can't be rolled back with it.
    if (err instanceof LimitReachedError) await noteLimitReached(deps, err.orgId, err.limit);
    if (isDevSyncError(err)) {
      if (err.code === 'not_found') return reply.code(404).send(NOT_FOUND_BODY);
      return reply.code(STATUS[err.code]).send(errorBody(err.code, err.message));
    }
    const e = err as { statusCode?: number; code?: string };
    if (e.statusCode === 413) return reply.code(413).send(errorBody('invalid_input', 'Request body too large'));
    if (e.statusCode === 415) return reply.code(415).send(errorBody('invalid_input', 'Unsupported content type'));
    if (e.statusCode === 400) return reply.code(400).send(errorBody('invalid_input', 'Malformed request'));
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(errorBody('internal', 'Internal error'));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(NOT_FOUND_BODY));

  for (const def of routes) {
    app.route({
      method: def.method,
      url: def.url,
      ...(def.bodyLimit ? { bodyLimit: def.bodyLimit } : {}),
      handler: async (req: FastifyRequest, reply) => {
        const params = (req.params ?? {}) as Record<string, string>;
        // Every *Id path parameter must be a UUID; anything else is simply "not found".
        for (const [k, v] of Object.entries(params)) if (k.endsWith('Id') && !isUuid(v)) throw new DevSyncError('not_found', 'Not found');

        let auth: AuthContext | null = null;
        if (def.auth !== 'public') {
          auth = await authenticate(deps, req);
          if (!auth) throw new DevSyncError('unauthenticated', 'Authentication required');
          if (def.auth === 'session' && auth.via !== 'session') throw new DevSyncError('forbidden', 'This action requires a browser session');
          // CSRF: cookie-authenticated state changes must come from our own origin.
          if (auth.via === 'session' && req.method !== 'GET' && req.headers.origin !== cloudOrigin) {
            throw new DevSyncError('forbidden', 'Cross-site request refused');
          }
        }

        let body: unknown = req.body;
        if (def.body) {
          const r = def.body.safeParse(req.body ?? {});
          if (!r.success) {
            throw new DevSyncError('invalid_input', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
          }
          body = r.data;
        }
        const result = await def.handler({
          auth: auth as AuthContext,
          body,
          params: {
            get: (name: string) => {
              const v = params[name];
              if (v === undefined) throw new DevSyncError('not_found', 'Not found');
              return v;
            },
          },
          query: (req.query ?? {}) as Record<string, string | undefined>,
          cookies: { ...req.cookies },
          headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])),
          ip: req.ip,
          userAgent: String(req.headers['user-agent'] ?? '').slice(0, 300),
          reply,
        });
        if (reply.sent) return reply;
        if (result === undefined) return reply.code(def.status ?? 204).send();
        return reply.code(def.status ?? 200).send(result);
      },
    });
  }
  return app;
}
