import { EventEmitter } from 'node:events';
import type { Logger } from '@devsync/core';
import type { SqlDatabase } from '@devsync/db-cloud';

const CHANNEL = 'devsync_sync';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Tells open real-time streams that a project has new events (§13.3).
 * - single instance: in process.
 * - several instances (Phase 10): through PostgreSQL NOTIFY/LISTEN, so a push to any instance reaches streams on all
 *   of them. A lost notification only delays a device: daemons also sync on a timer.
 */
export class SyncHub {
  private readonly emitter = new EventEmitter();
  private readonly closers = new Set<() => void>();
  private stopListening: (() => Promise<void>) | null = null;
  private closing = false;

  constructor(private readonly shared: { db: SqlDatabase; log: Logger } | null = null) {
    this.emitter.setMaxListeners(0);
  }

  /** Start receiving other instances' notices (several-instance mode only). */
  async start(): Promise<void> {
    if (!this.shared || this.stopListening) return;
    this.stopListening = await this.shared.db.listen(CHANNEL, (payload) => {
      const [projectId, seq] = payload.split(':');
      const n = Number(seq);
      if (projectId && UUID.test(projectId) && Number.isSafeInteger(n)) this.emitter.emit('published', projectId, n);
    });
  }

  published(projectId: string, serverSeq: number): void {
    if (!this.shared) {
      this.emitter.emit('published', projectId, serverSeq);
      return;
    }
    const { db, log } = this.shared;
    // Delivered to every listening instance, this one included.
    void db.query('SELECT pg_notify($1, $2)', [CHANNEL, `${projectId}:${serverSeq}`]).catch((err: unknown) => log.warn({ err }, 'sync notice not sent'));
  }

  subscribe(fn: (projectId: string, serverSeq: number) => void): () => void {
    this.emitter.on('published', fn);
    return () => this.emitter.off('published', fn);
  }

  /** Streams register a closer so the cloud can end them when it shuts down. */
  track(close: () => void): () => void {
    // A stream still checking access when shutdown began would otherwise stay open and hold the server up.
    if (this.closing) {
      queueMicrotask(close);
      return () => undefined;
    }
    this.closers.add(close);
    return () => this.closers.delete(close);
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    for (const c of [...this.closers]) c();
    this.closers.clear();
    await this.stopListening?.();
    this.stopListening = null;
  }
}
