import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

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

/**
 * File fallback from ARCHITECTURE §5.1: a 0600 file inside the 0700 DevSync home.
 * OS keychain storage (macOS Keychain, libsecret, Windows Credential Manager) comes with packaging in Phase 9.
 */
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
