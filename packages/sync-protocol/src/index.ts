import { canonicalJson, sha256Hex } from '@devsync/core';
import { open, seal, sign, verify } from '@devsync/crypto';
import { z } from 'zod';

/**
 * The sync envelope (ARCHITECTURE §13.1). One event on the wire:
 *
 *   header      plaintext metadata the cloud needs to route and check (no content)
 *   ciphertext  AEAD(canonical(payload), projectKey[key_epoch], aad = canonical(header))
 *   sig         Ed25519(device signing key, canonical(header) ‖ ciphertext)
 *
 * `prev_hash` links each device's shared events: it is the wire hash of the same device's previous shared event,
 * so a cloud that drops, reorders or alters events is detected by every receiver.
 */

export const PROTOCOL_VERSION = 1;
export const PUSH_MAX_EVENTS = 200;
export const PUSH_MAX_BYTES = 1024 * 1024;
export const PULL_MAX_EVENTS = 500;
/** One event's ciphertext, base64url (payloads are capped well below this by their schemas). */
const CIPHERTEXT_MAX = 256 * 1024;

const b64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
/** A base64url string of at most `max` characters. */
export const b64urlSchema = b64url;
const Id = z.string().min(1).max(100);

export const WireHeader = z.strictObject({
  v: z.literal(PROTOCOL_VERSION),
  event_id: z.uuid(),
  org_id: z.uuid(),
  project_id: z.uuid(),
  device_id: z.uuid(),
  author_user_id: z.uuid(),
  agent_id: Id.optional(),
  session_id: Id.optional(),
  type: z.string().regex(/^[a-z_]+(\.[a-z_]+)+@\d{1,3}$/).max(100),
  source: z.enum(['hook', 'mcp', 'watcher', 'git', 'extension', 'sync', 'system']),
  actor_type: z.enum(['agent', 'human', 'system', 'unknown']),
  device_seq: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  lamport: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  prev_hash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  created_at: z.iso.datetime({ offset: true }),
  key_epoch: z.int().min(1).max(1_000_000),
});
export type WireHeader = z.infer<typeof WireHeader>;

export const Wire = z.strictObject({
  header: WireHeader,
  ciphertext: b64url(Math.ceil((CIPHERTEXT_MAX * 4) / 3)),
  sig: b64url(100),
});
export type Wire = z.infer<typeof Wire>;

const headerBytes = (h: WireHeader) => Buffer.from(canonicalJson(h), 'utf8');

/** The bytes the device signs: canonical(header) ‖ 0x00 ‖ ciphertext. */
function signedBytes(h: WireHeader, ciphertext: Buffer): Buffer {
  return Buffer.concat([headerBytes(h), Buffer.from([0]), ciphertext]);
}

/** Identifies one wire form of an event; the next shared event of the device carries it as `prev_hash`. */
export function wireHash(w: Wire): string {
  return sha256Hex(signedBytes(w.header, Buffer.from(w.ciphertext, 'base64url')));
}

/** Encrypt and sign one event. */
export function sealEvent(header: WireHeader, payload: unknown, projectKey: Uint8Array, signPrivateKey: Buffer): Wire {
  const ct = seal(projectKey, Buffer.from(canonicalJson(payload), 'utf8'), headerBytes(header));
  const sig = sign(signPrivateKey, signedBytes(header, ct));
  return { header, ciphertext: ct.toString('base64url'), sig: sig.toString('base64url') };
}

/** Whether `w` was signed by the holder of `signPublicKey`. Checks nothing else. */
export function verifyWire(w: Wire, signPublicKey: string): boolean {
  try {
    return verify(signPublicKey, signedBytes(w.header, Buffer.from(w.ciphertext, 'base64url')), Buffer.from(w.sig, 'base64url'));
  } catch {
    return false;
  }
}

/** Decrypt the payload. Throws if the key is wrong or anything (header included) was altered. */
export function openEvent(w: Wire, projectKey: Uint8Array): unknown {
  const plain = open(projectKey, Buffer.from(w.ciphertext, 'base64url'), headerBytes(w.header));
  return JSON.parse(plain.toString('utf8')) as unknown;
}

/** Bytes of a wire on the wire (for batch limits). */
export const wireSize = (w: Wire): number => Buffer.byteLength(JSON.stringify(w));

/** The context a project key is wrapped under (binds the wrapped key to project, epoch and recipient). */
export const keyContext = (projectId: string, epoch: number, deviceId: string): string => `project-key/${projectId}/${epoch}/${deviceId}`;

/**
 * A project key wrapped for one device, signed by the device that wrapped it. The cloud stores grants but can't read
 * them, and can't slip in a key of its own: receivers accept a grant only with a valid signature by a member device.
 */
export const Grant = z.strictObject({
  deviceId: z.uuid(),
  ephemeralPublicKey: b64url(100),
  box: b64url(200),
  sig: b64url(100),
});
export type Grant = z.infer<typeof Grant>;

const grantBytes = (projectId: string, epoch: number, g: Omit<Grant, 'sig'>) =>
  Buffer.from(canonicalJson({ t: 'devsync/v1/grant', p: projectId, e: epoch, d: g.deviceId, k: g.ephemeralPublicKey, b: g.box }), 'utf8');

export function signGrant(projectId: string, epoch: number, g: Omit<Grant, 'sig'>, signPrivateKey: Buffer): Grant {
  return { ...g, sig: sign(signPrivateKey, grantBytes(projectId, epoch, g)).toString('base64url') };
}

export function verifyGrant(projectId: string, epoch: number, g: Grant, signPublicKey: string): boolean {
  try {
    return verify(signPublicKey, grantBytes(projectId, epoch, g), Buffer.from(g.sig, 'base64url'));
  } catch {
    return false;
  }
}

// ── Organization recovery key (§13.4) ──────────────────────────────────────────────────

/** The context a project key is wrapped under for an organization recovery key. */
export const recoveryContext = (projectId: string, epoch: number, keyId: string): string => `project-key/${projectId}/${epoch}/recovery:${keyId}`;

const recoveryKeyBytes = (orgId: string, keyId: string, publicKey: string) =>
  Buffer.from(canonicalJson({ t: 'devsync/v1/recovery-key', o: orgId, k: keyId, p: publicKey }), 'utf8');

/** An org owner's device vouches for a recovery public key: devices wrap keys for it only with this signature. */
export function signRecoveryKey(orgId: string, keyId: string, publicKey: string, signPrivateKey: Buffer): string {
  return sign(signPrivateKey, recoveryKeyBytes(orgId, keyId, publicKey)).toString('base64url');
}

export function verifyRecoveryKey(orgId: string, keyId: string, publicKey: string, signature: string, signPublicKey: string): boolean {
  try {
    return verify(signPublicKey, recoveryKeyBytes(orgId, keyId, publicKey), Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** One project key epoch wrapped for the recovery key, signed by the device that wrapped it. */
export const RecoveryGrant = z.strictObject({
  epoch: z.int().min(1).max(1_000_000),
  ephemeralPublicKey: b64url(100),
  box: b64url(200),
  sig: b64url(100),
});
export type RecoveryGrant = z.infer<typeof RecoveryGrant>;

const recoveryGrantBytes = (projectId: string, keyId: string, g: Omit<RecoveryGrant, 'sig'>) =>
  Buffer.from(canonicalJson({ t: 'devsync/v1/recovery-grant', p: projectId, e: g.epoch, k: keyId, ek: g.ephemeralPublicKey, b: g.box }), 'utf8');

export function signRecoveryGrant(projectId: string, keyId: string, g: Omit<RecoveryGrant, 'sig'>, signPrivateKey: Buffer): RecoveryGrant {
  return { ...g, sig: sign(signPrivateKey, recoveryGrantBytes(projectId, keyId, g)).toString('base64url') };
}

export function verifyRecoveryGrant(projectId: string, keyId: string, g: RecoveryGrant, signPublicKey: string): boolean {
  try {
    return verify(signPublicKey, recoveryGrantBytes(projectId, keyId, g), Buffer.from(g.sig, 'base64url'));
  } catch {
    return false;
  }
}
