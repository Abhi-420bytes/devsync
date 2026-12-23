import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Authenticated encryption for event payloads and wrapped keys.
 *
 * Node has no XChaCha20-Poly1305, so this uses the same idea: a random 24-byte nonce,
 * the first 16 bytes derive a one-off subkey with HKDF-SHA256, and the last 8 bytes form the
 * ChaCha20-Poly1305 nonce. Random nonces are therefore safe at any volume.
 *
 * Format: version(1) ‖ nonce(24) ‖ ciphertext ‖ tag(16)
 */
const VERSION = 1;
const NONCE_LEN = 24;
const TAG_LEN = 16;
const INFO = Buffer.from('devsync/v1/aead');

function subkey(key: Uint8Array, nonce: Buffer): { k: Buffer; iv: Buffer } {
  if (key.length !== 32) throw new Error('key must be 32 bytes');
  const k = Buffer.from(hkdfSync('sha256', key, nonce.subarray(0, 16), INFO, 32));
  const iv = Buffer.concat([Buffer.alloc(4), nonce.subarray(16, 24)]);
  return { k, iv };
}

export function seal(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array = Buffer.alloc(0)): Buffer {
  const nonce = randomBytes(NONCE_LEN);
  const { k, iv } = subkey(key, nonce);
  const cipher = createCipheriv('chacha20-poly1305', k, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), nonce, ct, cipher.getAuthTag()]);
}

/** Throws if the key, AAD or any byte of the box is wrong. */
export function open(key: Uint8Array, box: Uint8Array, aad: Uint8Array = Buffer.alloc(0)): Buffer {
  const b = Buffer.from(box);
  if (b.length < 1 + NONCE_LEN + TAG_LEN || b[0] !== VERSION) throw new Error('decryption failed');
  const nonce = b.subarray(1, 1 + NONCE_LEN);
  const ct = b.subarray(1 + NONCE_LEN, b.length - TAG_LEN);
  const tag = b.subarray(b.length - TAG_LEN);
  const { k, iv } = subkey(key, nonce);
  const decipher = createDecipheriv('chacha20-poly1305', k, iv, { authTagLength: TAG_LEN });
  decipher.setAAD(aad, { plaintextLength: ct.length });
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new Error('decryption failed');
  }
}
