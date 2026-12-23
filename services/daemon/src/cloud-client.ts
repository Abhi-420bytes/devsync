import { DevSyncError, type ErrorCode } from '@devsync/core';

const KNOWN: ReadonlySet<string> = new Set(['invalid_input', 'unauthenticated', 'forbidden', 'not_found', 'conflict', 'rate_limited', 'unavailable', 'internal']);

/** Only HTTPS, except plain HTTP to this machine for development. Tokens never cross a network unencrypted. */
export function validateCloudUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DevSyncError('invalid_input', 'Cloud URL is not a valid URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new DevSyncError('invalid_input', 'Cloud URL must use https:// (plain http is allowed only for localhost)');
  }
  if (u.username || u.password || u.search || u.hash) throw new DevSyncError('invalid_input', 'Cloud URL must not contain credentials, a query or a fragment');
  return u.origin + u.pathname.replace(/\/$/, '');
}

export interface CloudResponseError {
  status: number;
  code: string;
  message: string;
}

/** Low-level call. Network failures become `unavailable`; cloud errors keep their code (OAuth-style codes in `details`). */
export async function cloudFetch<T>(baseUrl: string, method: string, path: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new DevSyncError('unavailable', 'DevSync Cloud is unreachable');
  }
  const text = await res.text();
  const json = text ? (JSON.parse(text) as unknown) : null;
  if (res.ok) return json as T;
  const e = (json as { error?: { code?: string; message?: string } } | null)?.error;
  const code = e?.code ?? 'internal';
  throw new DevSyncError(KNOWN.has(code) ? (code as ErrorCode) : 'invalid_input', e?.message ?? `Cloud error ${res.status}`, { status: res.status, cloudCode: code });
}

/**
 * Authenticated client for one device. Keeps the short-lived access token in memory and rotates the
 * refresh token on use. If the cloud refuses the refresh token, the device has been revoked (or the
 * token reused): `onRevoked` runs and every later call fails.
 */
export class CloudClient {
  private access: { token: string; expiresAt: number } | null = null;
  private refreshing: Promise<void> | null = null;
  private revoked = false;

  constructor(
    readonly baseUrl: string,
    private refreshToken: string,
    private readonly onRotate: (refreshToken: string) => void,
    private readonly onRevoked: () => void,
  ) {}

  private async refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const r = await cloudFetch<{ accessToken: string; refreshToken: string; expiresIn: number }>(this.baseUrl, 'POST', '/v1/device/refresh', { refreshToken: this.refreshToken });
        this.refreshToken = r.refreshToken;
        this.onRotate(r.refreshToken);
        this.access = { token: r.accessToken, expiresAt: Date.now() + (r.expiresIn - 30) * 1000 };
      } catch (err) {
        if (err instanceof DevSyncError && err.code === 'unauthenticated') {
          this.revoked = true;
          this.access = null;
          this.onRevoked();
        }
        throw err;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Seed with the access token returned at login so the first call doesn't need a refresh. */
  setAccessToken(token: string, expiresIn: number): void {
    this.access = { token, expiresAt: Date.now() + (expiresIn - 30) * 1000 };
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (this.revoked) throw new DevSyncError('unauthenticated', 'This device was signed out of DevSync Cloud');
    if (!this.access || this.access.expiresAt <= Date.now()) await this.refresh();
    try {
      return await cloudFetch<T>(this.baseUrl, method, path, body, this.access?.token);
    } catch (err) {
      if (!(err instanceof DevSyncError) || err.code !== 'unauthenticated') throw err;
      // The access token was rejected (e.g. device just revoked): one refresh decides whether we are still signed in.
      await this.refresh();
      return cloudFetch<T>(this.baseUrl, method, path, body, this.access?.token);
    }
  }
}
