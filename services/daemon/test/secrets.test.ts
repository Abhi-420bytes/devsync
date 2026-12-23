import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@devsync/core';
import { DaemonClient, startDaemon } from '@devsync/daemon';
import { FileSecretStore, KeychainSecretStore, openSecretStore, type StoredCredentials, type ToolRunner } from '../src/secrets.js';

const creds: StoredCredentials = {
  cloudUrl: 'https://cloud.example', userId: 'u', deviceId: 'd', refreshToken: 'refresh-SECRET-123', signPublicKey: 'sp', signPrivateKey: 'SIGN-PRIVATE', kxPublicKey: 'kp', kxPrivateKey: 'KX-PRIVATE',
};

/** A stand-in keychain: records every call; a test fails if a secret ever appears in a command's arguments. */
function fakeKeychain() {
  const items = new Map<string, string>();
  const calls: Array<{ cmd: string; args: readonly string[]; stdin: string }> = [];
  const runner: ToolRunner = (cmd, args, stdin = '') => {
    calls.push({ cmd, args, stdin });
    if (cmd === '/usr/bin/security') {
      if (args[0] === '-i') {
        const m = /^add-generic-password -U -s (\S+) -a (\S+) -w (\S+)\n$/.exec(stdin);
        if (!m) return { status: 1, stdout: '' };
        items.set(`${m[1]}/${m[2]}`, m[3] ?? '');
        return { status: 0, stdout: '' };
      }
      const key = `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
      if (args[0] === 'find-generic-password') return items.has(key) ? { status: 0, stdout: `${items.get(key)}\n` } : { status: 44, stdout: '' };
      if (args[0] === 'delete-generic-password') return { status: items.delete(key) ? 0 : 44, stdout: '' };
    }
    if (cmd === 'secret-tool') {
      const key = `${args[args.indexOf('service') + 1]}/${args[args.indexOf('account') + 1]}`;
      if (args[0] === 'store') { items.set(key, stdin); return { status: 0, stdout: '' }; }
      if (args[0] === 'lookup') return items.has(key) ? { status: 0, stdout: items.get(key) ?? '' } : { status: 1, stdout: '' };
      if (args[0] === 'clear') { items.delete(key); return { status: 0, stdout: '' }; }
    }
    return { status: 1, stdout: '' };
  };
  return { items, calls, runner };
}

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'dssec-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('credentials in the OS keychain (Phase 9)', () => {
  for (const backend of ['macos', 'secret-service'] as const) {
    it(`${backend}: saves, loads and clears without the secret ever in a command line`, () => {
      const k = fakeKeychain();
      const store = new KeychainSecretStore(backend, 'devsync-abc', k.runner);
      expect(store.load()).toBeNull();
      store.save(creds);
      expect(store.reload()).toEqual(creds);
      store.clear();
      expect(store.reload()).toBeNull();
      for (const c of k.calls) expect(c.args.join(' ')).not.toMatch(/SECRET|PRIVATE|eyJ|cmVmcmVzaC1TRUNSRVQ/);
      // What reaches the tool is encoded, never the JSON itself.
      expect(k.calls.some((c) => c.stdin.includes('refresh-SECRET-123'))).toBe(false);
    });
  }

  it('reads the keychain once and then serves from memory', () => {
    const k = fakeKeychain();
    const store = new KeychainSecretStore('macos', 'devsync-abc', k.runner);
    store.save(creds);
    const before = k.calls.length;
    for (let i = 0; i < 5; i++) store.load();
    expect(k.calls.length).toBe(before);
  });

  it('moves existing file credentials into the keychain and deletes the file', () => {
    const home = temp();
    const file = join(home, 'credentials.json');
    new FileSecretStore(file).save(creds);
    const k = fakeKeychain();
    const store = openSecretStore('auto', home, file, k.runner, 'macos');
    expect(store).toBeInstanceOf(KeychainSecretStore);
    expect(store.load()).toEqual(creds);
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the file when the keychain does not read back what was written', () => {
    const home = temp();
    const file = join(home, 'credentials.json');
    new FileSecretStore(file).save(creds);
    const broken: ToolRunner = (_cmd, args) => ({ status: args[0] === '-i' ? 0 : 44, stdout: '' });
    openSecretStore('auto', home, file, broken, 'macos');
    expect(existsSync(file)).toBe(true);
  });

  it('auto falls back to the file without a keychain; keychain without one is refused', () => {
    const home = temp();
    expect(openSecretStore('auto', home, join(home, 'c.json'), undefined, null)).toBeInstanceOf(FileSecretStore);
    expect(() => openSecretStore('keychain', home, join(home, 'c.json'), undefined, null)).toThrow(/No OS keychain/);
  });

  it('different DevSync homes use different keychain items', () => {
    const k = fakeKeychain();
    const a = openSecretStore('keychain', '/home/a/.devsync', '/nonexistent/a.json', k.runner, 'macos');
    const b = openSecretStore('keychain', '/home/b/.devsync', '/nonexistent/b.json', k.runner, 'macos');
    a.save(creds);
    expect(b.load()).toBeNull();
  });
});

describe('development identity switch (Phase 9)', () => {
  it('a daemon started without it refuses the development identity', async () => {
    const home = temp();
    const daemon = await startDaemon({ home, logger: createLogger({ name: 't', level: 'silent' }), allowDevIdentity: false });
    const client = await DaemonClient.connect(daemon.paths.socketPath);
    try {
      await expect(client.call('identity.setDev', { email: 'x@x.test', displayName: 'X' })).rejects.toMatchObject({ code: 'forbidden' });
      expect(await client.call('identity.whoami')).toBeNull();
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
