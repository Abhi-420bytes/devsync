import { describe, expect, it } from 'vitest';
import { generateAgreementKeyPair, generateSigningKeyPair, randomKey, unwrapKey, wrapKey } from '@devsync/crypto';
import { Wire, keyContext, openEvent, sealEvent, signGrant, verifyGrant, verifyWire, wireHash, type WireHeader } from '@devsync/sync-protocol';

const header = (over: Partial<WireHeader> = {}): WireHeader => ({
  v: 1, event_id: '0190a4c2-6f1e-7a3b-8c4d-5e6f7a8b9c0d', org_id: '0190a4c2-6f1e-7a3b-8c4d-000000000001', project_id: '0190a4c2-6f1e-7a3b-8c4d-000000000002',
  device_id: '0190a4c2-6f1e-7a3b-8c4d-000000000003', author_user_id: '0190a4c2-6f1e-7a3b-8c4d-000000000004', type: 'file.changed@3', source: 'hook',
  actor_type: 'agent', device_seq: 1, lamport: 1, prev_hash: null, created_at: '2026-12-23T10:00:00.000Z', key_epoch: 1, ...over,
});

describe('sync envelope', () => {
  const dev = generateSigningKeyPair();
  const key = randomKey();
  const payload = { path: 'src/a.ts', added: 1 };

  it('round-trips: valid schema, signature verifies, payload decrypts', () => {
    const w = sealEvent(header(), payload, key, dev.privateKey);
    expect(Wire.parse(w)).toEqual(w);
    expect(verifyWire(w, dev.publicKey)).toBe(true);
    expect(openEvent(w, key)).toEqual(payload);
    expect(w.ciphertext).not.toContain('src');
  });

  it('detects any change to header or ciphertext, a wrong key or a wrong signer', () => {
    const w = sealEvent(header(), payload, key, dev.privateKey);
    const moved = { ...w, header: { ...w.header, project_id: '0190a4c2-6f1e-7a3b-8c4d-000000000009' } };
    expect(verifyWire(moved, dev.publicKey)).toBe(false);
    expect(() => openEvent(moved, key)).toThrow();
    const bytes = Buffer.from(w.ciphertext, 'base64url');
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
    const flipped = { ...w, ciphertext: bytes.toString('base64url') };
    expect(verifyWire(flipped, dev.publicKey)).toBe(false);
    expect(() => openEvent(flipped, key)).toThrow();
    expect(() => openEvent(w, randomKey())).toThrow();
    expect(verifyWire(w, generateSigningKeyPair().publicKey)).toBe(false);
  });

  it('chains: the wire hash differs per encryption and is stable for one wire', () => {
    const a = sealEvent(header(), payload, key, dev.privateKey);
    const b = sealEvent(header(), payload, key, dev.privateKey);
    expect(wireHash(a)).toBe(wireHash(a));
    expect(wireHash(a)).not.toBe(wireHash(b));
    expect(wireHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('wraps a project key for one device only, bound to project, epoch and device', () => {
    const kx = generateAgreementKeyPair();
    const ctx = keyContext(header().project_id, 2, header().device_id);
    const w = wrapKey(kx.publicKey, key, ctx);
    expect(unwrapKey(kx, w, ctx)).toEqual(key);
    expect(() => unwrapKey(kx, w, keyContext(header().project_id, 3, header().device_id))).toThrow();
    expect(() => unwrapKey(generateAgreementKeyPair(), w, ctx)).toThrow();
  });

  it('signs grants: a grant moved to another device, epoch or project, or signed by someone else, fails', () => {
    const p = header().project_id;
    const g = signGrant(p, 2, { deviceId: header().device_id, ephemeralPublicKey: 'abc', box: 'def' }, dev.privateKey);
    expect(verifyGrant(p, 2, g, dev.publicKey)).toBe(true);
    expect(verifyGrant(p, 3, g, dev.publicKey)).toBe(false);
    expect(verifyGrant(header().org_id, 2, g, dev.publicKey)).toBe(false);
    expect(verifyGrant(p, 2, { ...g, deviceId: header().author_user_id }, dev.publicKey)).toBe(false);
    expect(verifyGrant(p, 2, g, generateSigningKeyPair().publicKey)).toBe(false);
  });
});
