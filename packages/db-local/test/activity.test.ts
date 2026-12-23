import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityStore, openProjectDb, type Db } from '@devsync/db-local';

const PROJECT = '01900000-0000-7000-8000-000000000001';
const USER = '01900000-0000-7000-8000-0000000000aa';
let dir: string;
let db: Db;
let a: ActivityStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsa-'));
  db = openProjectDb(join(dir, 'p.db'), PROJECT, { create: true });
  a = new ActivityStore(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('agents and sessions', () => {
  it('allocates readable, unique labels per developer and for subagents', () => {
    const one = a.createAgent({ userId: USER, deviceId: 'd', handle: 'Alice.Chen', kind: 'claude' });
    const two = a.createAgent({ userId: USER, deviceId: 'd', handle: 'alice.chen', kind: 'claude' });
    const sub = a.createAgent({ userId: USER, deviceId: 'd', handle: 'x', kind: 'subagent', parent: one, claudeAgentId: 'ag', agentType: 'Code Reviewer' });
    expect([one.label, two.label, sub.label]).toEqual(['alice.chen/claude-1', 'alice.chen/claude-2', 'alice.chen/claude-1/code-reviewer-1']);
    expect(a.subagent(one.id, 'ag')?.id).toBe(sub.id);
  });

  it('finds live sessions by Claude session id and pid, and expires silent ones', () => {
    const agent = a.createAgent({ userId: USER, deviceId: 'd', handle: 'alice', kind: 'claude' });
    const s = a.createSession({ agentId: agent.id, claudeSessionId: 'S', branch: 'main', cwd: '/r', claudePid: 99, machineId: 'd' });
    expect(a.sessionByClaudeId('S')?.id).toBe(s.id);
    expect(a.sessionByPid(99)?.agentLabel).toBe('alice/claude-1');
    expect(a.liveSessions(60_000)).toHaveLength(1);
    expect(a.expireSilent(1000, new Date(Date.now() + 5000))).toBe(1);
    expect(a.sessionByPid(99)).toBeNull();
    expect(a.session(s.id)?.status).toBe('disconnected');
  });
});

describe('local prompts', () => {
  it('purges prompts and their outcomes past retention, keeping newer ones', () => {
    const agent = a.createAgent({ userId: USER, deviceId: 'd', handle: 'alice', kind: 'claude' });
    const s = a.createSession({ agentId: agent.id, claudeSessionId: 'S', branch: null, cwd: '/r', claudePid: null, machineId: 'd' });
    const old = a.addPrompt({ sessionId: s.id, text: 'old', retainedUntil: '2000-01-01T00:00:00.000Z' });
    a.addOutcome({ sessionId: s.id, promptId: old, text: 'old outcome' });
    const fresh = a.addPrompt({ sessionId: s.id, text: 'new', retainedUntil: '2999-01-01T00:00:00.000Z' });
    a.addOutcome({ sessionId: s.id, promptId: fresh, text: 'new outcome' });
    expect(a.purgeExpired()).toBe(1);
    expect(a.prompts(s.id).map((p) => p.text)).toEqual(['new']);
    expect(a.outcomes(s.id).map((o) => o.text)).toEqual(['new outcome']);
    expect(a.latestPromptId(s.id)).toBe(fresh);
  });
});
