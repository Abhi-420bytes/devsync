import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { LamportClock, canonicalJson, createLogger, isUuid, redactDeep, redactString, sha256Hex, uuidv7 } from '@devsync/core';

describe('uuidv7', () => {
  it('produces valid, version-7, time-ordered ids', () => {
    const a = uuidv7(1_000);
    const b = uuidv7(2_000);
    expect(isUuid(a)).toBe(true);
    expect(a[14]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(a[19]);
    expect(a < b).toBe(true);
  });
  it('is unique', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => uuidv7()));
    expect(ids.size).toBe(2000);
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every level and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  });
  it('gives the same hash for the same data in a different key order', () => {
    expect(sha256Hex(canonicalJson({ x: 1, y: 2 }))).toBe(sha256Hex(canonicalJson({ y: 2, x: 1 })));
  });
  it('rejects values that cannot round-trip', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => canonicalJson(circular)).toThrow();
  });
});

describe('LamportClock', () => {
  it('ticks and merges remote time', () => {
    const c = new LamportClock();
    expect(c.tick()).toBe(1n);
    expect(c.observe(10)).toBe(11n);
    expect(c.observe(3)).toBe(12n);
  });
});

describe('redaction', () => {
  const cases: Array<[string, string]> = [
    ['anthropic_key', 'key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'],
    ['openai_key', 'OPENAI sk-proj-abcdefghijklmnopqrstuvwx'],
    ['aws_access_key', 'aws AKIAIOSFODNN7EXAMPLE here'],
    ['github_token', 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'],
    ['slack_token', 'xoxb-1234567890-abcdefghij'],
    ['stripe_key', 'sk_live_' + 'abcdefghijklmnop1234'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['private_key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----'],
    ['connection_string', 'postgres://admin:s3cr3tP4ss@db.internal:5432/app'],
    ['assignment', 'password=Xk9#mQ2$vL7pW'],
  ];
  it.each(cases)('redacts %s', (kind, input) => {
    const out = redactString(input);
    expect(out).toContain(`[REDACTED:${kind}:`);
  });

  it('keeps non-secret text and the connection string host', () => {
    expect(redactString('postgres://admin:s3cr3tP4ss@db.internal/app')).toMatch(/^postgres:\/\/admin:\[REDACTED:connection_string:[0-9a-f]{8}\]@db\.internal\/app$/);
    expect(redactString('the password field is required')).toBe('the password field is required');
    expect(redactString('token = aaaaaaaaaa')).toBe('token = aaaaaaaaaa'); // low entropy, not a secret
  });

  it('is idempotent', () => {
    const once = redactString('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 password=Xk9#mQ2$vL7pW');
    expect(redactString(once)).toBe(once);
  });

  it('redacts deeply and masks sensitive keys', () => {
    const out = redactDeep({ note: 'use AKIAIOSFODNN7EXAMPLE', nested: [{ token: 'short' }], ok: 1, flag: true });
    expect(out.note).toContain('[REDACTED:aws_access_key:');
    expect(out.nested[0]!.token).toContain('[REDACTED:field:token:');
    expect(out.ok).toBe(1);
  });
});

describe('logger', () => {
  it('never writes secrets from objects or messages', async () => {
    let written = '';
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        written += chunk.toString();
        cb();
      },
    });
    const log = createLogger({ name: 'test', level: 'info' }, sink);
    log.info({ authorization: 'Bearer abc.def.ghi', detail: 'key AKIAIOSFODNN7EXAMPLE' }, 'login with password=Xk9#mQ2$vL7pW');
    await new Promise((r) => setImmediate(r));
    expect(written).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(written).not.toContain('Xk9#mQ2$vL7pW');
    expect(written).not.toContain('abc.def.ghi');
    expect(written).toContain('[REDACTED:');
  });
});

describe('redactDeep on objects that contain themselves', () => {
  it('marks loops and very deep nesting instead of overflowing the stack, and still redacts', () => {
    const a: Record<string, unknown> = { name: 'socket', token: 'x' };
    a['self'] = a;
    a['list'] = [a, { back: a }];
    const out = redactDeep(a) as Record<string, unknown>;
    expect(out['self']).toBe('[Circular]');
    expect(out['list']).toEqual(['[Circular]', { back: '[Circular]' }]);
    expect(out['token']).not.toBe('x');
    // A sensitive key holding a loop is still replaced, not thrown on.
    expect(() => redactDeep({ secret: a })).not.toThrow();
    // The same object twice side by side is not a loop.
    const shared = { v: 1 };
    expect(redactDeep({ x: shared, y: shared })).toEqual({ x: { v: 1 }, y: { v: 1 } });
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 10_000; i++) deep = (deep['n'] = {}) as Record<string, unknown>;
    expect(JSON.stringify(redactDeep(root))).toContain('[Too deep]');
  });
});

describe('logger and HTTP objects', () => {
  it('logs a request as method and URL path (no query), a response as its status, and survives their loops', () => {
    const lines: string[] = [];
    const log = createLogger({ name: 't' }, new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } }));
    const socket: Record<string, unknown> = {};
    socket['self'] = socket;
    log.info({ req: { method: 'GET', url: '/v1/auth/oauth/github/callback?code=abc123&state=xyz', socket } }, 'incoming request');
    log.info({ res: { statusCode: 302, socket } }, 'request completed');
    const [a, b] = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(a?.['req']).toEqual({ method: 'GET', url: '/v1/auth/oauth/github/callback' });
    expect(lines[0]).not.toContain('abc123');
    expect(b?.['res']).toEqual({ statusCode: 302 });
  });
});
