import { describe, expect, it } from 'vitest';
import { decodeRecoveryKey, encodeRecoveryKey, generateAgreementKeyPair, generateRecoveryKey, randomKey, recoveryFingerprint, unwrapKey, wrapKey } from '@devsync/crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

describe('recovery key text form (§13.4)', () => {
  it('round-trips to the same key pair, and the pair unwraps what was wrapped for it', () => {
    const k = generateRecoveryKey();
    expect(k.text).toMatch(/^DSRK(-[0-9A-HJKMNP-TV-Z]{5}){10}-[0-9A-HJKMNP-TV-Z]{5}$/);
    const back = decodeRecoveryKey(k.text);
    expect(back.publicKey).toBe(k.publicKey);
    expect(back.privateKey.equals(k.privateKey)).toBe(true);
    expect(encodeRecoveryKey(back.privateKey)).toBe(k.text);
    const secret = randomKey();
    const w = wrapKey(k.publicKey, secret, 'ctx');
    expect(unwrapKey(back, w, 'ctx').equals(secret)).toBe(true);
  });

  it('accepts how people type it: lowercase, spaces, no prefix, I/L for 1 and O for 0', () => {
    const k = generateRecoveryKey();
    const body = k.text.slice(5);
    for (const typed of [k.text.toLowerCase(), body.replace(/-/g, ' '), ` ${body.replace(/-/g, '')}\n`, k.text.replace(/1/g, 'l').replace(/0/g, 'O')]) {
      expect(decodeRecoveryKey(typed).publicKey).toBe(k.publicKey);
    }
  });

  it('every single-character change is refused, never read as another key', () => {
    const k = generateRecoveryKey();
    const chars = [...k.text];
    for (let i = 5; i < chars.length; i++) {
      if (chars[i] === '-') continue;
      for (const c of ALPHABET) {
        if (c === chars[i]) continue;
        const typo = [...chars];
        typo[i] = c;
        expect(() => decodeRecoveryKey(typo.join(''))).toThrow(/typo|not a DevSync recovery key/);
      }
    }
  });

  it('refuses a missing group, an extra group, swapped neighbours and junk', () => {
    const k = generateRecoveryKey();
    const groups = k.text.split('-');
    expect(() => decodeRecoveryKey(groups.slice(0, -1).join('-'))).toThrow();
    expect(() => decodeRecoveryKey(`${k.text}-AAAAA`)).toThrow();
    const swapped = groups.map((g, i) => (i === 3 ? (g[1] ?? '') + (g[0] ?? '') + g.slice(2) : g)).join('-');
    if (swapped !== k.text) expect(() => decodeRecoveryKey(swapped)).toThrow();
    for (const junk of ['', 'DSRK', 'hello world', 'DSRK-UUUUU']) expect(() => decodeRecoveryKey(junk)).toThrow('not a DevSync recovery key');
  });

  it('only encodes X25519 private keys', () => {
    expect(() => encodeRecoveryKey(Buffer.alloc(48))).toThrow('not an X25519 private key');
    expect(() => encodeRecoveryKey(generateAgreementKeyPair().privateKey.subarray(1))).toThrow();
    expect(encodeRecoveryKey(generateAgreementKeyPair().privateKey)).toMatch(/^DSRK-/);
  });

  it('fingerprints are short, stable and differ between keys', () => {
    const a = generateRecoveryKey();
    expect(recoveryFingerprint(a.publicKey)).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){4}$/);
    expect(recoveryFingerprint(a.publicKey)).toBe(recoveryFingerprint(decodeRecoveryKey(a.text).publicKey));
    expect(recoveryFingerprint(a.publicKey)).not.toBe(recoveryFingerprint(generateRecoveryKey().publicKey));
  });
});
