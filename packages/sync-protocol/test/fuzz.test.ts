/** Phase 9: hostile input to the envelope code. Anything from the network may be refused, but must never be accepted or crash. */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { generateSigningKeyPair, randomKey } from '@devsync/crypto';
import { Wire, openEvent, sealEvent, verifyWire, type WireHeader } from '@devsync/sync-protocol';

const header: WireHeader = {
  v: 1, event_id: '0190a4c2-6f1e-7a3b-8c4d-5e6f7a8b9c0d', org_id: '0190a4c2-6f1e-7a3b-8c4d-000000000001', project_id: '0190a4c2-6f1e-7a3b-8c4d-000000000002',
  device_id: '0190a4c2-6f1e-7a3b-8c4d-000000000003', author_user_id: '0190a4c2-6f1e-7a3b-8c4d-000000000004', type: 'file.changed@3', source: 'hook',
  actor_type: 'agent', device_seq: 7, lamport: 9, prev_hash: null, created_at: '2026-12-23T10:00:00.000Z', key_epoch: 1,
};
const dev = generateSigningKeyPair();
const key = randomKey();
const good = sealEvent(header, { path: 'src/a.ts' }, key, dev.privateKey);

/** What a receiver does with something off the wire: parse, verify, open. Returns whether it would be accepted. */
function receive(raw: unknown): boolean {
  const p = Wire.safeParse(raw);
  if (!p.success) return false;
  if (!verifyWire(p.data, dev.publicKey)) return false;
  try {
    openEvent(p.data, key);
    return true;
  } catch {
    return false;
  }
}

const flip = (b64: string, at: number, bit: number) => {
  const bytes = Buffer.from(b64, 'base64url');
  if (bytes.length === 0) return b64;
  const i = at % bytes.length;
  bytes.writeUInt8(bytes.readUInt8(i) ^ (1 << (bit % 8)), i);
  return bytes.toString('base64url');
};

describe('envelope fuzzing (Phase 9)', () => {
  it('arbitrary JSON is never accepted and never throws', () => {
    fc.assert(fc.property(fc.jsonValue(), (v) => {
      expect(receive(v)).toBe(false);
    }), { numRuns: 500 });
  });

  it('any single bit flipped in the ciphertext or signature is refused', () => {
    fc.assert(fc.property(fc.nat(), fc.nat(7), fc.boolean(), (at, bit, inSig) => {
      const w = inSig ? { ...good, sig: flip(good.sig, at, bit) } : { ...good, ciphertext: flip(good.ciphertext, at, bit) };
      expect(receive(w)).toBe(false);
    }), { numRuns: 300 });
  });

  it('any header field changed to another value is refused', () => {
    const keys = Object.keys(header) as Array<keyof WireHeader>;
    fc.assert(fc.property(fc.constantFrom(...keys), fc.jsonValue(), (k, v) => {
      fc.pre(JSON.stringify(v) !== JSON.stringify(header[k]));
      expect(receive({ ...good, header: { ...good.header, [k]: v } })).toBe(false);
    }), { numRuns: 500 });
  });

  it('extra fields anywhere are refused by the schema', () => {
    fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 12 }), fc.jsonValue(), (k, v) => {
      fc.pre(!(k in good) && !(k in good.header));
      expect(Wire.safeParse({ ...good, [k]: v }).success).toBe(false);
      expect(Wire.safeParse({ ...good, header: { ...good.header, [k]: v } }).success).toBe(false);
    }), { numRuns: 200 });
  });

  it('the untouched event is accepted (the properties above are not vacuous)', () => {
    expect(receive(good)).toBe(true);
  });
});
