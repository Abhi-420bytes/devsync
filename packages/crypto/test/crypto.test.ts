import { describe, expect, it } from 'vitest';
import { generateAgreementKeyPair, generateSigningKeyPair, open, randomKey, seal, sign, unwrapKey, verify, wrapKey } from '@devsync/crypto';

const enc = (s: string) => Buffer.from(s);

describe('Ed25519 signatures', () => {
  it('verifies a valid signature and rejects tampering or the wrong key', () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    const sig = sign(a.privateKey, enc('header|ciphertext'));
    expect(verify(a.publicKey, enc('header|ciphertext'), sig)).toBe(true);
    expect(verify(a.publicKey, enc('header|ciphertexT'), sig)).toBe(false);
    expect(verify(b.publicKey, enc('header|ciphertext'), sig)).toBe(false);
    expect(verify('not-a-key', enc('x'), sig)).toBe(false);
  });
});

describe('AEAD', () => {
  it('round-trips and uses a fresh nonce each time', () => {
    const key = randomKey();
    const a = seal(key, enc('payload'), enc('aad'));
    const b = seal(key, enc('payload'), enc('aad'));
    expect(a.equals(b)).toBe(false);
    expect(open(key, a, enc('aad')).toString()).toBe('payload');
  });

  it('fails on wrong key, wrong AAD, or any flipped byte', () => {
    const key = randomKey();
    const box = seal(key, enc('payload'), enc('aad'));
    expect(() => open(randomKey(), box, enc('aad'))).toThrow('decryption failed');
    expect(() => open(key, box, enc('other'))).toThrow('decryption failed');
    for (const i of [0, 5, 30, box.length - 1]) {
      const bad = Buffer.from(box);
      bad[i] = bad[i]! ^ 1;
      expect(() => open(key, bad, enc('aad'))).toThrow('decryption failed');
    }
  });
});

describe('X25519 key wrapping', () => {
  it('only the recipient device can unwrap, and only in the same context', () => {
    const device = generateAgreementKeyPair();
    const other = generateAgreementKeyPair();
    const projectKey = randomKey();
    const wrapped = wrapKey(device.publicKey, projectKey, 'project-1/epoch-0');
    expect(unwrapKey(device, wrapped, 'project-1/epoch-0').equals(projectKey)).toBe(true);
    expect(() => unwrapKey(other, wrapped, 'project-1/epoch-0')).toThrow();
    expect(() => unwrapKey(device, wrapped, 'project-2/epoch-0')).toThrow();
  });
});
