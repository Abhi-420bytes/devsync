import { canonicalJson } from '@devsync/core';
import { verify } from '@devsync/crypto';
import { KnowledgeStore, type Db, type Projection, type ProjectionEvent } from '@devsync/db-local';
import { assignTrust, detectDirectives, type DetectorMode } from '@devsync/memory-engine';
import type { EventPayload } from '@devsync/shared-types';
import { updateFlags, updateSearchText } from '../collab/projection.js';

/**
 * Events → memories, tasks and decisions (§11.1, §11.5). Trust is decided here from where an event came
 * from and what DevSync verified, never from the event's text:
 * - `fact.verified` and `task.verification` count only when emitted by DevSync itself (source system, actor system).
 * - `decision.decided` counts only from a person, signed by a device key this machine trusts, over the exact proposal text.
 * - Everything else an agent or person writes is UNVERIFIED, or UNTRUSTED when the detector flags it.
 */

/** The bytes a person signs to approve or reject a decision: bound to the project, the decision and its exact text. */
export function decisionMessage(projectId: string, d: { id: string; title: string; description: string; reason: string | null; relatedFiles: string[] }, verdict: 'approved' | 'rejected'): Buffer {
  return Buffer.from(
    canonicalJson({
      v: 1, purpose: 'devsync-decision', project_id: projectId, decision_id: d.id, verdict,
      proposal: { title: d.title, description: d.description, reason: d.reason, related_files: d.relatedFiles },
    }),
  );
}

const fromDevSync = (e: ProjectionEvent) => e.source === 'system' && e.actorType === 'system';
const flagsOf = (mode: DetectorMode, ...texts: Array<string | null | undefined>) => detectDirectives(texts.filter(Boolean).join('\n'), mode);
const stores = new WeakMap<Db, KnowledgeStore>();
const store = (db: Db) => {
  let s = stores.get(db);
  if (!s) {
    s = new KnowledgeStore(db);
    stores.set(db, s);
  }
  return s;
};

function apply(db: Db, e: ProjectionEvent): void {
  const k = store(db);
  const base = { authorUserId: e.authorUserId, authorAgentId: e.agentId, sourceEventId: e.eventId, at: e.createdAt };
  switch (e.type) {
    case 'fact.verified@1': {
      // Only DevSync's verifier may state a fact; anything else could displace a TRUSTED fact, so it is ignored.
      if (!fromDevSync(e)) return;
      const p = e.payload as EventPayload<'fact.verified@1'>;
      const trust = assignTrust({ origin: 'verifier', flagged: false, evidence: true });
      const prev = k.current(p.subject_key);
      const id = k.insertMemory({
        ...base, category: 'project', kind: 'fact', subjectKey: p.subject_key, title: p.title, body: p.body, trust,
        verification: trust === 'TRUSTED' ? 'verified' : 'unverified', relatedFiles: [p.path], evidenceCommit: p.commit, attestedByDevice: e.deviceId,
        sources: [{ type: 'file', ref: `${p.path}@${p.commit}` }, { type: 'blob_sha256', ref: p.blob_sha256 }],
      });
      if (prev) k.supersede(p.subject_key, id);
      return;
    }
    case 'fact.invalidated@1': {
      if (!fromDevSync(e)) return;
      k.setVerification((e.payload as EventPayload<'fact.invalidated@1'>).subject_key, 'stale');
      return;
    }
    case 'task.started@2': {
      const p = e.payload as EventPayload<'task.started@2'>;
      k.startTask({ id: p.task_id, title: p.title, description: p.description, files: p.files, userId: e.authorUserId, agentId: e.agentId, sessionId: e.sessionId, at: e.createdAt, dependsOn: p.depends_on });
      const d = flagsOf('claim', p.title, p.description);
      k.insertMemory({
        ...base, category: 'agent', kind: 'task_started', subjectKey: `task:${p.task_id}`, title: `In progress: ${p.title}`, body: p.description ?? '',
        trust: assignTrust({ origin: e.actorType === 'human' ? 'human' : 'agent', flagged: d.flagged }), verification: 'unverified', flags: d.reasons,
        relatedFiles: p.files, entityRef: p.task_id,
      });
      return;
    }
    case 'task.status_changed@1': {
      const p = e.payload as EventPayload<'task.status_changed@1'>;
      const task = k.task(p.task_id);
      if (!task || task.createdByUserId !== e.authorUserId) return;
      k.updateTask(p.task_id, { status: p.status, note: p.note, at: e.createdAt });
      if (p.status === 'cancelled') k.supersede(`task:${p.task_id}`, `cancelled:${e.eventId}`);
      return;
    }
    case 'task.claimed_done@1': {
      const p = e.payload as EventPayload<'task.claimed_done@1'>;
      const task = k.task(p.task_id);
      if (!task || task.createdByUserId !== e.authorUserId) return;
      k.updateTask(p.task_id, { status: 'claimed_done', claimSummary: p.summary, verifyCommand: p.verify_command, verificationStatus: 'unverified', completedAt: e.createdAt, at: e.createdAt });
      const d = flagsOf('claim', p.summary);
      const id = k.insertMemory({
        ...base, category: 'agent', kind: 'task_claim', subjectKey: `task:${p.task_id}`, title: `Claimed done: ${task.title}`, body: p.summary,
        trust: assignTrust({ origin: e.actorType === 'human' ? 'human' : 'agent', flagged: d.flagged }), verification: 'unverified', flags: d.reasons,
        relatedFiles: task.files, entityRef: p.task_id,
      });
      k.supersede(`task:${p.task_id}`, id);
      return;
    }
    case 'task.verification@1': {
      if (!fromDevSync(e)) return;
      const p = e.payload as EventPayload<'task.verification@1'>;
      const task = k.task(p.task_id);
      if (!task) return;
      const atCommit = p.commit !== null && !p.worktree_dirty;
      if (!p.passed) {
        k.updateTask(p.task_id, { status: 'failed', verificationStatus: 'failed', at: e.createdAt });
        k.setVerification(`task:${p.task_id}`, 'failed');
      } else if (p.method === 'devsync_run' && atCommit) {
        k.updateTask(p.task_id, { status: 'verified', verificationStatus: 'verified', at: e.createdAt });
        k.setVerification(`task:${p.task_id}`, 'verified');
      } else {
        k.updateTask(p.task_id, { verificationStatus: 'passed_uncommitted', at: e.createdAt });
      }
      // The check itself is a fact DevSync observed. It is TRUSTED only when tied to a commit with a clean tree.
      const trust = assignTrust({ origin: 'verifier', flagged: false, evidence: p.method === 'observed_failure' ? p.evidence_event_id !== null : atCommit });
      const subject = `verification:${p.task_id}`;
      const id = k.insertMemory({
        ...base, category: 'development', kind: 'verification', subjectKey: subject,
        title: `${p.passed ? 'Verified' : 'Verification failed'}: ${task.title}`,
        body: `\`${p.command}\` ${p.passed ? 'passed' : 'failed'}${p.commit ? ` @${p.commit.slice(0, 10)}` : ''}${p.worktree_dirty ? ' with uncommitted changes' : ''}` +
          `${p.method === 'observed_failure' ? ' (a test run recorded after the claim)' : ' (run by DevSync)'}.`,
        trust, verification: p.passed ? (atCommit ? 'verified' : 'unverified') : 'failed', relatedFiles: task.files, entityRef: p.task_id,
        evidenceCommit: p.commit, attestedByDevice: e.deviceId,
      });
      k.supersede(subject, id);
      return;
    }
    case 'decision.proposed@1': {
      const p = e.payload as EventPayload<'decision.proposed@1'>;
      k.proposeDecision({ id: p.decision_id, title: p.title, description: p.description, reason: p.reason, relatedFiles: p.related_files, userId: e.authorUserId, agentId: e.agentId, at: e.createdAt });
      const d = flagsOf('claim', p.title, p.description, p.reason);
      k.insertMemory({
        ...base, category: 'decision', kind: 'proposal', subjectKey: `decision:${p.decision_id}`, title: `Proposed: ${p.title}`, body: [p.description, p.reason].filter(Boolean).join(' Reason: '),
        trust: assignTrust({ origin: e.actorType === 'human' ? 'human' : 'agent', flagged: d.flagged }), verification: 'unverified', flags: d.reasons,
        relatedFiles: p.related_files, entityRef: p.decision_id,
      });
      return;
    }
    case 'decision.decided@1': {
      const p = e.payload as EventPayload<'decision.decided@1'>;
      const decision = k.decision(p.decision_id);
      if (!decision || decision.status !== 'proposed' || e.actorType !== 'human') return;
      const key = k.deviceKey(e.deviceId);
      const valid = key !== null && key.publicKey === p.signer_public_key && key.userId === e.authorUserId &&
        verify(key.publicKey, decisionMessage(e.projectId, decision, p.verdict), Buffer.from(p.signature, 'base64url'));
      if (!valid) return;
      k.decide(p.decision_id, { status: p.verdict, userId: e.authorUserId, deviceId: e.deviceId, signature: p.signature, at: e.createdAt });
      const subject = `decision:${p.decision_id}`;
      if (p.verdict === 'rejected') {
        k.supersede(subject, `rejected:${e.eventId}`);
        return;
      }
      // A person approved this exact text, so rules and preferences in it are the team's decision; control and
      // injection patterns are still refused (history mode, §20.5).
      const d = flagsOf('history', decision.title, decision.description, decision.reason);
      const id = k.insertMemory({
        ...base, authorAgentId: decision.authorAgentId, category: 'decision', kind: 'approved', subjectKey: subject, title: decision.title,
        body: [decision.description, decision.reason].filter(Boolean).join(' Reason: '),
        trust: assignTrust({ origin: 'signed_approval', flagged: d.flagged, validApproval: true }), verification: 'verified', flags: d.reasons,
        relatedFiles: decision.relatedFiles, entityRef: decision.id, attestedByDevice: e.deviceId,
      });
      k.supersede(subject, id);
      return;
    }
    case 'update.published@1': {
      // Indexed as a historical memory so retrieval finds it (§20.4). Only a person publishes; UNVERIFIED, since
      // it describes past work in their words. Flagged items are left out of the searchable text.
      if (e.actorType !== 'human') return;
      const p = e.payload as EventPayload<'update.published@1'>;
      const subject = `update:${p.update_id}`;
      if (k.current(subject)) return;
      const flags = updateFlags(p);
      k.insertMemory({
        ...base, authorAgentId: null, category: 'historical', kind: 'work_update', subjectKey: subject,
        title: flags.some((f) => f.item === 'headline') ? 'Work Update' : p.headline, body: updateSearchText(p, flags),
        trust: assignTrust({ origin: 'human', flagged: false }), verification: 'unverified', flags: [...new Set(flags.flatMap((f) => f.reasons))],
        relatedFiles: p.summary.files.map((f) => f.path).slice(0, 100), entityRef: p.update_id,
      });
      return;
    }
    case 'update.retracted@1': {
      const p = e.payload as EventPayload<'update.retracted@1'>;
      const m = k.current(`update:${p.update_id}`);
      if (m && m.authorUserId === e.authorUserId) k.supersede(`update:${p.update_id}`, `retracted:${e.eventId}`);
      return;
    }
    default:
      return;
  }
}

export const knowledgeProjection: Projection = {
  name: 'knowledge',
  version: 2,
  types: [
    'fact.verified@1', 'fact.invalidated@1', 'task.started@2', 'task.status_changed@1', 'task.claimed_done@1', 'task.verification@1',
    'decision.proposed@1', 'decision.decided@1', 'update.published@1', 'update.retracted@1',
  ],
  reset: (db) => store(db).reset(),
  apply,
};
