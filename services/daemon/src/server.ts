import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { DevSyncError, createLogger, type Logger } from '@devsync/core';
import { Dashboard } from './dashboard.js';
import { resolvePaths, type DaemonPaths } from './paths.js';
import { INVALID_REQUEST, MAX_MESSAGE_BYTES, METHOD_NOT_FOUND, PARSE_ERROR, toRpcError, type RpcResponse } from './protocol.js';
import { openSecretStore, type SecretStoreKind } from './secrets.js';
import { DaemonService, type SyncOptions } from './service.js';

export interface RunningDaemon {
  paths: DaemonPaths;
  /** The service behind the socket, for tests and embedders (waiting on the watcher, verification runs). */
  service: DaemonService;
  /** The local dashboard's origin, when it is on. */
  dashboardUrl: string | null;
  close(): Promise<void>;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = statSync(dir);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new DevSyncError('forbidden', `${dir} is owned by another user`);
  }
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** Remove a leftover socket from a crashed daemon; refuse if a live daemon is answering on it. */
async function clearStaleSocket(path: string): Promise<void> {
  if (!existsSync(path)) return;
  if (!lstatSync(path).isSocket()) throw new DevSyncError('conflict', `${path} exists and is not a socket`);
  const alive = await new Promise<boolean>((resolve) => {
    const s = connect(path);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
  if (alive) throw new DevSyncError('conflict', 'A DevSync daemon is already running');
  rmSync(path, { force: true });
}

function send(socket: Socket, msg: RpcResponse): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(msg)}\n`);
}

function handleLine(service: DaemonService, socket: Socket, line: string, log: Logger): void {
  let req: unknown;
  try {
    req = JSON.parse(line);
  } catch {
    send(socket, { jsonrpc: '2.0', id: null, error: PARSE_ERROR });
    return;
  }
  // `null`, numbers, strings and arrays are valid JSON but not requests: check the shape before reading fields.
  if (req === null || typeof req !== 'object' || Array.isArray(req)) {
    send(socket, { jsonrpc: '2.0', id: null, error: INVALID_REQUEST });
    return;
  }
  const r = req as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const id = typeof r.id === 'number' || typeof r.id === 'string' ? r.id : null;
  if (r.jsonrpc !== '2.0' || typeof r.method !== 'string' || id === null) {
    send(socket, { jsonrpc: '2.0', id, error: INVALID_REQUEST });
    return;
  }
  const method = Object.hasOwn(service.methods, r.method) ? service.methods[r.method] : undefined;
  if (!method) {
    send(socket, { jsonrpc: '2.0', id, error: METHOD_NOT_FOUND });
    return;
  }
  Promise.resolve()
    .then(() => method(r.params))
    .then(
      (result) => send(socket, { jsonrpc: '2.0', id, result: result ?? null }),
      (err: unknown) => {
        if (!(err instanceof DevSyncError)) log.error({ err, method: r.method }, 'unhandled error');
        send(socket, { jsonrpc: '2.0', id, error: toRpcError(err) });
      },
    );
}

/**
 * Start the daemon on a Unix socket inside a 0700 directory, with the socket itself 0600:
 * only the same OS user can connect (ARCHITECTURE §2, §16).
 */
/**
 * `watch` turns on the human-change watcher (Test 6): on for `devsync daemon`, off by default for embedders and
 * tests that write repository files directly.
 */
export interface StartOptions {
  home?: string;
  logger?: Logger;
  watch?: boolean;
  dashboard?: { port: number; webRoot: string | null };
  sync?: SyncOptions;
  /** Where device credentials live: the 0600 file (default), the OS keychain, or the keychain when there is one. */
  secretStore?: SecretStoreKind;
  /** Accept the offline development identity (default true for embedders and tests; the CLI turns it off). */
  allowDevIdentity?: boolean;
}

export async function startDaemon(opts: StartOptions = {}): Promise<RunningDaemon> {
  if (process.platform === 'win32') {
    // The daemon's only boundary is OS file permissions on its socket. Named pipes need their own access control,
    // which isn't built or tested yet, so the daemon refuses to run rather than run without it.
    throw new DevSyncError('unavailable', 'DevSync does not run natively on Windows yet; use it inside WSL');
  }
  const paths = resolvePaths(opts.home);
  const log = opts.logger ?? createLogger({ name: 'devsync-daemon' });
  ensurePrivateDir(paths.home);
  await clearStaleSocket(paths.socketPath);

  const service = new DaemonService(paths, log, {
    watch: opts.watch ?? false,
    ...(opts.sync ? { sync: opts.sync } : {}),
    secrets: openSecretStore(opts.secretStore ?? 'file', paths.home, paths.credentials),
    allowDevIdentity: opts.allowDevIdentity ?? true,
  });
  // The local dashboard (§15): off unless asked for, like the watcher.
  let dashboard: Dashboard | null = null;
  if (opts.dashboard) {
    dashboard = new Dashboard({
      methods: service.methods,
      latestSeq: (id) => service.latestSeq(id),
      cloudUrl: () => {
        const me = service.methods['identity.whoami']?.(undefined) as { kind?: string; cloudUrl?: string | null } | null;
        return me?.kind === 'cloud' ? me.cloudUrl ?? null : null;
      },
      log,
    }, opts.dashboard.webRoot);
    await dashboard.start(opts.dashboard.port);
    log.info({ url: dashboard.origin }, 'dashboard listening');
  }
  const board = dashboard;
  service.methods['dashboard.open'] = () => {
    if (!board) throw new DevSyncError('unavailable', 'The dashboard is off in this daemon; it runs with `devsync daemon`');
    return board.open();
  };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buf += chunk;
      if (Buffer.byteLength(buf) > MAX_MESSAGE_BYTES && !buf.includes('\n')) {
        send(socket, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } });
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          handleLine(service, socket, line, log);
        } catch (err) {
          // Last line of defence: one bad request must never take the daemon (and every session's hooks) down.
          log.error({ err }, 'request handler failed');
          send(socket, { jsonrpc: '2.0', id: null, error: toRpcError(err) });
        }
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  chmodSync(paths.socketPath, 0o600);
  writeFileSync(paths.pidFile, `${process.pid}\n`, { mode: 0o600 });
  log.info({ socket: paths.socketPath }, 'daemon started');

  let closed = false;
  return {
    paths,
    service,
    dashboardUrl: dashboard?.origin ?? null,
    close: async () => {
      if (closed) return;
      closed = true;
      await dashboard?.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.settle();
      service.close();
      rmSync(paths.socketPath, { force: true });
      rmSync(paths.pidFile, { force: true });
      log.info('daemon stopped');
    },
  };
}
