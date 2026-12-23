import { describe, expect, it } from 'vitest';
import { PasswordHasher, RateLimiter, hashToken, normalizeUserCode, passwordProblem, randomToken, signAccessToken, userCode, verifyAccessToken, type AccessClaims } from '@devsync/auth';
import { generateSigningKeyPair } from '@devsync/crypto';

const FAST = { memoryCost: 1024, timeCost: 1, parallelism: 1 };

describe('passwords', () => {
  it('hashes with Argon2id and verifies', async () => {
    const h = new PasswordHasher(FAST);
    const hash = await h.hash('correct horse battery staple');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await h.verify(hash, 'correct horse battery staple')).toBe(true);
    expect(await h.verify(hash, 'wrong')).toBe(false);
    expect(await h.verify('garbage', 'x')).toBe(false);
    expect(await h.verifyDummy('x')).toBe(false);
  });
  it('the default parameters are the OWASP baseline', async () => {
    expect((await new PasswordHasher().hash('correct horse battery staple')).startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
  });
  it('enforces length', () => {
    expect(passwordProblem('short')).toMatch(/at least 12/);
    expect(passwordProblem('x'.repeat(257))).toMatch(/at most/);
    expect(passwordProblem('twelve chars')).toBeNull();
  });
});

describe('tokens', () => {
  it('random tokens are 256-bit and stored as hashes', () => {
    const t = randomToken();
    expect(Buffer.from(t, 'base64url')).toHaveLength(32);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(randomToken()).not.toBe(t);
  });
  it('user codes normalize', () => {
    const c = userCode();
    expect(c).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
    expect(normalizeUserCode(c.toLowerCase().replace('-', ' '))).toBe(c);
    expect(normalizeUserCode('AEIO-UUUU')).toBeNull();
    expect(normalizeUserCode('BCD')).toBeNull();
  });
});

describe('access tokens', () => {
  const key = generateSigningKeyPair();
  const now = 1_800_000_000;
  const claims: AccessClaims = { iss: 'https://cloud', aud: 'devsync-cloud', sub: 'u1', did: 'd1', jti: 'j1', iat: now, exp: now + 600 };
  const opts = { iss: 'https://cloud', aud: 'devsync-cloud', now };

  it('round-trips', () => {
    expect(verifyAccessToken(key.publicKey, 'k1', signAccessToken(key.privateKey, 'k1', claims), opts)).toEqual(claims);
  });

  it('rejects expiry, wrong audience, wrong key id, wrong key, tampering and alg tricks', () => {
    const t = signAccessToken(key.privateKey, 'k1', claims);
    const bad = (token: string, o = opts, kid = 'k1', pub = key.publicKey) => expect(() => verifyAccessToken(pub, kid, token, o)).toThrow(/Invalid or expired/);
    bad(t, { ...opts, now: now + 700 });
    bad(t, { ...opts, aud: 'other' });
    bad(t, opts, 'k2');
    bad(t, opts, 'k1', generateSigningKeyPair().publicKey);
    const [h, , s] = t.split('.');
    bad(`${h}.${Buffer.from(JSON.stringify({ ...claims, sub: 'admin' })).toString('base64url')}.${s}`);
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'k1' })).toString('base64url');
    bad(`${none}.${t.split('.')[1]}.`);
    bad('not.a.jwt');
    bad('x');
  });
});

describe('rate limiter', () => {
  it('allows the burst, then refuses until refilled', () => {
    let t = 0;
    const rl = new RateLimiter(3, 1, () => t);
    expect([rl.take('ip'), rl.take('ip'), rl.take('ip')]).toEqual([0, 0, 0]);
    expect(rl.take('ip')).toBeGreaterThan(0);
    expect(rl.take('other')).toBe(0);
    t += 1000;
    expect(rl.take('ip')).toBe(0);
  });
});
