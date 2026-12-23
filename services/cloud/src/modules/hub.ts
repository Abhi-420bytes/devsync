import { EventEmitter } from 'node:events';

/**
 * Tells open real-time streams that a project has new events. In-process only: a single cloud instance (§13.3).
 * Several instances would share this through PostgreSQL LISTEN/NOTIFY (Phase 10).
 */
export class SyncHub {
  private readonly emitter = new EventEmitter();
  private readonly closers = new Set<() => void>();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  published(projectId: string, serverSeq: number): void {
    this.emitter.emit('published', projectId, serverSeq);
  }

  subscribe(fn: (projectId: string, serverSeq: number) => void): () => void {
    this.emitter.on('published', fn);
    return () => this.emitter.off('published', fn);
  }

  /** Streams register a closer so the cloud can end them when it shuts down. */
  track(close: () => void): () => void {
    this.closers.add(close);
    return () => this.closers.delete(close);
  }

  closeAll(): void {
    for (const c of [...this.closers]) c();
    this.closers.clear();
  }
}
