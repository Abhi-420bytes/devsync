import { authorize, eventAction, type UserPrincipal } from '@devsync/authorization';
import { DevSyncError, type Logger } from '@devsync/core';
import { randomKey, recoveryFingerprint, unwrapKey, wrapKey, type KeyPairMaterial } from '@devsync/crypto';
import type { SyncStore } from '@devsync/db-local';
import {
  recoveryContext, signRecoveryGrant, verifyRecoveryKey,
  type Grant, PULL_MAX_EVENTS, PUSH_MAX_BYTES, PUSH_MAX_EVENTS, Wire, keyContext, openEvent, sealEvent, signGrant, verifyGrant, verifyWire, wireHash, wireSize,
  type WireHeader,
} from '@devsync/sync-protocol';
import type { CloudClient } from '../cloud-client.js';

/**
 * Team sync for one daemon (ARCHITECTURE §13): push this device's outbox, pull everyone else's events, and keep the
 * project keys (create, grant to new devices, rotate when someone may no longer read).
 *
 * Receivers check every event themselves (signature by a registered device of the author, the device's hash chain,
 * decryption, schema) and never trust the cloud's word. A check that fails stops the pull for that project and is
 * reported: a cloud that drops, reorders or alters events stalls sync instead of feeding wrong data.
 */

export interface DeviceKeys {
  userId: string;
  deviceId: string;
  sign: { publicKey: string; privateKey: Buffer };
  kx: KeyPairMaterial;
}

export interface RegistryDevice {
  deviceId: string;
  userId: string;
  signPublicKey: string;
  kxPublicKey: string;
  revoked: boolean;
  role: string | null;
}

export interface SyncHost {
  cloud(): CloudClient | null;
  device(): DeviceKeys | null;
  /** Bound projects this device may sync now. */
  projects(): Array<{ projectId: string; orgId: string }>;
  store(projectId: string): SyncStore;
  principal(): UserPrincipal | null;
  developersCanApprove(projectId: string): boolean;
  /** Teammates' device signing keys, for signed approvals made on their machines (§11.1). */
  trustDevices(projectId: string, devices: readonly RegistryDevice[]): void;
  /** New remote events were stored: bring projections up to date and re-check conflicts. */
  applied(projectId: string, eventIds: readonly string[]): void;
  refreshMemberships(): Promise<void>;
  log: Logger;
}

export interface ProjectSyncStatus {
  projectId: string;
  online: boolean;
  keyEpoch: number | null;
  pending: number;
  lastPulledSeq: number;
  lastSyncAt: string | null;
  lastError: string | null;
  rejected: number;
  /** The organization recovery key this device wraps keys for (its fingerprint), or why it doesn't (§13.4). */
  recovery: { fingerprint: string | null; covered: boolean; problem: string | null };
}

interface KeysResponse {
  epoch: number | null;
  grants: Array<Grant & { epoch: number; wrappedBy: string }>;
  /** Current members' devices without a grant, per epoch (older epochs too: history stays readable for them). */
  missing: Array<{ epoch: number; deviceId: string; kxPublicKey: string }>;
  needsRotation: boolean;
  canManage: boolean;
}

interface PushResponse {
  acks: Array<{ eventId: string; serverSeq: number }>;
  error?: { eventId: string; code: string; message: string; lastSeq?: number; lastHash?: string | null };
}

interface ProjectState {
  keys: Map<number, Buffer>;
  epoch: number | null;
  registry: Map<string, RegistryDevice>;
  lastSyncAt: string | null;
  lastError: string | null;
  online: boolean;
  backoffUntil: number;
  failures: number;
  recovery: { checkedAt: number; epochs: number; fingerprint: string | null; covered: boolean; problem: string | null };
}

const RECOVERY_RECHECK_MS = 60_000;
interface RecoveryInfo {
  orgId: string;
  key: { keyId: string; publicKey: string; signature: string; signedByDevice: string } | null;
  covered: number[];
}

/** Pull stops here: the event can't be applied yet (or ever, if the cloud altered it). Retried on the next round. */
class Stall extends Error {}

const isNetwork = (err: unknown) => err instanceof DevSyncError && err.code === 'unavailable';

export class SyncEngine {
  private readonly state = new Map<string, ProjectState>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private stream: AbortController | null = null;
  private streamKey = '';
  private stopped = false;

  constructor(private readonly host: SyncHost, private readonly opts: { intervalMs: number; realtime: boolean }) {}

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => void this.syncAll(), this.opts.intervalMs);
    this.timer.unref();
    void this.syncAll();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stream?.abort();
    this.stream = null;
    this.streamKey = '';
    this.state.clear();
  }

  private st(projectId: string): ProjectState {
    let s = this.state.get(projectId);
    if (!s) {
      s = { keys: new Map(), epoch: null, registry: new Map(), lastSyncAt: null, lastError: null, online: false, backoffUntil: 0, failures: 0, recovery: { checkedAt: 0, epochs: 0, fingerprint: null, covered: false, problem: null } };
      this.state.set(projectId, s);
    }
    return s;
  }

  /** The organization's recovery key changed: check it on the next round instead of after the usual minute. */
  recheckRecovery(): void {
    for (const s of this.state.values()) s.recovery.checkedAt = 0;
  }

  status(projectId: string): ProjectSyncStatus {
    const s = this.st(projectId);
    const store = this.host.store(projectId);
    return {
      projectId, online: s.online, keyEpoch: s.epoch, pending: store.pendingCount(), lastPulledSeq: store.state().lastPulledSeq,
      lastSyncAt: s.lastSyncAt, lastError: s.lastError, rejected: store.rejects(1000).length,
      recovery: { fingerprint: s.recovery.fingerprint, covered: s.recovery.covered, problem: s.recovery.problem },
    };
  }

  async syncAll(): Promise<void> {
    if (this.stopped || !this.host.cloud()) return;
    const projects = this.host.projects();
    if (this.opts.realtime) this.ensureStream(projects.map((p) => p.projectId));
    await Promise.all(projects.map((p) => this.syncProject(p.projectId, { force: false }).catch(() => undefined)));
  }

  /** Sync one project now (one round at a time per project; a request during a round runs another after it). */
  syncProject(projectId: string, opts: { force: boolean }): Promise<void> {
    const current = this.running.get(projectId);
    if (current) {
      this.again.add(projectId);
      return current;
    }
    const run = (async () => {
      try {
        do {
          this.again.delete(projectId);
          await this.round(projectId, opts.force);
        } while (this.again.has(projectId) && !this.stopped);
      } finally {
        this.running.delete(projectId);
      }
    })();
    this.running.set(projectId, run);
    return run;
  }

  private async round(projectId: string, force: boolean): Promise<void> {
    const s = this.st(projectId);
    if (!force && Date.now() < s.backoffUntil) return;
    const cloud = this.host.cloud();
    const me = this.host.device();
    if (!cloud || !me) return;
    const project = this.host.projects().find((p) => p.projectId === projectId);
    if (!project) return;
    try {
      await this.refreshRegistry(cloud, projectId);
      await this.manageKeys(cloud, me, projectId);
      await this.coverRecovery(cloud, me, projectId);
      await this.push(cloud, me, project, force);
      const got = await this.pull(cloud, me, projectId);
      if (got.length) this.host.applied(projectId, got);
      s.online = true;
      s.failures = 0;
      s.backoffUntil = 0;
      s.lastSyncAt = new Date().toISOString();
      if (!(s.lastError ?? '').startsWith('Pull stopped')) s.lastError = null;
    } catch (err) {
      s.online = !isNetwork(err);
      s.failures += 1;
      // Exponential backoff with jitter: 1 s … 5 min.
      s.backoffUntil = Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(s.failures, 9)) * (0.5 + Math.random() / 2);
      s.lastError = err instanceof Error ? err.message : String(err);
      if (err instanceof DevSyncError && (err.code === 'not_found' || err.code === 'forbidden')) await this.host.refreshMemberships().catch(() => undefined);
      if (!isNetwork(err)) this.host.log.warn({ err, projectId }, 'sync round failed');
      throw err;
    }
  }

  // ── Registry and keys ─────────────────────────────────────────────────────────────────

  private async refreshRegistry(cloud: CloudClient, projectId: string): Promise<void> {
    const list = await cloud.call<RegistryDevice[]>('GET', `/v1/sync/projects/${projectId}/devices`);
    const s = this.st(projectId);
    s.registry = new Map(list.map((d) => [d.deviceId, d]));
    this.host.trustDevices(projectId, list);
  }

  private async manageKeys(cloud: CloudClient, me: DeviceKeys, projectId: string): Promise<void> {
    const s = this.st(projectId);
    const k = await cloud.call<KeysResponse>('GET', `/v1/sync/projects/${projectId}/keys`);
    for (const g of k.grants) {
      if (s.keys.has(g.epoch)) continue;
      // Only a key wrapped and signed by a registered device of the project is accepted (the cloud can't add its own).
      const by = s.registry.get(g.wrappedBy);
      if (!by || !verifyGrant(projectId, g.epoch, g, by.signPublicKey)) {
        this.host.log.warn({ projectId, epoch: g.epoch }, 'ignoring a project key grant with an invalid signature');
        continue;
      }
      try {
        s.keys.set(g.epoch, unwrapKey(me.kx, { ephemeralPublicKey: g.ephemeralPublicKey, box: Buffer.from(g.box, 'base64url') }, keyContext(projectId, g.epoch, me.deviceId)));
      } catch {
        this.host.log.warn({ projectId, epoch: g.epoch }, 'could not unwrap a project key grant');
      }
    }
    s.epoch = k.epoch;
    const eligible = [...s.registry.values()].filter((d) => !d.revoked && d.role !== null);
    if (k.epoch === null) {
      await this.newEpoch(cloud, me, projectId, 1, eligible);
    } else if (k.needsRotation && k.canManage) {
      // Someone who may no longer read holds the current key (revoked device, removed member): new key for the rest.
      await this.newEpoch(cloud, me, projectId, k.epoch + 1, eligible);
    } else if (k.missing.length && k.canManage) {
      for (const epoch of new Set(k.missing.map((m) => m.epoch))) {
        const key = s.keys.get(epoch);
        if (!key) continue;
        const grants = k.missing.filter((m) => m.epoch === epoch).map((d) => this.grant(projectId, epoch, d.deviceId, d.kxPublicKey, key, me));
        await cloud.call('POST', `/v1/sync/projects/${projectId}/keys/${epoch}/grants`, { grants });
      }
    }
  }

  /**
   * Wrap every key epoch this device holds for the organization's recovery key (§13.4), if an org owner's device
   * vouched for that key. Checked again when the held epochs change, or after a minute. Never fails the sync round.
   */
  private async coverRecovery(cloud: CloudClient, me: DeviceKeys, projectId: string): Promise<void> {
    const s = this.st(projectId);
    const r = s.recovery;
    if (s.keys.size === 0 || (s.keys.size === r.epochs && r.checkedAt > 0 && Date.now() - r.checkedAt < RECOVERY_RECHECK_MS)) return;
    try {
      const info = await cloud.call<RecoveryInfo>('GET', `/v1/sync/projects/${projectId}/recovery`);
      r.checkedAt = Date.now();
      r.epochs = s.keys.size;
      if (!info.key) {
        Object.assign(r, { fingerprint: null, covered: false, problem: null });
        return;
      }
      const k = info.key;
      r.fingerprint = recoveryFingerprint(k.publicKey);
      // The cloud could offer a key of its own: only one signed by a current owner device of this project is used.
      const signer = s.registry.get(k.signedByDevice);
      if (!signer || signer.revoked || signer.role !== 'OWNER' || !verifyRecoveryKey(info.orgId, k.keyId, k.publicKey, k.signature, signer.signPublicKey)) {
        if (r.problem === null) this.host.log.warn({ projectId }, 'ignoring a recovery key not signed by a current owner device');
        Object.assign(r, { covered: false, problem: 'The recovery key is not signed by a current owner device; an owner should create a new one' });
        return;
      }
      const missing = [...s.keys.keys()].filter((e) => !info.covered.includes(e));
      if (missing.length) {
        const grants = missing.map((epoch) => {
          const w = wrapKey(k.publicKey, s.keys.get(epoch) as Buffer, recoveryContext(projectId, epoch, k.keyId));
          return signRecoveryGrant(projectId, k.keyId, { epoch, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, me.sign.privateKey);
        });
        await cloud.call('POST', `/v1/sync/projects/${projectId}/recovery-grants`, { keyId: k.keyId, grants });
      }
      Object.assign(r, { covered: true, problem: null });
    } catch (err) {
      r.checkedAt = Date.now();
      if (!isNetwork(err)) this.host.log.warn({ err, projectId }, 'could not update recovery grants');
    }
  }

  private grant(projectId: string, epoch: number, deviceId: string, kxPublicKey: string, key: Buffer, me: DeviceKeys): Grant {
    const w = wrapKey(kxPublicKey, key, keyContext(projectId, epoch, deviceId));
    return signGrant(projectId, epoch, { deviceId, ephemeralPublicKey: w.ephemeralPublicKey, box: w.box.toString('base64url') }, me.sign.privateKey);
  }

  private async newEpoch(cloud: CloudClient, me: DeviceKeys, projectId: string, epoch: number, eligible: RegistryDevice[]): Promise<void> {
    const s = this.st(projectId);
    if (!eligible.some((d) => d.deviceId === me.deviceId)) return;
    const key = randomKey();
    const grants = eligible.map((d) => this.grant(projectId, epoch, d.deviceId, d.kxPublicKey, key, me));
    try {
      await cloud.call('POST', `/v1/sync/projects/${projectId}/keys`, { epoch, grants });
    } catch (err) {
      // Another device created this epoch first: its key arrives as a grant on the next round.
      if (err instanceof DevSyncError && err.code === 'conflict') return;
      throw err;
    }
    s.keys.set(epoch, key);
    s.epoch = epoch;
    this.host.log.info({ projectId, epoch }, 'created a new project key');
    // Events not yet accepted were encrypted with the old key; they are rebuilt with the new one.
    this.host.store(projectId).clearWires();
  }

  // ── Push ──────────────────────────────────────────────────────────────────────────────

  private async push(cloud: CloudClient, me: DeviceKeys, project: { projectId: string; orgId: string }, force: boolean): Promise<void> {
    const { projectId } = project;
    const s = this.st(projectId);
    const store = this.host.store(projectId);
    if (force) store.retryNow();
    const principal = this.host.principal();
    for (let round = 0; round < 50; round++) {
      const epoch = s.epoch;
      const key = epoch === null ? undefined : s.keys.get(epoch);
      if (epoch === null || !key || !principal) return; // no key yet: events wait in the outbox
      const entries = store.pending(PUSH_MAX_EVENTS * 2, '9999-12-31T23:59:59.999Z');
      if (entries.length === 0) return;
      let prev = store.state().pushedHash;
      const batch: Array<{ wire: Wire; hash: string; deviceSeq: number }> = [];
      let bytes = 0;
      for (const entry of entries) {
        const e = entry.event;
        const action = eventAction(e.type);
        if (!action || !authorize(principal, action, { projectId }, { developersCanApprove: this.host.developersCanApprove(projectId) }).allowed) {
          // Not this role's to share (for example a VIEWER's own session records): it stays on this machine.
          store.unshared(e.eventId, action ? `role does not allow ${action}` : 'local-only event type');
          continue;
        }
        let wire: Wire | null = null;
        if (entry.wire) {
          const parsed = Wire.safeParse(JSON.parse(entry.wire));
          if (parsed.success && parsed.data.header.key_epoch === epoch && parsed.data.header.prev_hash === prev) wire = parsed.data;
        }
        if (!wire) {
          const header: WireHeader = {
            v: 1, event_id: e.eventId, org_id: project.orgId, project_id: projectId, device_id: me.deviceId, author_user_id: e.authorUserId,
            ...(e.agentId ? { agent_id: e.agentId } : {}), ...(e.sessionId ? { session_id: e.sessionId } : {}),
            type: e.type, source: e.source as WireHeader['source'], actor_type: e.actorType as WireHeader['actor_type'],
            device_seq: e.deviceSeq, lamport: e.lamport, prev_hash: prev, created_at: e.createdAt, key_epoch: epoch,
          };
          wire = sealEvent(header, e.payload, key, me.sign.privateKey);
          store.setWire(e.eventId, JSON.stringify(wire), wireHash(wire));
        }
        const size = wireSize(wire);
        if (batch.length >= PUSH_MAX_EVENTS || bytes + size > PUSH_MAX_BYTES - 16 * 1024) break;
        const hash = wireHash(wire);
        batch.push({ wire, hash, deviceSeq: e.deviceSeq });
        bytes += size;
        prev = hash;
      }
      if (batch.length === 0) continue;
      const r = await cloud.call<PushResponse>('POST', `/v1/sync/projects/${projectId}/events`, { events: batch.map((b) => b.wire) });
      for (const a of r.acks) {
        const b = batch.find((x) => x.wire.header.event_id === a.eventId);
        if (b) store.acked(a.eventId, a.serverSeq, b.hash, b.deviceSeq);
      }
      if (!r.error) continue;
      const err = r.error;
      switch (err.code) {
        case 'stale_epoch':
        case 'no_key':
          // The key changed: fetch it, rebuild every pending event with it.
          store.clearWires();
          await this.manageKeys(cloud, me, projectId);
          continue;
        case 'gap':
        case 'conflict':
          // This device's chain in the cloud isn't where we thought (a lost acknowledgement, a restored machine):
          // continue from the cloud's head. An event already there comes back on pull and is matched by id.
          if (err.code === 'conflict') store.unshared(err.eventId, 'already shared under this id');
          store.clearWires();
          store.setPushed(err.lastSeq ?? 0, err.lastHash ?? null);
          continue;
        case 'forbidden':
          await this.host.refreshMemberships();
          throw new DevSyncError('forbidden', err.message);
        case 'limit_reached': {
          // The organization's plan is full for now: keep everything not yet accepted, try again later.
          const held = batch.map((b) => b.wire.header.event_id).filter((id) => !r.acks.some((x) => x.eventId === id));
          store.retryLater(held, err.message);
          throw new DevSyncError('limit_reached', err.message);
        }
        default:
          store.unshared(err.eventId, `refused by the cloud: ${err.message}`);
          continue;
      }
    }
  }

  // ── Pull ──────────────────────────────────────────────────────────────────────────────

  private async pull(cloud: CloudClient, me: DeviceKeys, projectId: string): Promise<string[]> {
    const s = this.st(projectId);
    const store = this.host.store(projectId);
    const applied: string[] = [];
    for (let page = 0; page < 200; page++) {
      const after = store.state().lastPulledSeq;
      const r = await cloud.call<{ events: Array<{ serverSeq: number; wire: unknown }>; head: number }>('GET', `/v1/sync/projects/${projectId}/events?after=${after}&limit=${PULL_MAX_EVENTS}`);
      const events = [...r.events].sort((a, b) => a.serverSeq - b.serverSeq);
      let expected = after + 1;
      try {
        for (const item of events) {
          if (item.serverSeq < expected) continue; // a duplicate
          if (item.serverSeq !== expected) throw new Stall(`missing server_seq ${expected}`);
          this.receive(projectId, me, store, item.serverSeq, item.wire, applied);
          expected = item.serverSeq + 1;
        }
      } catch (err) {
        if (!(err instanceof Stall)) throw err;
        s.lastError = `Pull stopped at ${expected}: ${err.message}`;
        this.host.log.warn({ projectId, serverSeq: expected, reason: err.message }, 'sync pull stopped');
        return applied;
      }
      if (s.lastError?.startsWith('Pull stopped')) s.lastError = null;
      if (r.events.length < PULL_MAX_EVENTS || store.state().lastPulledSeq >= r.head) return applied;
    }
    return applied;
  }

  /** Check and store one event. Throws Stall when it can't be applied now; records and skips what is authentic but unusable. */
  private receive(projectId: string, me: DeviceKeys, store: SyncStore, serverSeq: number, raw: unknown, applied: string[]): void {
    const parsed = Wire.safeParse(raw);
    if (!parsed.success) throw new Stall('malformed event');
    const w = parsed.data;
    const h = w.header;
    if (h.project_id !== projectId) throw new Stall('event of another project');
    if (h.device_id === me.deviceId) {
      // Our own event: it is already here (its acknowledgement may have been lost); record its place in the order.
      if (store.hasEvent(h.event_id)) store.confirmOwn(h.event_id, serverSeq);
      else store.reject(h.event_id, serverSeq, h.device_id, 'own event not on this machine');
      store.setPulled(serverSeq);
      return;
    }
    if (store.hasEvent(h.event_id)) {
      store.setPulled(serverSeq);
      return;
    }
    const s = this.st(projectId);
    const device = s.registry.get(h.device_id);
    if (!device) throw new Stall(`unknown device ${h.device_id.slice(0, 8)}`);
    if (device.userId !== h.author_user_id) throw new Stall('author is not the device owner');
    if (!verifyWire(w, device.signPublicKey)) throw new Stall('bad signature');
    const chain = store.chain(h.device_id);
    const hash = wireHash(w);
    if (chain ? h.device_seq <= chain.lastSeq || h.prev_hash !== chain.lastHash : h.prev_hash !== null) throw new Stall(`chain broken for device ${h.device_id.slice(0, 8)}`);
    const key = s.keys.get(h.key_epoch);
    if (!key) throw new Stall(`no key for epoch ${h.key_epoch} yet`);
    let payload: unknown;
    try {
      payload = openEvent(w, key);
    } catch {
      // Signed by the device but not readable with the key it names: keep the chain, record the refusal.
      store.insertSkipped(h.event_id, serverSeq, h.device_id, h.author_user_id, h.device_seq, hash, 'could not decrypt');
      return;
    }
    try {
      store.insertRemote({
        eventId: h.event_id, serverSeq, deviceId: h.device_id, deviceSeq: h.device_seq, lamport: h.lamport, authorUserId: h.author_user_id,
        agentId: h.agent_id ?? null, sessionId: h.session_id ?? null, type: h.type, source: h.source, actorType: h.actor_type, payload,
        wireHash: hash, prevHash: h.prev_hash, createdAt: h.created_at,
      });
      applied.push(h.event_id);
    } catch (err) {
      if (!(err instanceof DevSyncError && err.code === 'invalid_input')) throw err;
      // An event type or shape this version doesn't know: authentic, so the chain moves on; recorded, not applied.
      store.insertSkipped(h.event_id, serverSeq, h.device_id, h.author_user_id, h.device_seq, hash, err.message);
    }
  }

  // ── Real time ─────────────────────────────────────────────────────────────────────────

  /** One stream for all synced projects: "new events" makes that project sync now; "revoked" signs this device out. */
  private ensureStream(projectIds: string[]): void {
    const cloud = this.host.cloud();
    const keyStr = projectIds.slice().sort().join(',');
    if (!cloud || keyStr === '') {
      this.stream?.abort();
      this.stream = null;
      this.streamKey = '';
      return;
    }
    if (this.stream && this.streamKey === keyStr) return;
    this.stream?.abort();
    const ctl = new AbortController();
    this.stream = ctl;
    this.streamKey = keyStr;
    void cloud.stream(`/v1/sync/stream?projects=${keyStr}`, (event, data) => {
      if (event === 'change') {
        const id = (data as { projectId?: string }).projectId;
        if (id) void this.syncProject(id, { force: true }).catch(() => undefined);
      } else if (event === 'revoked') {
        // Make the client find out (the refresh fails and the daemon signs out and locks its projects).
        void this.host.refreshMemberships().catch(() => undefined);
      } else if (event === 'removed') {
        void this.host.refreshMemberships().catch(() => undefined);
      }
    }, ctl.signal).catch(() => undefined).finally(() => {
      if (this.stream === ctl) {
        this.stream = null;
        this.streamKey = '';
      }
    });
  }
}
