import { sign as edSign, verify as edVerify } from 'node:crypto';
import { generateKeyPair, privateKeyObject, publicKeyObject, type KeyPairMaterial } from './keys.js';

export function generateSigningKeyPair(): KeyPairMaterial {
  return generateKeyPair('ed25519');
}

export function sign(privateKey: Buffer, data: Uint8Array): Buffer {
  return edSign(null, data, privateKeyObject(privateKey));
}

/** Returns false (never throws) for a bad signature or malformed key. */
export function verify(publicKey: string, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    return edVerify(null, data, publicKeyObject('ed25519', publicKey), signature);
  } catch {
    return false;
  }
}
