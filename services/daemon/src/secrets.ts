import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DevSyncError, sha256Hex } from '@devsync/core';

/** Everything the daemon needs to act as this device in the cloud. */
export interface StoredCredentials {
  cloudUrl: string;
  userId: string;
  deviceId: string;
  refreshToken: string;
  signPublicKey: string;
  /** PKCS#8 DER, base64. */
  signPrivateKey: string;
  kxPublicKey: string;
  kxPrivateKey: string;
}

export interface SecretStore {
  load(): StoredCredentials | null;
  save(c: StoredCredentials): void;
  clear(): void;
}

/** File fallback from ARCHITECTURE §5.1: a 0600 file inside the 0700 DevSync home. */
export class FileSecretStore implements SecretStore {
  constructor(private readonly file: string) {}

  load(): StoredCredentials | null {
    if (!existsSync(this.file)) return null;
    return JSON.parse(readFileSync(this.file, 'utf8')) as StoredCredentials;
  }

  /** Atomic replace, so a crash never leaves a half-written refresh token. */
  save(c: StoredCredentials): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  clear(): void {
    rmSync(this.file, { force: true });
  }
}

// ── OS keychain (Phase 9) ────────────────────────────────────────────────────────────────

/** Runs a keychain tool. The secret only ever travels on stdin, never in arguments (other users can see those). */
export type ToolRunner = (cmd: string, args: readonly string[], stdin?: string) => { status: number | null; stdout: string };

const realRunner: ToolRunner = (cmd, args, stdin) => {
  const r = spawnSync(cmd, args, { input: stdin ?? '', encoding: 'utf8', timeout: 10_000, stdio: ['pipe', 'pipe', 'ignore'] });
  return { status: r.error ? null : r.status, stdout: r.stdout };
};

const SERVICE = 'devsync-device-credentials';

/**
 * Credentials in the OS keychain: the macOS login keychain (`security`) or the Secret Service (`secret-tool`,
 * GNOME Keyring / KWallet). One item per DevSync home. Values are kept in memory after the first read, because the
 * daemon reads them often and each tool call is a process.
 */
export class KeychainSecretStore implements SecretStore {
  private cache: StoredCredentials | null | undefined;

  constructor(
    private readonly backend: 'macos' | 'secret-service',
    private readonly account: string,
    private readonly runner: ToolRunner = realRunner,
  ) {}

  load(): StoredCredentials | null {
    if (this.cache !== undefined) return this.cache;
    const r = this.backend === 'macos'
      ? this.runner('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', this.account, '-w'])
      : this.runner('secret-tool', ['lookup', 'service', SERVICE, 'account', this.account]);
    const text = r.status === 0 ? r.stdout.trim() : '';
    this.cache = text ? (JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as StoredCredentials) : null;
    return this.cache;
  }

  save(c: StoredCredentials): void {
    // Base64: nothing in the value can be read as a separator by the tool's command parser.
    const value = Buffer.from(JSON.stringify(c), 'utf8').toString('base64');
    const r = this.backend === 'macos'
      // `security -i` reads its command from stdin, so the value never appears in a process list.
      ? this.runner('/usr/bin/security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${this.account} -w ${value}\n`)
      : this.runner('secret-tool', ['store', `--label=${SERVICE}`, 'service', SERVICE, 'account', this.account], value);
    if (r.status !== 0) throw new DevSyncError('internal', 'Could not save the device credentials in the OS keychain');
    this.cache = c;
  }

  /** Read again from the keychain, not the memory copy. */
  reload(): StoredCredentials | null {
    this.cache = undefined;
    return this.load();
  }

  clear(): void {
    if (this.backend === 'macos') this.runner('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', this.account]);
    else this.runner('secret-tool', ['clear', 'service', SERVICE, 'account', this.account]);
    this.cache = null;
  }
}

export type SecretStoreKind = 'file' | 'keychain' | 'auto';

function onPath(bin: string): boolean {
  return (process.env['PATH'] ?? '').split(delimiter).some((d) => d !== '' && existsSync(join(d, bin)));
}

/** Which keychain this machine offers, if any. */
export function keychainBackend(): 'macos' | 'secret-service' | null {
  if (process.platform === 'darwin' && existsSync('/usr/bin/security')) return 'macos';
  if (process.platform === 'linux' && onPath('secret-tool') && process.env['DBUS_SESSION_BUS_ADDRESS']) return 'secret-service';
  return null;
}

/**
 * The credential store for a DevSync home. `auto` uses the OS keychain when there is one, else the 0600 file.
 * Credentials already in the file move into the keychain (and the file is deleted once they read back).
 */
export function openSecretStore(kind: SecretStoreKind, home: string, credentialsFile: string, runner?: ToolRunner, backend = keychainBackend()): SecretStore {
  const file = new FileSecretStore(credentialsFile);
  if (kind === 'file') return file;
  if (!backend) {
    if (kind === 'keychain') throw new DevSyncError('invalid_input', 'No OS keychain is available on this machine (set DEVSYNC_SECRET_STORE=file)');
    return file;
  }
  const keychain = new KeychainSecretStore(backend, `devsync-${sha256Hex(home).slice(0, 16)}`, runner);
  const old = file.load();
  if (old) {
    keychain.save(old);
    if (JSON.stringify(keychain.reload()) === JSON.stringify(old)) file.clear();
  }
  return keychain;
}
