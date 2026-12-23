import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

/** Raw 32-byte public key as base64url; private key as PKCS#8 DER. Both safe to store (private one only in the keychain). */
export interface KeyPairMaterial {
  publicKey: string;
  privateKey: Buffer;
}

type Curve = 'ed25519' | 'x25519';
const CRV: Record<Curve, 'Ed25519' | 'X25519'> = { ed25519: 'Ed25519', x25519: 'X25519' };

export function generateKeyPair(curve: Curve): KeyPairMaterial {
  const { publicKey, privateKey } = generateKeyPairSync(curve as 'ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('key export failed');
  return { publicKey: jwk.x, privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }) };
}

export function publicKeyObject(curve: Curve, raw: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: CRV[curve], x: raw }, format: 'jwk' });
}

export function privateKeyObject(der: Buffer): KeyObject {
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

/** 32 random bytes, e.g. a project key for one epoch. */
export function randomKey(): Buffer {
  return randomBytes(32);
}
