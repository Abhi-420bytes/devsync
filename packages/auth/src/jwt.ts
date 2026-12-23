import { DevSyncError } from '@devsync/core';
import { sign, verify } from '@devsync/crypto';

/** Device access token claims (ARCHITECTURE §5.1). */
export interface AccessClaims {
  iss: string;
  aud: string;
  sub: string;
  did: string;
  jti: string;
  iat: number;
  exp: number;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export function signAccessToken(privateKey: Buffer, kid: string, claims: AccessClaims): string {
  const signingInput = `${b64({ alg: 'EdDSA', typ: 'JWT', kid })}.${b64(claims)}`;
  return `${signingInput}.${sign(privateKey, Buffer.from(signingInput)).toString('base64url')}`;
}

/**
 * Verify a compact JWS. Only `EdDSA` with the expected key id is accepted (no `alg` confusion, no `none`).
 * Throws `unauthenticated` with a generic message on any problem.
 */
export function verifyAccessToken(
  publicKey: string,
  kid: string,
  token: string,
  expected: { iss: string; aud: string; now?: number; skewSec?: number },
): AccessClaims {
  const fail = () => new DevSyncError('unauthenticated', 'Invalid or expired access token');
  const parts = token.split('.');
  if (parts.length !== 3) throw fail();
  const [h, p, s] = parts as [string, string, string];
  let header: unknown;
  let claims: Partial<AccessClaims>;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Partial<AccessClaims>;
  } catch {
    throw fail();
  }
  const hd = header as { alg?: unknown; typ?: unknown; kid?: unknown };
  if (hd.alg !== 'EdDSA' || hd.typ !== 'JWT' || hd.kid !== kid) throw fail();
  if (!verify(publicKey, Buffer.from(`${h}.${p}`), Buffer.from(s, 'base64url'))) throw fail();
  const now = expected.now ?? Math.floor(Date.now() / 1000);
  const skew = expected.skewSec ?? 30;
  if (claims.iss !== expected.iss || claims.aud !== expected.aud) throw fail();
  if (typeof claims.exp !== 'number' || claims.exp <= now - skew) throw fail();
  if (typeof claims.iat !== 'number' || claims.iat > now + skew) throw fail();
  if (typeof claims.sub !== 'string' || typeof claims.did !== 'string' || typeof claims.jti !== 'string') throw fail();
  return claims as AccessClaims;
}
