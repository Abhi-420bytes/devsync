'use client';

/**
 * Talking to the server that served this page.
 * - Local target (the daemon on 127.0.0.1): `POST /api/<method>` with a JSON body; the session is an HttpOnly cookie.
 * - Cloud target: the cloud's REST API under `/v1/...`, with the browser session cookie.
 * Both answer errors as `{ error: { code, message } }`.
 */

export type Target = 'local' | 'cloud';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

let targetPromise: Promise<Target> | null = null;

/** Which server this is, from `/config.json` (each server answers it for itself). */
export function target(): Promise<Target> {
  targetPromise ??= fetch('/config.json', { cache: 'no-store', credentials: 'same-origin' })
    .then((r): Promise<{ target?: string }> | { target?: string } => (r.ok ? (r.json() as Promise<{ target?: string }>) : {}))
    .then((c): Target => (c.target === 'cloud' ? 'cloud' : 'local'))
    .catch((): Target => 'local');
  return targetPromise;
}

async function toError(res: Response): Promise<ApiError> {
  let code = 'internal';
  let message = res.status === 404 ? 'Not found' : `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body.error?.code) code = body.error.code;
    if (body.error?.message) message = body.error.message;
  } catch {
    // not JSON
  }
  if (res.status === 401) code = 'unauthenticated';
  if (res.status === 404) code = 'not_found';
  return new ApiError(res.status, code, message);
}

/** Call a daemon method (local target). */
export async function local<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`/api/${method}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) throw await toError(res);
  return (await res.json()) as T;
}

/** Call the cloud API (cloud target). */
export async function cloud<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (!res.ok) throw await toError(res);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isUnauthenticated = (e: unknown): boolean => e instanceof ApiError && e.code === 'unauthenticated';
export const isNotFound = (e: unknown): boolean => e instanceof ApiError && (e.code === 'not_found' || e.status === 404 || e.code === 'forbidden');
