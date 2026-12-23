import { connect, type Socket } from 'node:net';
import { DevSyncError } from '@devsync/core';
import type { ProjectSummary, StoredEvent } from '@devsync/shared-types';
import { fromRpcError, type RpcResponse } from './protocol.js';

/** Client for the daemon socket, used by the CLI, hooks, MCP server and VS Code extension. */
export class DaemonClient {
  private nextId = 1;
  private buf = '';
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.onData(chunk));
    socket.on('close', () => {
      for (const p of this.pending.values()) p.reject(new DevSyncError('unavailable', 'Daemon connection closed'));
      this.pending.clear();
    });
    socket.on('error', () => undefined);
  }

  static connect(socketPath: string): Promise<DaemonClient> {
    return new Promise((resolve, reject) => {
      const s = connect(socketPath);
      s.once('connect', () => resolve(new DaemonClient(s)));
      s.once('error', () => reject(new DevSyncError('unavailable', 'DevSync daemon is not running')));
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      const msg = JSON.parse(line) as RpcResponse;
      if (typeof msg.id !== 'number') continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      if ('error' in msg) p.reject(fromRpcError(msg.error));
      else p.resolve(msg.result);
    }
  }

  get closed(): boolean {
    return this.socket.destroyed;
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  health() {
    return this.call<{ status: string; version: string; pid: number; uptimeMs: number }>('system.health');
  }
  registerProject(name: string, repoRoot: string) {
    return this.call<ProjectSummary>('project.register', { name, repoRoot });
  }
  listProjects() {
    return this.call<ProjectSummary[]>('project.list');
  }
  appendEvent(params: Record<string, unknown>) {
    return this.call<StoredEvent>('events.append', params);
  }
  listEvents(projectId: string, after = 0, limit = 100) {
    return this.call<StoredEvent[]>('events.list', { projectId, after, limit });
  }

  close(): void {
    this.socket.end();
  }
}
