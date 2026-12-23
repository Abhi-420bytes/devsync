import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@devsync/core';
import { ActivityStore, EventStore, ProjectionRunner, fileChangesProjection, openProjectDb, queryFileChanges, turnsProjection } from '@devsync/db-local';
import { tempDir } from './helpers.js';

const USER = 'user-1';
function setup() {
  const projectId = uuidv7();
  const db = openProjectDb(join(tempDir(), 'p.db'), projectId, { create: true });
  return { db, projectId, store: new EventStore(db, 'device-1') };
}
const change = (path: string, extra: object = {}) => ({
  type: 'file.changed@2',
  payload: { path, change_type: 'modified', before_hash: null, after_hash: null, lines_added: 2, lines_removed: 1, symbols: [], branch: 'main', ...extra },
  source: 'hook' as const,
  actorType: 'agent' as const,
  authorUserId: USER,
});

describe('EventStore', () => {
  it('assigns contiguous device sequence, Lamport time and a hash chain', () => {
    const { store } = setup();
    const a = store.append(change('a.ts'));
    const b = store.append(change('b.ts'));
    expect([a.deviceSeq, b.deviceSeq]).toEqual([1, 2]);
    expect(b.lamport).toBeGreaterThan(a.lamport);
    expect(a.prevHash).toBeNull();
    expect(b.prevHash).toBe(a.hash);
    expect(store.list().map((e) => e.eventId)).toEqual([a.eventId, b.eventId]);
    expect(store.list(a.localSeq).map((e) => e.eventId)).toEqual([b.eventId]);
    expect(store.verifyChain()).toBeNull();
  });

  it('queues every local event in the outbox for sync', () => {
    const { db, store } = setup();
    const e = store.append(change('a.ts'));
    expect(db.prepare('SELECT event_id FROM outbox').all()).toEqual([{ event_id: e.eventId }]);
  });

  it('rejects invalid payloads and unknown types', () => {
    const { store } = setup();
    expect(() => store.append({ ...change('a.ts'), type: 'made.up@1' })).toThrow(/unknown event type/);
    expect(() => store.append(change('../../etc/passwd'))).toThrow(/Invalid event/);
  });

  it('redacts secrets before storing', () => {
    const { db, store } = setup();
    store.append({ type: 'session.ended@1', payload: { claude_session_id: 's1', reason: 'AKIAIOSFODNN7EXAMPLE' }, source: 'hook', actorType: 'system', authorUserId: USER });
    const raw = db.prepare<[], { payload: string }>('SELECT payload FROM events').get()!.payload;
    expect(raw).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(raw).toContain('[REDACTED:aws_access_key:');
  });

  it('is idempotent for a repeated event id', () => {
    const { store } = setup();
    const id = uuidv7();
    const first = store.append({ ...change('a.ts'), eventId: id });
    const again = store.append({ ...change('a.ts'), eventId: id });
    expect(again.localSeq).toBe(first.localSeq);
    expect(store.list()).toHaveLength(1);
    expect(() => store.append({ ...change('a.ts'), eventId: id, authorUserId: 'someone-else' })).toThrow(/already exists/);
  });

  it('is append-only: no edits or deletes, except setting server_seq once', () => {
    const { db, store } = setup();
    const e = store.append(change('a.ts'));
    expect(() => db.prepare("UPDATE events SET payload = '{}' WHERE event_id = ?").run(e.eventId)).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
    db.prepare('UPDATE events SET server_seq = 7 WHERE event_id = ?').run(e.eventId);
    expect(() => db.prepare('UPDATE events SET server_seq = 8 WHERE event_id = ?').run(e.eventId)).toThrow(/append-only/);
  });

  it('detects tampering made by bypassing the triggers', () => {
    const { db, store } = setup();
    store.append(change('a.ts'));
    const target = store.append(change('b.ts'));
    store.append(change('c.ts'));
    db.exec('DROP TRIGGER events_append_only_upd');
    db.prepare(`UPDATE events SET payload = json_set(payload, '$.lines_added', 999) WHERE event_id = ?`).run(target.eventId);
    expect(store.verifyChain()).toEqual({ eventId: target.eventId, reason: 'hash' });
  });
});

describe('projections', () => {
  it('builds file history from the log, upcasting old event versions', () => {
    const { db, store } = setup();
    store.append({ ...change('a.ts'), type: 'file.changed@1', payload: { path: 'a.ts', change_type: 'added', lines_added: 10, lines_removed: 0 } });
    store.append(change('a.ts', { symbols: ['login'] }));
    store.append(change('b.ts'));
    store.append({ type: 'session.started@1', payload: { claude_session_id: 's' }, source: 'hook', actorType: 'agent', authorUserId: USER });
    const runner = new ProjectionRunner(db, [fileChangesProjection]);
    runner.catchUp();
    const hist = queryFileChanges(db, { path: 'a.ts', limit: 10 });
    expect(hist).toHaveLength(2);
    expect(hist.map((h) => h.changeType).sort()).toEqual(['added', 'modified']);
    expect(hist.every((h) => h.authorUserId === USER)).toBe(true);
    expect(queryFileChanges(db, { limit: 10 })).toHaveLength(3);
  });

  it('catches up incrementally and rebuilds to the same result', () => {
    const { db, store } = setup();
    const runner = new ProjectionRunner(db, [fileChangesProjection]);
    store.append(change('a.ts'));
    runner.catchUp();
    store.append(change('b.ts'));
    runner.catchUp();
    runner.catchUp();
    const before = queryFileChanges(db, { limit: 10 }).map((r) => r.eventId).sort();
    expect(before).toHaveLength(2);
    runner.rebuild('file_changes');
    expect(queryFileChanges(db, { limit: 10 }).map((r) => r.eventId).sort()).toEqual(before);
  });

  it('rebuilds automatically when a projection version changes', () => {
    const { db, store } = setup();
    store.append(change('a.ts'));
    new ProjectionRunner(db, [fileChangesProjection]).catchUp();
    db.prepare("INSERT INTO file_changes (id, project_id, event_id, path, change_type, lines_added, lines_removed, actor_type, author_user_id, at) SELECT 'junk', project_id, 'junk', 'x', 'added', 0, 0, 'human', 'u', 'now' FROM sync_state").run();
    new ProjectionRunner(db, [{ ...fileChangesProjection, version: fileChangesProjection.version + 1 }]).catchUp();
    expect(queryFileChanges(db, { limit: 10 }).map((r) => r.path)).toEqual(['a.ts']);
  });
});

describe('shared agent turns (team_turns)', () => {
  const turn = (author: string, extra: object = {}) => ({
    type: 'agent.turn@1',
    payload: {
      claude_session_id: 'S1', agent_label: 'alice/claude-1', asked: 'add rate limiting', result: null, code_removed: false, files: [],
      branch: 'main', started_at: '2026-12-23T10:00:00.000Z', finished: false, ...extra,
    },
    source: 'hook' as const,
    actorType: 'agent' as const,
    authorUserId: author,
  });
  const file = { path: 'src/a.ts', change: 'modified', added: 2, removed: 1, symbols: ['login'] };

  it('the turn\'s finished record completes its start record; a late unfinished copy does not undo it; rebuilds agree', () => {
    const { db, store } = setup();
    const runner = new ProjectionRunner(db, [turnsProjection]);
    const activity = new ActivityStore(db);
    store.append(turn(USER));
    runner.catchUp();
    expect(activity.turns({ limit: 10 })).toMatchObject([{ asked: 'add rate limiting', finished: false, files: [] }]);
    store.append(turn(USER, { result: 'Added a limiter', files: [file], finished: true }));
    store.append(turn(USER, { files: [], finished: false }));
    runner.catchUp();
    const done = activity.turns({ limit: 10 });
    expect(done).toMatchObject([{ result: 'Added a limiter', finished: true, files: [file] }]);
    expect(activity.turns({ path: 'src/a.ts', limit: 10 })).toHaveLength(1);
    expect(activity.turns({ path: 'src/b.ts', limit: 10 })).toHaveLength(0);
    runner.rebuild('team_turns');
    expect(activity.turns({ limit: 10 })).toEqual(done);
  });

  it('one person\'s turn can\'t be overwritten by another, and only agent hook events count', () => {
    const { db, store } = setup();
    const runner = new ProjectionRunner(db, [turnsProjection]);
    const activity = new ActivityStore(db);
    store.append(turn(USER));
    store.append(turn('user-2', { asked: 'something else', result: 'forged', finished: true }));
    store.append({ ...turn('user-3'), actorType: 'human' as const });
    store.append({ ...turn('user-4'), source: 'mcp' as const });
    runner.catchUp();
    const rows = activity.turns({ limit: 10 });
    expect(rows.map((r) => r.authorUserId).sort()).toEqual([USER, 'user-2']);
    expect(rows.find((r) => r.authorUserId === USER)).toMatchObject({ asked: 'add rate limiting', result: null });
    expect(activity.turns({ authorUserIds: ['user-2'], limit: 10 })).toHaveLength(1);
    expect(activity.turns({ authorUserIds: [], limit: 10 })).toHaveLength(0);
  });
});
