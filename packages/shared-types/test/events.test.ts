import { describe, expect, it } from 'vitest';
import { AppendEventParams, latestVersion, parseEventPayload, upcast } from '@devsync/shared-types';

describe('event registry', () => {
  it('accepts a valid payload and rejects unknown types and fields', () => {
    expect(parseEventPayload('project.registered@1', { name: 'Acme' }).ok).toBe(true);
    expect(parseEventPayload('nope@1', {}).ok).toBe(false);
    expect(parseEventPayload('project.registered@1', { name: 'Acme', extra: 1 }).ok).toBe(false);
  });

  it.each(['/etc/passwd', '../secret', 'a/../../b', 'C:\\x'])('rejects unsafe path %s', (path) => {
    expect(parseEventPayload('file.changed@1', { path, change_type: 'modified', lines_added: 1, lines_removed: 0 }).ok).toBe(false);
  });

  it('upcasts old versions to the latest', () => {
    expect(latestVersion('file.changed@1')).toBe('file.changed@2');
    const r = upcast('file.changed@1', { path: 'a.ts', change_type: 'added', lines_added: 3, lines_removed: 0 });
    expect(r.type).toBe('file.changed@2');
    expect(parseEventPayload(r.type, r.payload).ok).toBe(true);
    expect(upcast('project.registered@1', { name: 'x' }).type).toBe('project.registered@1');
  });

  it('never accepts identity fields in RPC input', () => {
    const base = { projectId: '0190a8c4-7c2e-7a3b-8c4d-1234567890ab', type: 'x', payload: {}, source: 'mcp', actorType: 'agent' };
    expect(AppendEventParams.safeParse(base).success).toBe(true);
    expect(AppendEventParams.safeParse({ ...base, authorUserId: 'someone' }).success).toBe(false);
  });
});
