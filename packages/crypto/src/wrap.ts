import { diffieHellman, hkdfSync } from 'node:crypto';
import { open, seal } from './aead.js';
import { generateKeyPair, privateKeyObject, publicKeyObject, type KeyPairMaterial } from './keys.js';

/** Device key-agreement key pair (X25519), used to receive wrapped project keys (ARCHITECTURE §13.4). */
export function generateAgreementKeyPair(): KeyPairMaterial {
  return generateKeyPair('x25519');
}

export interface WrappedKey {
  ephemeralPublicKey: string;
  box: Buffer;
}

function kek(shared: Buffer, ephPub: string, recipientPub: string, context: string): Buffer {
  const salt = Buffer.from(`${ephPub}.${recipientPub}`);
  return Buffer.from(hkdfSync('sha256', shared, salt, Buffer.from(`devsync/v1/wrap/${context}`), 32));
}

/** Encrypt `key` so only the holder of `recipientPublicKey` can read it. `context` binds it to e.g. project+epoch. */
export function wrapKey(recipientPublicKey: string, key: Uint8Array, context: string): WrappedKey {
  const eph = generateAgreementKeyPair();
  const shared = diffieHellman({ privateKey: privateKeyObject(eph.privateKey), publicKey: publicKeyObject('x25519', recipientPublicKey) });
  const box = seal(kek(shared, eph.publicKey, recipientPublicKey, context), key, Buffer.from(context));
  return { ephemeralPublicKey: eph.publicKey, box };
}

export function unwrapKey(recipient: KeyPairMaterial, wrapped: WrappedKey, context: string): Buffer {
  const shared = diffieHellman({
    privateKey: privateKeyObject(recipient.privateKey),
    publicKey: publicKeyObject('x25519', wrapped.ephemeralPublicKey),
  });
  return open(kek(shared, wrapped.ephemeralPublicKey, recipient.publicKey, context), wrapped.box, Buffer.from(context));
}
