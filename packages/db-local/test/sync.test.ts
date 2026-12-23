import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { ActivityStore, ALL_PROJECTIONS, EventStore, ProjectionRunner, SyncStore, openProjectDb, type RemoteEvent } from '@devsync/db-local';
import { tempDir } from './helpers.js';

function setup() {
  const projectId = uuidv7();
  const db = openProjectDb(join(tempDir(), 'p.db'), projectId, { create: true });
  return { db, projectId, events: new EventStore(db, 'device-1'), sync: new SyncStore(db), runner: new ProjectionRunner(db, ALL_PROJECTIONS) };
}

let seq = 0;
function remote(over: Partial<RemoteEvent> & Pick<RemoteEvent, 'type' | 'payload'>): RemoteEvent {
  seq++;
  return {
    eventId: uuidv7(), serverSeq: seq, deviceId: 'device-2', deviceSeq: seq, lamport: 100 + seq, authorUserId: 'user-2', agentId: null, sessionId: null,
    source: 'hook', actorType: 'agent', wireHash: seq.toString(16).padStart(64, '0'), prevHash: null, createdAt: new Date().toISOString(), ...over,
  };
}

describe('SyncStore', () => {
  it('queues local events in device order and forgets them once acknowledged', () => {
    const { events, sync } = setup();
    const a = events.append({ type: 'project.registered@1', payload: { name: 'A' }, source: 'system', actorType: 'human', authorUserId: 'user-1' });
    const b = events.append({ type: 'project.registered@1', payload: { name: 'B' }, source: 'system', actorType: 'human', authorUserId: 'user-1' });
    expect(sync.pending(10).map((p) => p.event.eventId)).toEqual([a.eventId, b.eventId]);
    sync.acked(a.eventId, 1, 'h'.repeat(64), a.deviceSeq);
    expect(sync.pendingCount()).toBe(1);
    expect(sync.state()).toMatchObject({ pushedSeq: a.deviceSeq, pushedHash: 'h'.repeat(64) });
    sync.retryLater([b.eventId], 'offline');
    expect(sync.pending(10)).toHaveLength(0);
    sync.retryNow();
    expect(sync.pending(10)).toHaveLength(1);
  });

  it('stores a remote event redacted, advances its chain, Lamport time and checkpoint, and refuses invalid payloads', () => {
    const { events, sync } = setup();
    const e = remote({ type: 'decision.proposed@1', payload: { decision_id: uuidv7(), title: 'Deploy key', description: 'use token ghp_abcdefghijklmnopqrstuvwxyz0123456789 for CI', reason: null, related_files: [] } });
    sync.insertRemote(e);
    expect(sync.hasEvent(e.eventId)).toBe(true);
    expect(JSON.stringify(events.list())).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(sync.chain('device-2')).toEqual({ userId: 'user-2', lastSeq: e.deviceSeq, lastHash: e.wireHash });
    expect(sync.state().lastPulledSeq).toBe(e.serverSeq);
    const next = events.append({ type: 'project.registered@1', payload: { name: 'A' }, source: 'system', actorType: 'human', authorUserId: 'user-1' });
    expect(next.lamport).toBeGreaterThan(e.lamport);
    expect(() => sync.insertRemote(remote({ type: 'tool.failed@1', payload: { nope: 1 } }))).toThrow(/Invalid event/);
  });

  it('records skipped events and moves the chain past them', () => {
    const { sync } = setup();
    sync.insertSkipped(uuidv7(), 42, 'device-3', 'user-3', 7, 'a'.repeat(64), 'undecryptable');
    expect(sync.rejects()).toMatchObject([{ serverSeq: 42, deviceId: 'device-3', reason: 'undecryptable' }]);
    expect(sync.chain('device-3')).toMatchObject({ lastSeq: 7 });
    expect(sync.state().lastPulledSeq).toBe(42);
  });
});

describe('remote sessions projection', () => {
  it('turns a teammate\'s session events into a live session, kept up to date and ended', () => {
    const { db, projectId, sync, runner } = setup();
    const agentId = uuidv7();
    const sessionId = uuidv7();
    sync.insertRemote(remote({ type: 'session.started@2', agentId, sessionId, payload: { claude_session_id: 'c1', source: 'startup', agent_label: 'bob/claude-1', branch: 'main', model: null } }));
    runner.catchUp();
    const activity = new ActivityStore(db);
    const live = activity.liveSessions(3600_000);
    expect(live).toMatchObject([{ id: sessionId, agentLabel: 'bob/claude-1', userId: 'user-2', claudeSessionId: null }]);

    sync.insertRemote(remote({ type: 'session.ended@1', agentId, sessionId, payload: { claude_session_id: 'c1' } }));
    runner.catchUp();
    expect(activity.liveSessions(3600_000)).toHaveLength(0);

    // A rebuild gives the same rows; local sessions are left alone.
    runner.rebuild('remote_sessions');
    expect(activity.session(sessionId)?.status).toBe('completed');
    expect(projectId).toBeTruthy();
  });

  it('the same person on another machine with the same label gets a distinct label', () => {
    const { db, sync, runner } = setup();
    const activity = new ActivityStore(db);
    const local = activity.createAgent({ userId: 'user-2', deviceId: 'device-1', handle: 'bob', kind: 'claude' });
    sync.insertRemote(remote({ type: 'session.started@2', agentId: uuidv7(), sessionId: uuidv7(), payload: { claude_session_id: 'c2', source: 'startup', agent_label: local.label, branch: null, model: null } }));
    runner.catchUp();
    const labels = activity.liveSessions(3600_000).map((s) => s.agentLabel);
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatch(new RegExp(`^${local.label}@[0-9a-z]{4}$`));
  });
});
