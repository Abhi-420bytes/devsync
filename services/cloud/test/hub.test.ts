import { describe, expect, it } from 'vitest';
import { SyncHub } from '../src/modules/hub.js';

describe('sync hub shutdown', () => {
  it('a stream that registers after shutdown began is ended at once (it would otherwise hold the server open)', async () => {
    const hub = new SyncHub();
    let early = 0;
    hub.track(() => { early += 1; });
    await hub.closeAll();
    expect(early).toBe(1);
    let late = 0;
    hub.track(() => { late += 1; });
    await new Promise((r) => queueMicrotask(() => r(undefined)));
    expect(late).toBe(1);
  });
});
