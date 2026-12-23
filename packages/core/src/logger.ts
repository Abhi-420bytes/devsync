import { pino, type Logger, type LoggerOptions, type DestinationStream } from 'pino';
import { redactDeep, redactString } from './redact.js';

export type { Logger } from 'pino';

/**
 * Structured logger. Every log object and message passes through the secret scanner,
 * so a token that reaches a log call is still never written (ARCHITECTURE §16.4).
 */
export function createLogger(options: { name: string; level?: string }, destination?: DestinationStream): Logger {
  const opts: LoggerOptions = {
    name: options.name,
    level: options.level ?? process.env['DEVSYNC_LOG_LEVEL'] ?? 'info',
    formatters: {
      log: (obj) => redactDeep(obj),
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
