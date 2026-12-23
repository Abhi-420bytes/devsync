import { hashToken, normalizeEmail, passwordProblem, randomToken } from '@devsync/auth';
import { DevSyncError, uuidv7 } from '@devsync/core';
import { ANONYMOUS, type Queryable } from '@devsync/db-cloud';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { sessionCookieName } from '../http/authenticate.js';
import { route, type Deps, type RouteDef } from '../http/types.js';
import { audit, ipHash, isUniqueViolation, iso, limit, securityEvent } from './common.js';

const Email = z.email().max(320);
const Token = z.string().min(20).max(200);

async function issueEmailToken(tx: Queryable, userId: string, purpose: 'email_verify' | 'password_reset', ttlMs: number): Promise<string> {
  await tx.query("UPDATE authentication_tokens SET consumed_at = now() WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL", [userId, purpose]);
  const token = randomToken();
  await tx.query('INSERT INTO authentication_tokens (id, user_id, purpose, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5)', [
    uuidv7(), userId, purpose, hashToken(token), new Date(Date.now() + ttlMs),
  ]);
  return token;
}

async function consumeEmailToken(tx: Queryable, token: string, purpose: 'email_verify' | 'password_reset'): Promise<string> {
  const rows = await tx.query<{ user_id: string }>(
    `UPDATE authentication_tokens SET consumed_at = now()
      WHERE token_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now() RETURNING user_id`,
    [hashToken(token), purpose],
  );
  if (!rows[0]) throw new DevSyncError('invalid_input', 'This link is invalid or has expired');
  return rows[0].user_id;
}

export async function createSession(tx: Queryable, deps: Deps, userId: string, ip: string, userAgent: string): Promise<string> {
  const token = randomToken();
  await tx.query(
    `INSERT INTO user_sessions (id, user_id, token_hash, idle_expires_at, absolute_expires_at, ip_hash, user_agent) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [uuidv7(), userId, hashToken(token), new Date(Date.now() + deps.config.ttl.sessionIdleMs), new Date(Date.now() + deps.config.ttl.sessionAbsoluteMs), ipHash(deps, ip), userAgent],
  );
  return token;
}

export function setSessionCookie(deps: Deps, reply: FastifyReply, token: string): void {
  reply.setCookie(sessionCookieName(deps), token, {
    httpOnly: true, secure: deps.config.secureCookies, sameSite: 'lax', path: '/', maxAge: Math.floor(deps.config.ttl.sessionAbsoluteMs / 1000),
  });
}

/** Revoke every browser session and device refresh token of a user (password reset, account compromise). */
export async function revokeAllCredentials(tx: Queryable, userId: string): Promise<void> {
  await tx.query('UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
  await tx.query(
    'UPDATE device_refresh_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND device_id IN (SELECT id FROM devices WHERE user_id = $1)',
    [userId],
  );
}

export function authRoutes(deps: Deps): RouteDef[] {
  const link = (path: string, token: string) => `${deps.config.publicUrl}${path}#t=${token}`;

  return [
    route({
      method: 'POST', url: '/v1/auth/register', auth: 'public', resource: 'none', status: 202,
      body: z.strictObject({ email: Email, password: z.string().max(1000), displayName: z.string().trim().min(1).max(100) }),
      handler: async ({ body, reply, ip }) => {
        await limit(deps, reply, 'register', ip);
        const problem = passwordProblem(body.password);
        if (problem) throw new DevSyncError('invalid_input', problem);
        const email = normalizeEmail(body.email);
        const passwordHash = await deps.hasher.hash(body.password); // always, so timing doesn't reveal existing accounts
        // The response is identical whether or not the email is registered (no account enumeration).
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const existing = await tx.query<{ id: string }>('SELECT id FROM users WHERE email_normalized = $1', [email]);
          if (existing[0]) {
            await deps.mailer.send({ to: email, subject: 'DevSync sign-up attempt', text: 'Someone tried to create a DevSync account with this email. You already have one. If this was you, sign in or reset your password.' });
            return;
          }
          const userId = uuidv7();
          try {
            await tx.query('INSERT INTO users (id, email_normalized, email_display, password_hash, display_name) VALUES ($1, $2, $3, $4, $5)', [userId, email, body.email.trim(), passwordHash, body.displayName]);
          } catch (err) {
            if (isUniqueViolation(err)) return;
            throw err;
          }
          const token = await issueEmailToken(tx, userId, 'email_verify', deps.config.ttl.emailVerifyMs);
          await audit(tx, deps, { actorUserId: userId, action: 'user.registered', targetType: 'user', targetId: userId, ip });
          await deps.mailer.send({ to: email, subject: 'Verify your DevSync email', text: `Open this link to verify your email:\n${link('/verify-email', token)}\n\nIt expires in 24 hours.` });
        });
        return { status: 'check_email' };
      },
    }),

    route({
      method: 'POST', url: '/v1/auth/verify-email', auth: 'public', resource: 'none',
      body: z.strictObject({ token: Token }),
      handler: async ({ body }) => {
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const userId = await consumeEmailToken(tx, body.token, 'email_verify');
          await tx.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1', [userId]);
        });
        return { status: 'verified' };
      },
    }),

    route({
      method: 'POST', url: '/v1/auth/resend-verification', auth: 'public', resource: 'none', status: 202,
      body: z.strictObject({ email: Email }),
      handler: async ({ body, reply, ip }) => {
        const email = normalizeEmail(body.email);
        await limit(deps, reply, 'reset', ip);
        await limit(deps, reply, 'reset', `email:${email}`);
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query<{ id: string }>('SELECT id FROM users WHERE email_normalized = $1 AND email_verified_at IS NULL AND disabled_at IS NULL', [email]);
          if (!rows[0]) return;
          const token = await issueEmailToken(tx, rows[0].id, 'email_verify', deps.config.ttl.emailVerifyMs);
          await deps.mailer.send({ to: email, subject: 'Verify your DevSync email', text: `Open this link to verify your email:\n${link('/verify-email', token)}` });
        });
        return { status: 'check_email' };
      },
    }),

    route({
      method: 'POST', url: '/v1/auth/login', auth: 'public', resource: 'none',
      body: z.strictObject({ email: Email, password: z.string().max(1000) }),
      handler: async ({ body, reply, ip, userAgent }) => {
        const email = normalizeEmail(body.email);
        await limit(deps, reply, 'login', ip);
        await limit(deps, reply, 'loginAccount', email);
        const user = await deps.tdb.run(ANONYMOUS, async (tx) =>
          (await tx.query<{ id: string; password_hash: string | null; display_name: string; email_verified_at: Date | null; disabled_at: Date | null }>(
            'SELECT id, password_hash, display_name, email_verified_at, disabled_at FROM users WHERE email_normalized = $1', [email],
          ))[0],
        );
        // An account made through GitHub or Google has no password until one is set (same timing either way).
        const ok = user?.password_hash ? await deps.hasher.verify(user.password_hash, body.password) : (await deps.hasher.verifyDummy(body.password), false);
        if (!user || !ok || user.disabled_at) {
          if (user) await deps.tdb.run(ANONYMOUS, (tx) => securityEvent(tx, user.id, 'login_failed', 'warning', { ip_hash: ipHash(deps, ip) }));
          throw new DevSyncError('unauthenticated', 'Invalid email or password');
        }
        // Only reached with the correct password, so this reveals nothing to someone who doesn't own the account.
        if (!user.email_verified_at) throw new DevSyncError('forbidden', 'Verify your email address before signing in');
        const token = await deps.tdb.run({ userId: user.id, verifiedEmail: email }, async (tx) => {
          const t = await createSession(tx, deps, user.id, ip, userAgent);
          await audit(tx, deps, { actorUserId: user.id, action: 'session.created', targetType: 'user', targetId: user.id, ip });
          return t;
        });
        setSessionCookie(deps, reply, token);
        return { user: { id: user.id, email, displayName: user.display_name } };
      },
    }),

    route({
      method: 'POST', url: '/v1/auth/logout', auth: 'session', resource: 'none',
      handler: async ({ auth, reply }) => {
        await deps.tdb.run(ANONYMOUS, (tx) => tx.query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [auth.sessionId]));
        reply.clearCookie(sessionCookieName(deps), { path: '/' });
        return undefined;
      },
    }),

    route({
      method: 'POST', url: '/v1/auth/password-reset/request', auth: 'public', resource: 'none', status: 202,
      body: z.strictObject({ email: Email }),
      handler: async ({ body, reply, ip }) => {
        const email = normalizeEmail(body.email);
        await limit(deps, reply, 'reset', ip);
        await limit(deps, reply, 'reset', `email:${email}`);
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query<{ id: string }>('SELECT id FROM users WHERE email_normalized = $1 AND disabled_at IS NULL', [email]);
          if (!rows[0]) return;
          const token = await issueEmailToken(tx, rows[0].id, 'password_reset', deps.config.ttl.passwordResetMs);
          await deps.mailer.send({ to: email, subject: 'Reset your DevSync password', text: `Open this link to choose a new password:\n${link('/reset-password', token)}\n\nIt expires in 30 minutes. If you didn't ask for this, ignore this email.` });
        });
        return { status: 'check_email' };
      },
    }),

    route({
      method: 'POST', url: '/v1/auth/password-reset/confirm', auth: 'public', resource: 'none',
      body: z.strictObject({ token: Token, newPassword: z.string().max(1000) }),
      handler: async ({ body, ip }) => {
        const problem = passwordProblem(body.newPassword);
        if (problem) throw new DevSyncError('invalid_input', problem);
        const passwordHash = await deps.hasher.hash(body.newPassword);
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const userId = await consumeEmailToken(tx, body.token, 'password_reset');
          // Following the link proves the user controls the address.
          await tx.query('UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1', [userId, passwordHash]);
          await revokeAllCredentials(tx, userId);
          await securityEvent(tx, userId, 'password_reset', 'info');
          await audit(tx, deps, { actorUserId: userId, action: 'user.password_reset', targetType: 'user', targetId: userId, ip });
        });
        return { status: 'password_changed' };
      },
    }),

    route({
      method: 'GET', url: '/v1/me', auth: 'user', resource: 'none',
      handler: async ({ auth }) => ({ id: auth.userId, email: auth.email, displayName: auth.displayName, emailVerified: auth.emailVerified, via: auth.via, deviceId: auth.deviceId ?? null }),
    }),

    route({
      method: 'GET', url: '/v1/me/sessions', auth: 'user', resource: 'none',
      handler: async ({ auth }) => {
        const rows = await deps.tdb.run(ANONYMOUS, (tx) =>
          tx.query<{ id: string; created_at: Date; last_seen_at: Date; user_agent: string | null }>(
            'SELECT id, created_at, last_seen_at, user_agent FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL AND idle_expires_at > now() AND absolute_expires_at > now() ORDER BY created_at DESC',
            [auth.userId],
          ),
        );
        return rows.map((r) => ({ id: r.id, createdAt: iso(r.created_at), lastSeenAt: iso(r.last_seen_at), userAgent: r.user_agent, current: r.id === auth.sessionId }));
      },
    }),

    route({
      method: 'DELETE', url: '/v1/me/sessions/:sessionId', auth: 'user', resource: 'self',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id', [params.get('sessionId'), auth.userId]);
          if (!rows[0]) throw new DevSyncError('not_found', 'Not found');
          await audit(tx, deps, { auth, action: 'session.revoked', targetType: 'session', targetId: params.get('sessionId') ?? '', ip });
        });
        return undefined;
      },
    }),

    route({
      method: 'GET', url: '/v1/me/devices', auth: 'user', resource: 'none',
      handler: async ({ auth }) => {
        const rows = await deps.tdb.run(ANONYMOUS, (tx) =>
          tx.query<{ id: string; name: string; platform: string; created_at: Date; last_seen_at: Date | null; revoked_at: Date | null }>(
            'SELECT id, name, platform, created_at, last_seen_at, revoked_at FROM devices WHERE user_id = $1 ORDER BY created_at DESC', [auth.userId],
          ),
        );
        return rows.map((r) => ({ id: r.id, name: r.name, platform: r.platform, createdAt: iso(r.created_at), lastSeenAt: iso(r.last_seen_at), revokedAt: iso(r.revoked_at), current: r.id === auth.deviceId }));
      },
    }),

    route({
      method: 'POST', url: '/v1/me/devices/:deviceId/revoke', auth: 'user', resource: 'self',
      body: z.strictObject({ reason: z.string().max(200).optional() }),
      handler: async ({ auth, params, body, ip }) => {
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query<{ id: string }>(
            'UPDATE devices SET revoked_at = now(), revoked_reason = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id',
            [params.get('deviceId'), auth.userId, body.reason ?? 'revoked by user'],
          );
          if (!rows[0]) throw new DevSyncError('not_found', 'Not found');
          await tx.query('UPDATE device_refresh_tokens SET revoked_at = now() WHERE device_id = $1 AND revoked_at IS NULL', [rows[0].id]);
          await securityEvent(tx, auth.userId, 'device_revoked', 'info', { device_id: rows[0].id });
          await audit(tx, deps, { auth, action: 'device.revoked', targetType: 'device', targetId: rows[0].id, ip });
        });
        return undefined;
      },
    }),
  ];
}
