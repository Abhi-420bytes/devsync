import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CloudClient } from '../src/cloud-client.js';

/**
 * The cloud rotates the refresh token on every use. A daemon that stops while a refresh is in flight must still save
 * the new token: otherwise the old one is presented after restart, which the cloud treats as theft and revokes.
 */
let server: Server;
let url = '';
let release: (() => void) | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      if (req.url === '/v1/device/refresh') {
        // Held until the test lets it go, as a slow cloud would.
        release = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 600 }));
        };
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, body }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  url = `http://127.0.0.1:${addr.port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe('refresh token rotation and shutdown', () => {
  it('settle() waits for a refresh in flight, so the rotated token is saved before the daemon stops', async () => {
    const saved: string[] = [];
    const client = new CloudClient(url, 'refresh-1', (t) => saved.push(t), () => undefined);
    const call = client.call('GET', '/v1/me');
    await new Promise((r) => setTimeout(r, 50));
    expect(release).not.toBeNull();
    let settled = false;
    const settling = client.settle().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    release?.();
    await settling;
    expect(saved).toEqual(['refresh-2']);
    await call;
  });

  it('settle() returns at once when nothing is in flight', async () => {
    const client = new CloudClient(url, 'refresh-1', () => undefined, () => undefined);
    await expect(client.settle()).resolves.toBeUndefined();
  });
});
