import { createPublicKey } from 'node:crypto';
import { hashToken, normalizeUserCode, randomToken, signAccessToken, userCode } from '@devsync/auth';
import { DevSyncError, uuidv7 } from '@devsync/core';
import { verify } from '@devsync/crypto';
import { ANONYMOUS, type Queryable } from '@devsync/db-cloud';
import { z } from 'zod';
import { errorBody } from '../http/app.js';
import { dbIdentity, route, type Deps, type RouteDef } from '../http/types.js';
import { audit, limit, requireVerified, securityEvent } from './common.js';

const RawKey = (crv: 'Ed25519' | 'X25519') =>
  z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine((x) => {
    try {
      createPublicKey({ key: { kty: 'OKP', crv, x }, format: 'jwk' });
      return true;
    } catch {
      return false;
    }
  }, 'invalid public key');

/** The device proves it holds the private signing key by signing this string. */
export const deviceTokenProof = (deviceCode: string) => `devsync-device-token:${deviceCode}`;

async function issueTokens(tx: Queryable, deps: Deps, deviceId: string, userId: string, family?: { familyId: string; parentId: string }) {
  const refreshToken = randomToken();
  await tx.query(
    'INSERT INTO device_refresh_tokens (id, device_id, family_id, token_hash, parent_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [uuidv7(), deviceId, family?.familyId ?? uuidv7(), hashToken(refreshToken), family?.parentId ?? null, new Date(Date.now() + deps.config.ttl.refreshTokenMs)],
  );
  const now = Math.floor(Date.now() / 1000);
  const accessToken = signAccessToken(deps.config.jwt.privateKey, deps.config.jwt.kid, {
    iss: deps.config.publicUrl, aud: 'devsync-cloud', sub: userId, did: deviceId, jti: uuidv7(), iat: now, exp: now + deps.config.ttl.accessTokenSec,
  });
  return { accessToken, refreshToken, expiresIn: deps.config.ttl.accessTokenSec, tokenType: 'Bearer' };
}

type DeviceMeta = { name: string; platform: string; signPublicKey: string; kxPublicKey: string };

export function deviceRoutes(deps: Deps): RouteDef[] {
  return [
    route({
      method: 'POST', url: '/v1/device/code', auth: 'public', resource: 'none',
      body: z.strictObject({
        name: z.string().trim().min(1).max(100),
        platform: z.string().trim().min(1).max(50),
        signPublicKey: RawKey('Ed25519'),
        kxPublicKey: RawKey('X25519'),
      }),
      handler: async ({ body, reply, ip }) => {
        await limit(deps, reply, 'deviceCode', ip);
        const deviceCode = randomToken();
        const code = userCode();
        await deps.tdb.run(ANONYMOUS, (tx) =>
          tx.query("INSERT INTO authentication_tokens (id, purpose, token_hash, user_code, expires_at, metadata) VALUES ($1, 'device_code', $2, $3, $4, $5)", [
            uuidv7(), hashToken(deviceCode), code, new Date(Date.now() + deps.config.ttl.deviceCodeSec * 1000), JSON.stringify(body satisfies DeviceMeta),
          ]),
        );
        return {
          deviceCode, userCode: code, verificationUri: `${deps.config.publicUrl}/device`,
          verificationUriComplete: `${deps.config.publicUrl}/device#code=${code}`, expiresIn: deps.config.ttl.deviceCodeSec, interval: deps.config.ttl.devicePollIntervalSec,
        };
      },
    }),

    route({
      method: 'POST', url: '/v1/device/approve', auth: 'session', resource: 'device-flow',
      body: z.strictObject({ userCode: z.string().max(20) }),
      handler: async ({ auth, body, reply, ip }) => {
        requireVerified(auth);
        await limit(deps, reply, 'deviceApprove', auth.userId);
        const code = normalizeUserCode(body.userCode);
        if (!code) throw new DevSyncError('invalid_input', 'Invalid or expired code');
        return deps.tdb.run(dbIdentity(auth), async (tx) => {
          const rows = await tx.query<{ metadata: DeviceMeta }>(
            `UPDATE authentication_tokens SET approved_at = now(), user_id = $2
              WHERE user_code = $1 AND purpose = 'device_code' AND approved_at IS NULL AND consumed_at IS NULL AND expires_at > now()
              RETURNING metadata`,
            [code, auth.userId],
          );
          if (!rows[0]) throw new DevSyncError('invalid_input', 'Invalid or expired code');
          await audit(tx, deps, { auth, action: 'device.approved', targetType: 'device_code', targetId: code, ip, metadata: { name: rows[0].metadata.name } });
          return { device: { name: rows[0].metadata.name, platform: rows[0].metadata.platform } };
        });
      },
    }),

    route({
      method: 'POST', url: '/v1/device/token', auth: 'public', resource: 'none',
      body: z.strictObject({ deviceCode: z.string().min(20).max(200), signature: z.string().max(200) }),
      handler: async ({ body, reply, ip }) => {
        const result = await deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query<{ id: string; user_id: string | null; expires_at: Date; approved_at: Date | null; consumed_at: Date | null; last_polled_at: Date | null; metadata: DeviceMeta }>(
            "SELECT id, user_id, expires_at, approved_at, consumed_at, last_polled_at, metadata FROM authentication_tokens WHERE token_hash = $1 AND purpose = 'device_code' FOR UPDATE",
            [hashToken(body.deviceCode)],
          );
          const t = rows[0];
          if (!t || t.consumed_at) return { error: 'invalid_grant', message: 'Unknown or used device code' } as const;
          if (new Date(t.expires_at).getTime() <= Date.now()) return { error: 'expired_token', message: 'The device code has expired' } as const;
          const tooSoon = t.last_polled_at !== null && Date.now() - new Date(t.last_polled_at).getTime() < deps.config.ttl.devicePollIntervalSec * 1000;
          await tx.query('UPDATE authentication_tokens SET last_polled_at = now() WHERE id = $1', [t.id]);
          if (tooSoon) return { error: 'slow_down', message: 'Polling too fast' } as const;
          const userId = t.user_id;
          if (!t.approved_at || !userId) return { error: 'authorization_pending', message: 'Waiting for approval' } as const;
          if (!verify(t.metadata.signPublicKey, Buffer.from(deviceTokenProof(body.deviceCode)), Buffer.from(body.signature, 'base64url'))) {
            return { error: 'invalid_grant', message: 'Device key proof failed' } as const;
          }
          const deviceId = uuidv7();
          await tx.query('INSERT INTO devices (id, user_id, name, platform, sign_public_key, kx_public_key) VALUES ($1, $2, $3, $4, $5, $6)', [
            deviceId, userId, t.metadata.name, t.metadata.platform, t.metadata.signPublicKey, t.metadata.kxPublicKey,
          ]);
          await tx.query('UPDATE authentication_tokens SET consumed_at = now() WHERE id = $1', [t.id]);
          await audit(tx, deps, { actorUserId: userId, action: 'device.registered', targetType: 'device', targetId: deviceId, ip });
          const user = (await tx.query<{ email_normalized: string; display_name: string }>('SELECT email_normalized, display_name FROM users WHERE id = $1', [userId]))[0];
          return { ok: { ...(await issueTokens(tx, deps, deviceId, userId)), deviceId, user: { id: userId, email: user?.email_normalized, displayName: user?.display_name } } } as const;
        });
        if (!('ok' in result)) return reply.code(400).send(errorBody(result.error, result.message));
        return result.ok;
      },
    }),

    route({
      method: 'POST', url: '/v1/device/refresh', auth: 'public', resource: 'none',
      body: z.strictObject({ refreshToken: z.string().min(20).max(200) }),
      handler: async ({ body, reply }) => {
        const result = await deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query<{ id: string; family_id: string; device_id: string; user_id: string; expires_at: Date; used_at: Date | null; revoked_at: Date | null; device_revoked: Date | null; disabled_at: Date | null }>(
            `SELECT t.id, t.family_id, t.device_id, d.user_id, t.expires_at, t.used_at, t.revoked_at, d.revoked_at AS device_revoked, u.disabled_at
               FROM device_refresh_tokens t JOIN devices d ON d.id = t.device_id JOIN users u ON u.id = d.user_id WHERE t.token_hash = $1`,
            [hashToken(body.refreshToken)],
          );
          const t = rows[0];
          if (!t || t.revoked_at || t.device_revoked || t.disabled_at || new Date(t.expires_at).getTime() <= Date.now()) return null;
          const claimed = t.used_at ? [] : await tx.query('UPDATE device_refresh_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [t.id]);
          if (!claimed[0]) {
            // Reuse of a rotated token: someone else has a copy. Kill every refresh token of this device (§5.1).
            await tx.query('UPDATE device_refresh_tokens SET revoked_at = now() WHERE device_id = $1 AND revoked_at IS NULL', [t.device_id]);
            await securityEvent(tx, t.user_id, 'refresh_token_reuse', 'critical', { device_id: t.device_id, family_id: t.family_id });
            return null;
          }
          await tx.query('UPDATE devices SET last_seen_at = now() WHERE id = $1', [t.device_id]);
          return issueTokens(tx, deps, t.device_id, t.user_id, { familyId: t.family_id, parentId: t.id });
        });
        if (!result) return reply.code(401).send(errorBody('unauthenticated', 'Invalid refresh token'));
        return result;
      },
    }),
  ];
}
