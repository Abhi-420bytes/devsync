import { hashToken, verifyAccessToken } from '@devsync/auth';
import { DevSyncError } from '@devsync/core';
import { ANONYMOUS } from '@devsync/db-cloud';
import type { FastifyRequest } from 'fastify';
import type { AuthContext, Deps } from './types.js';

export function sessionCookieName(deps: Deps): string {
  return deps.config.secureCookies ? '__Host-devsync_session' : 'devsync_session';
}

const unauthenticated = () => new DevSyncError('unauthenticated', 'Authentication required');

type UserRow = { id: string; email_normalized: string; email_verified_at: Date | null; display_name: string; disabled_at: Date | null };

/**
 * Resolve the caller from a device access token (Authorization: Bearer) or a browser session cookie.
 * Device revocation, session revocation and disabled accounts take effect on the very next request (§5.1, Test 17).
 */
export async function authenticate(deps: Deps, req: FastifyRequest): Promise<AuthContext | null> {
  const header = req.headers.authorization;
  if (header !== undefined) {
    const m = /^Bearer ([A-Za-z0-9_\-.]+)$/.exec(header);
    if (!m?.[1]) throw unauthenticated();
    const claims = verifyAccessToken(deps.config.jwt.publicKey, deps.config.jwt.kid, m[1], { iss: deps.config.publicUrl, aud: 'devsync-cloud' });
    const row = await deps.tdb.run(ANONYMOUS, async (tx) => {
      const rows = await tx.query<UserRow & { device_revoked: Date | null }>(
        `SELECT u.id, u.email_normalized, u.email_verified_at, u.display_name, u.disabled_at, d.revoked_at AS device_revoked
           FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = $1 AND u.id = $2`,
        [claims.did, claims.sub],
      );
      return rows[0];
    });
    if (!row || row.device_revoked || row.disabled_at) throw unauthenticated();
    return { userId: row.id, email: row.email_normalized, emailVerified: row.email_verified_at !== null, displayName: row.display_name, via: 'device', deviceId: claims.did };
  }

  const token = req.cookies[sessionCookieName(deps)];
  if (!token) return null;
  const tokenHash = hashToken(token);
  return deps.tdb.run(ANONYMOUS, async (tx) => {
    const rows = await tx.query<UserRow & { session_id: string; last_seen_at: Date; absolute_expires_at: Date }>(
      `SELECT s.id AS session_id, s.last_seen_at, s.absolute_expires_at, u.id, u.email_normalized, u.email_verified_at, u.display_name, u.disabled_at
         FROM user_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.idle_expires_at > now() AND s.absolute_expires_at > now()`,
      [tokenHash],
    );
    const r = rows[0];
    if (!r || r.disabled_at) return null;
    // Slide the idle window at most once a minute.
    if (Date.now() - new Date(r.last_seen_at).getTime() > 60_000) {
      await tx.query(
        `UPDATE user_sessions SET last_seen_at = now(),
           idle_expires_at = LEAST(now() + ($2 || ' milliseconds')::interval, absolute_expires_at) WHERE id = $1`,
        [r.session_id, String(deps.config.ttl.sessionIdleMs)],
      );
    }
    return { userId: r.id, email: r.email_normalized, emailVerified: r.email_verified_at !== null, displayName: r.display_name, via: 'session', sessionId: r.session_id };
  });
}
