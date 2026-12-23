import { pino, type Logger, type LoggerOptions, type DestinationStream } from 'pino';
import { redactDeep, redactString } from './redact.js';

export type { Logger } from 'pino';

/**
 * HTTP requests and responses (fastify logs them as `req` and `res`) are reduced to a few plain fields before the
 * secret scanner sees them: the raw objects hold sockets that refer to themselves. The query string is dropped, as it
 * can carry credentials (OAuth codes, one-time links).
 */
function shortHttp(obj: Record<string, unknown>): Record<string, unknown> {
  const out = { ...obj };
  const req = obj['req'];
  if (req && typeof req === 'object' && 'method' in req) {
    const r = req as { method?: unknown; url?: unknown };
    out['req'] = { method: String(r.method), url: typeof r.url === 'string' ? r.url.split('?')[0] : undefined };
  }
  const res = obj['res'];
  if (res && typeof res === 'object' && 'statusCode' in res) out['res'] = { statusCode: (res as { statusCode?: unknown }).statusCode };
  return out;
}

/**
 * Structured logger. Every log object and message passes through the secret scanner,
 * so a token that reaches a log call is still never written (ARCHITECTURE §16.4).
 */
export function createLogger(options: { name: string; level?: string }, destination?: DestinationStream): Logger {
  const opts: LoggerOptions = {
    name: options.name,
    level: options.level ?? process.env['DEVSYNC_LOG_LEVEL'] ?? 'info',
    formatters: {
      log: (obj) => redactDeep(shortHttp(obj)),
    },
    hooks: {
      logMethod(args, method) {
        const cleaned = args.map((a: unknown) => (typeof a === 'string' ? redactString(a) : a));
        return method.apply(this, cleaned as Parameters<typeof method>);
      },
    },
  };
  return destination ? pino(opts, destination) : pino(opts);
}
