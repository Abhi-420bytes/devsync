import { describe, expect, it } from 'vitest';
import { generateAgreementKeyPair, generateSigningKeyPair, randomKey, unwrapKey, wrapKey } from '@devsync/crypto';
import {
  RecoveryGrant, Wire, keyContext, openEvent, recoveryContext, sealEvent, signGrant, signRecoveryGrant, signRecoveryKey, verifyGrant, verifyRecoveryGrant, verifyRecoveryKey,
  verifyWire, wireHash, type WireHeader,
} from '@devsync/sync-protocol';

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

describe('recovery key signatures (§13.4)', () => {
  const owner = generateSigningKeyPair();
  const other = generateSigningKeyPair();
  const org = '0190a4c2-6f1e-7a3b-8c4d-000000000001';
  const project = '0190a4c2-6f1e-7a3b-8c4d-000000000002';
  const keyId = '0190a4c2-6f1e-7a3b-8c4d-000000000009';

  it('a recovery key signature binds the org, key id and public key', () => {
    const rk = generateAgreementKeyPair();
    const sig = signRecoveryKey(org, keyId, rk.publicKey, owner.privateKey);
    expect(verifyRecoveryKey(org, keyId, rk.publicKey, sig, owner.publicKey)).toBe(true);
    expect(verifyRecoveryKey(org, keyId, rk.publicKey, sig, other.publicKey)).toBe(false);
    expect(verifyRecoveryKey(project, keyId, rk.publicKey, sig, owner.publicKey)).toBe(false);
    expect(verifyRecoveryKey(org, keyId, generateAgreementKeyPair().publicKey, sig, owner.publicKey)).toBe(false);
    expect(verifyRecoveryKey(org, keyId, rk.publicKey, 'garbage', owner.publicKey)).toBe(false);
  });

  it('a recovery grant unwraps only in its own project, epoch and key id, and its signature covers all three', () => {
    const rk = generateAgreementKeyPair();
    const key = randomKey();
    const w = wrapKey(rk.publicKey, key, recoveryContext(project, 2, keyId));
    const g = signRecoveryGrant(project, keyId, { epoch: 2, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, owner.privateKey);
    expect(RecoveryGrant.parse(g)).toEqual(g);
    expect(verifyRecoveryGrant(project, keyId, g, owner.publicKey)).toBe(true);
    expect(verifyRecoveryGrant(project, keyId, { ...g, epoch: 3 }, owner.publicKey)).toBe(false);
    expect(verifyRecoveryGrant(org, keyId, g, owner.publicKey)).toBe(false);
    expect(verifyRecoveryGrant(project, org, g, owner.publicKey)).toBe(false);
    expect(verifyRecoveryGrant(project, keyId, g, other.publicKey)).toBe(false);
    expect(unwrapKey(rk, w, recoveryContext(project, 2, keyId)).equals(key)).toBe(true);
    expect(() => unwrapKey(rk, w, recoveryContext(project, 3, keyId))).toThrow();
    // A recovery wrap is never valid as a device grant, and the other way round.
    expect(() => unwrapKey(rk, w, keyContext(project, 2, keyId))).toThrow();
  });
});
