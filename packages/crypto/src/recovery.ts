import { createHash, createPublicKey } from 'node:crypto';
import { generateKeyPair, privateKeyObject, type KeyPairMaterial } from './keys.js';

/**
 * Organization recovery keys (ARCHITECTURE §13.4): an X25519 key pair whose private half a person writes down once.
 * Text form: "DSRK-" then the 32-byte private key and a 2-byte checksum in Crockford base32, in groups of five, so a
 * typo is caught instead of silently producing a different key.
 */

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// PKCS#8 wrapper for a raw X25519 private key (RFC 8410).
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const PREFIX = 'DSRK';

function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('invalid character');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  // The last character's spare bits are always zero: otherwise a changed final character would decode to the same key.
  if (bits >= 5 || (value & ((1 << bits) - 1)) !== 0) throw new Error('invalid padding');
  return Buffer.from(out);
}

const checksum = (raw: Buffer) => createHash('sha256').update('devsync/v1/recovery-key').update(raw).digest().subarray(0, 2);

export function encodeRecoveryKey(privateKeyDer: Buffer): string {
  if (privateKeyDer.length !== 48 || !privateKeyDer.subarray(0, 16).equals(PKCS8_X25519)) throw new Error('not an X25519 private key');
  const raw = privateKeyDer.subarray(16);
  const body = base32(Buffer.concat([raw, checksum(raw)]));
  return [PREFIX, ...(body.match(/.{1,5}/g) ?? [])].join('-');
}

/** Parse a typed recovery key (case, spaces and dashes don't matter; I/L read as 1, O as 0). Throws on a typo. */
export function decodeRecoveryKey(text: string): KeyPairMaterial {
  const cleaned = text.toUpperCase().replace(/[\s-]/g, '').replace(/^DSRK/, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  // 34 bytes (key + checksum) are 55 characters.
  if (cleaned.length !== 55) throw new Error('This is not a DevSync recovery key (wrong length)');
  let bytes: Buffer;
  try {
    bytes = unbase32(cleaned);
  } catch (err) {
    throw new Error(err instanceof Error && err.message === 'invalid padding' ? 'This recovery key has a typo (its last character is wrong)' : 'This is not a DevSync recovery key', { cause: err });
  }
  if (bytes.length !== 34) throw new Error('This is not a DevSync recovery key (wrong length)');
  const raw = bytes.subarray(0, 32);
  if (!checksum(raw).equals(bytes.subarray(32))) throw new Error('This recovery key has a typo (checksum does not match)');
  const der = Buffer.concat([PKCS8_X25519, raw]);
  const jwk = createPublicKey(privateKeyObject(der)).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('key export failed');
  return { publicKey: jwk.x, privateKey: der };
}

export function generateRecoveryKey(): KeyPairMaterial & { text: string } {
  const kp = generateKeyPair('x25519');
  return { ...kp, text: encodeRecoveryKey(kp.privateKey) };
}

/** A short, readable fingerprint of a recovery public key, for people to compare across machines. */
export function recoveryFingerprint(publicKey: string): string {
  return (createHash('sha256').update(`devsync/v1/recovery-fp/${publicKey}`).digest('hex').slice(0, 20).match(/.{4}/g) ?? []).join(' ');
}
