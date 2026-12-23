import { createHash } from 'node:crypto';
import { hashToken, normalizeEmail, randomToken } from '@devsync/auth';
import { DevSyncError, uuidv7 } from '@devsync/core';
import { ANONYMOUS, type Queryable } from '@devsync/db-cloud';
import type { FastifyReply } from 'fastify';
import type { OAuthProviderConfig, OAuthProviderName } from '../config.js';
import { route, type Deps, type RouteDef } from '../http/types.js';
import { createSession, setSessionCookie } from './auth.js';
import { audit, iso, limit, securityEvent } from './common.js';

/**
 * Sign-in with GitHub and Google (Phase 10): OAuth 2.0 authorization code with PKCE (S256).
 *
 * - The flow is bound to the browser that started it: a random value in a short-lived cookie whose hash is stored
 *   with the state. A callback from another browser (login CSRF) or a replayed state is refused.
 * - An existing account is linked only when the provider says the email is verified. If that account's own email was
 *   never verified, whoever proves the email now claims it: its password is cleared (someone may have registered
 *   it with an address they don't own).
 * - Every failure sends the browser to the sign-in page with one generic code; details go to the log only.
 */

export const PROVIDERS: Record<OAuthProviderName, { label: string; authorizeUrl: string; tokenUrl: string; apiUrl: string; scope: string }> = {
  github: {
    label: 'GitHub',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    apiUrl: 'https://api.github.com',
    scope: 'read:user user:email',
  },
  google: {
    label: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    apiUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email profile',
  },
};

const BROWSER_COOKIE = 'devsync_oauth';
const STATE_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

export interface ProviderIdentity {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

type Failure = 'oauth_failed' | 'oauth_unverified_email' | 'oauth_disabled';

class OAuthFailure extends Error {
  constructor(readonly code: Failure, detail: string) {
    super(detail);
  }
}

/** Where to go after signing in: a path on this site only. */
export function safeNext(next: string | undefined): string {
  if (!next || next.length > 500 || !next.startsWith('/') || next.startsWith('//') || /[\\\s]/.test(next)) return '/account/';
  return next;
}

const b64url = (b: Buffer) => b.toString('base64url');
const challengeOf = (verifier: string) => b64url(createHash('sha256').update(verifier).digest());

function settings(deps: Deps, name: string): { name: OAuthProviderName; cfg: OAuthProviderConfig; urls: (typeof PROVIDERS)[OAuthProviderName] } {
  if (name !== 'github' && name !== 'google') throw new DevSyncError('not_found', 'Not found');
  const cfg = deps.config.oauth?.[name];
  if (!cfg) throw new DevSyncError('not_found', 'Not found');
  const d = PROVIDERS[name];
  return { name, cfg, urls: { ...d, authorizeUrl: cfg.authorizeUrl ?? d.authorizeUrl, tokenUrl: cfg.tokenUrl ?? d.tokenUrl, apiUrl: cfg.apiUrl ?? d.apiUrl } };
}

async function getJson<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new OAuthFailure('oauth_failed', `${new URL(url).host} answered ${res.status}`);
  return (await res.json()) as T;
}

async function exchangeCode(p: ReturnType<typeof settings>, redirectUri: string, code: string, verifier: string): Promise<string> {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: p.cfg.clientId, client_secret: p.cfg.clientSecret, code_verifier: verifier });
  const r = await getJson<{ access_token?: unknown; error?: unknown }>(p.urls.tokenUrl, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body,
  });
  if (typeof r.access_token !== 'string' || !r.access_token) throw new OAuthFailure('oauth_failed', `token endpoint refused: ${String(r.error ?? 'no access_token')}`);
  return r.access_token;
}

async function identityOf(p: ReturnType<typeof settings>, accessToken: string): Promise<ProviderIdentity> {
  const headers = { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'user-agent': 'DevSync-Cloud' };
  if (p.name === 'github') {
    const u = await getJson<{ id?: unknown; login?: unknown; name?: unknown }>(`${p.urls.apiUrl}/user`, { headers });
    const emails = await getJson<Array<{ email?: unknown; primary?: unknown; verified?: unknown }>>(`${p.urls.apiUrl}/user/emails`, { headers });
    if (typeof u.id !== 'number' && typeof u.id !== 'string') throw new OAuthFailure('oauth_failed', 'GitHub user without id');
    const primary = Array.isArray(emails) ? emails.find((e) => e.primary === true && typeof e.email === 'string') : undefined;
    return {
      subject: String(u.id),
      email: typeof primary?.email === 'string' ? primary.email : null,
      emailVerified: primary?.verified === true,
      name: typeof u.name === 'string' && u.name.trim() ? u.name : typeof u.login === 'string' ? u.login : null,
    };
  }
  const u = await getJson<{ sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown }>(p.urls.apiUrl, { headers });
  if (typeof u.sub !== 'string' || !u.sub) throw new OAuthFailure('oauth_failed', 'Google user without sub');
  return {
    subject: u.sub,
    email: typeof u.email === 'string' ? u.email : null,
    emailVerified: u.email_verified === true || u.email_verified === 'true',
    name: typeof u.name === 'string' && u.name.trim() ? u.name : null,
  };
}

type UserRow = { id: string; email_normalized: string; email_verified_at: Date | null; disabled_at: Date | null; password_hash: string | null; display_name: string };

/** Find or create the account for a provider identity. Runs in one transaction. */
async function accountFor(tx: Queryable, deps: Deps, provider: OAuthProviderName, who: ProviderIdentity, ip: string): Promise<{ userId: string; email: string }> {
  const cols = 'u.id, u.email_normalized, u.email_verified_at, u.disabled_at, u.password_hash, u.display_name';
  const linked = (await tx.query<UserRow>(`SELECT ${cols} FROM oauth_accounts a JOIN users u ON u.id = a.user_id WHERE a.provider = $1 AND a.provider_user_id = $2`, [provider, who.subject]))[0];
  if (linked) {
    if (linked.disabled_at) throw new OAuthFailure('oauth_disabled', 'account disabled');
    return { userId: linked.id, email: linked.email_normalized };
  }
  if (!who.email || !who.emailVerified) throw new OAuthFailure('oauth_unverified_email', `${provider} gave no verified email`);
  const email = normalizeEmail(who.email);
  const existing = (await tx.query<UserRow>(`SELECT ${cols} FROM users u WHERE u.email_normalized = $1 FOR UPDATE`, [email]))[0];
  let userId: string;
  if (existing) {
    if (existing.disabled_at) throw new OAuthFailure('oauth_disabled', 'account disabled');
    userId = existing.id;
    if (!existing.email_verified_at) {
      // Never verified: nobody has shown they own this address until now. The password someone set goes.
      await tx.query('UPDATE users SET email_verified_at = now(), password_hash = NULL, updated_at = now() WHERE id = $1', [userId]);
      await securityEvent(tx, userId, 'unverified_account_claimed', 'warning', { provider });
    }
    await deps.mailer.send({
      to: email, subject: `${PROVIDERS[provider].label} sign-in added to your DevSync account`,
      text: `Your DevSync account can now be signed in with ${PROVIDERS[provider].label}. If this wasn't you, sign in, remove it under Account, and change your password.`,
    });
  } else {
    userId = uuidv7();
    const display = (who.name ?? email.split('@')[0] ?? 'DevSync user').trim().slice(0, 100) || 'DevSync user';
    await tx.query(
      'INSERT INTO users (id, email_normalized, email_display, email_verified_at, password_hash, display_name) VALUES ($1, $2, $3, now(), NULL, $4)',
      [userId, email, who.email.trim(), display],
    );
    await audit(tx, deps, { actorUserId: userId, action: 'user.registered', targetType: 'user', targetId: userId, ip, metadata: { via: provider } });
  }
  await tx.query('INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, email) VALUES ($1, $2, $3, $4, $5)', [uuidv7(), userId, provider, who.subject, email]);
  await audit(tx, deps, { actorUserId: userId, action: 'oauth.linked', targetType: 'user', targetId: userId, ip, metadata: { provider } });
  return { userId, email };
}

function fail(deps: Deps, reply: FastifyReply, code: Failure, err: unknown): FastifyReply {
  deps.log.warn({ err: err instanceof Error ? err.message : String(err), code }, 'oauth sign-in failed');
  reply.clearCookie(BROWSER_COOKIE, { path: '/v1/auth/oauth/' });
  return reply.redirect(`/login/?error=${code}`, 302);
}

export function oauthRoutes(deps: Deps): RouteDef[] {
  const redirectUri = (provider: string) => `${deps.config.publicUrl}/v1/auth/oauth/${provider}/callback`;
  return [
    route({
      method: 'GET', url: '/v1/auth/providers', auth: 'public', resource: 'none',
      handler: async () => (Object.keys(PROVIDERS) as OAuthProviderName[]).filter((p) => deps.config.oauth?.[p]).map((p) => ({ id: p, label: PROVIDERS[p].label })),
    }),

    route({
      method: 'GET', url: '/v1/auth/oauth/:provider/start', auth: 'public', resource: 'none',
      handler: async ({ params, query, reply, ip }) => {
        const p = settings(deps, params.get('provider'));
        await limit(deps, reply, 'oauth', ip);
        const state = randomToken();
        const browser = randomToken();
        const verifier = b64url(Buffer.from(randomToken() + randomToken()));
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          await tx.query('INSERT INTO oauth_states (state_hash, provider, browser_hash, verifier, next_path, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', [
            hashToken(state), p.name, hashToken(browser), verifier, safeNext(query['next']), new Date(Date.now() + STATE_TTL_MS),
          ]);
        });
        // Lax: the provider sends the browser back with a top-level GET from its own site.
        reply.setCookie(BROWSER_COOKIE, browser, { httpOnly: true, secure: deps.config.secureCookies, sameSite: 'lax', path: '/v1/auth/oauth/', maxAge: STATE_TTL_MS / 1000 });
        const url = new URL(p.urls.authorizeUrl);
        url.search = new URLSearchParams({
          response_type: 'code', client_id: p.cfg.clientId, redirect_uri: redirectUri(p.name), scope: p.urls.scope,
          state, code_challenge: challengeOf(verifier), code_challenge_method: 'S256',
          ...(p.name === 'google' ? { prompt: 'select_account' } : { allow_signup: 'true' }),
        }).toString();
        return reply.redirect(url.toString(), 302);
      },
    }),

    route({
      method: 'GET', url: '/v1/auth/oauth/:provider/callback', auth: 'public', resource: 'none',
      handler: async ({ params, query, cookies, reply, ip, userAgent }) => {
        const p = settings(deps, params.get('provider'));
        try {
          const state = query['state'] ?? '';
          const code = query['code'] ?? '';
          const browser = cookies[BROWSER_COOKIE] ?? '';
          if (query['error'] || !state || !code || !browser) throw new OAuthFailure('oauth_failed', `callback without code/state/cookie (${query['error'] ?? ''})`);
          // Single use: claimed here whatever happens next.
          const row = await deps.tdb.run(ANONYMOUS, async (tx) =>
            (await tx.query<{ provider: string; browser_hash: string; verifier: string; next_path: string }>(
              `UPDATE oauth_states SET used_at = now() WHERE state_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING provider, browser_hash, verifier, next_path`,
              [hashToken(state)],
            ))[0],
          );
          if (!row || row.provider !== p.name || row.browser_hash !== hashToken(browser)) throw new OAuthFailure('oauth_failed', 'unknown, used, expired or foreign state');
          const accessToken = await exchangeCode(p, redirectUri(p.name), code, row.verifier);
          const who = await identityOf(p, accessToken);
          const { userId, email } = await deps.tdb.run(ANONYMOUS, (tx) => accountFor(tx, deps, p.name, who, ip));
          const token = await deps.tdb.run({ userId, verifiedEmail: email }, async (tx) => {
            const t = await createSession(tx, deps, userId, ip, userAgent);
            await audit(tx, deps, { actorUserId: userId, action: 'session.created', targetType: 'user', targetId: userId, ip, metadata: { via: p.name } });
            return t;
          });
          setSessionCookie(deps, reply, token);
          reply.clearCookie(BROWSER_COOKIE, { path: '/v1/auth/oauth/' });
          return reply.redirect(row.next_path, 302);
        } catch (err) {
          return fail(deps, reply, err instanceof OAuthFailure ? err.code : 'oauth_failed', err);
        }
      },
    }),

    route({
      method: 'GET', url: '/v1/me/oauth', auth: 'user', resource: 'none',
      handler: async ({ auth }) =>
        deps.tdb.run(ANONYMOUS, async (tx) => {
          const rows = await tx.query<{ provider: OAuthProviderName; email: string | null; created_at: Date }>('SELECT provider, email, created_at FROM oauth_accounts WHERE user_id = $1 ORDER BY provider', [auth.userId]);
          const pw = (await tx.query<{ has: boolean }>('SELECT password_hash IS NOT NULL AS has FROM users WHERE id = $1', [auth.userId]))[0]?.has === true;
          return { hasPassword: pw, accounts: rows.map((r) => ({ provider: r.provider, label: PROVIDERS[r.provider]?.label ?? r.provider, email: r.email, linkedAt: iso(r.created_at) })) };
        }),
    }),

    route({
      method: 'DELETE', url: '/v1/me/oauth/:provider', auth: 'session', resource: 'none',
      handler: async ({ auth, params, ip }) => {
        await deps.tdb.run(ANONYMOUS, async (tx) => {
          const provider = params.get('provider');
          const others = await tx.query<{ provider: string }>('SELECT provider FROM oauth_accounts WHERE user_id = $1 FOR UPDATE', [auth.userId]);
          if (!others.some((o) => o.provider === provider)) throw new DevSyncError('not_found', 'Not found');
          const pw = (await tx.query<{ has: boolean }>('SELECT password_hash IS NOT NULL AS has FROM users WHERE id = $1', [auth.userId]))[0]?.has === true;
          // Never remove the last way in.
          if (!pw && others.length === 1) throw new DevSyncError('conflict', 'Set a password first (Forgot password), or this account would have no way to sign in');
          await tx.query('DELETE FROM oauth_accounts WHERE user_id = $1 AND provider = $2', [auth.userId, provider]);
          await audit(tx, deps, { auth, action: 'oauth.unlinked', targetType: 'user', targetId: auth.userId, ip, metadata: { provider } });
        });
        return undefined;
      },
    }),
  ];
}
