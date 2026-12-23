import { spawn } from 'node:child_process';
import { DaemonClient } from '@devsync/daemon/client';

/**
 * The extension's only way to DevSync: the daemon's owner-only Unix socket (§14). It never opens SQLite.
 * Reconnects on the next call after the daemon restarts, and never waits forever on a call.
 */

const CALL_TIMEOUT_MS = 30_000;

export class DaemonUnavailable extends Error {
  constructor() {
    super('The DevSync daemon is not running');
  }
}

export class Connection {
  private client: DaemonClient | null = null;
  private connecting: Promise<DaemonClient> | null = null;
  private up: boolean | null = null;

  constructor(
    private readonly socketPath: string,
    private readonly onState: (up: boolean) => void = () => undefined,
  ) {}

  get connected(): boolean {
    return this.client !== null && !this.client.closed;
  }

  private setUp(up: boolean): void {
    if (this.up === up) return;
    this.up = up;
    this.onState(up);
  }

  private async ensure(): Promise<DaemonClient> {
    if (this.client && !this.client.closed) return this.client;
    this.client = null;
    this.connecting ??= DaemonClient.connect(this.socketPath).finally(() => {
      this.connecting = null;
    });
    try {
      this.client = await this.connecting;
      this.setUp(true);
      return this.client;
    } catch {
      this.setUp(false);
      throw new DaemonUnavailable();
    }
  }

  async call<T>(method: string, params?: unknown): Promise<T> {
    const c = await this.ensure();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        c.call<T>(method, params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`DevSync did not answer ${method} in time`)), CALL_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      if (c.closed) {
        this.client = null;
        this.setUp(false);
        throw new DaemonUnavailable();
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** True when the daemon answers a health check. */
  async ping(): Promise<boolean> {
    try {
      await this.call('system.health');
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.client?.close();
    this.client = null;
  }
}

/**
 * Start `devsync daemon` in the background, detached so it outlives VS Code (Claude Code may run from a
 * terminal). The command is the person's own setting; nothing is downloaded or installed.
 */
export function spawnDaemon(command: string, args: readonly string[], env: NodeJS.ProcessEnv): void {
  const child = spawn(command, [...args, 'daemon'], { detached: true, stdio: 'ignore', env });
  child.on('error', () => undefined);
  child.unref();
}

/** Wait until the daemon answers, up to `ms`. */
export async function waitForDaemon(conn: Connection, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await conn.ping()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** A short message for any error from a call. */
export function errorText(err: unknown): string {
  if (err instanceof DaemonUnavailable) return err.message;
  const e = err as { code?: string; message?: string };
  return e.message ?? String(err);
}
