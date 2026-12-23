export type ErrorCode =
  | 'invalid_input'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  /** The organization's plan doesn't allow more (projects, members, synced events). */
  | 'limit_reached'
  | 'unavailable'
  | 'internal';

/**
 * The only error type that crosses package and process boundaries.
 * `message` must be safe to show to the caller: never put secrets or other tenants' data in it.
 */
export class DevSyncError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DevSyncError';
    this.code = code;
    this.details = details;
  }
}

export function isDevSyncError(err: unknown): err is DevSyncError {
  return err instanceof DevSyncError;
}

/** Unauthorized access to a resource is reported exactly like a missing one (no existence oracle). */
export function notFound(what = 'Resource'): DevSyncError {
  return new DevSyncError('not_found', `${what} not found`);
}
