/**
 * Phase 10: email delivery over SMTP (risk R13), against a real SMTP server implementation (smtp-server) on
 * localhost. Encryption is required by default, certificates are verified, failures are retried once and then
 * reported, and header values can't be used to inject headers.
 */
import { createServer, type Server } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { DevSyncError } from '@devsync/core';
import { SmtpMailer } from '@devsync/cloud';
import { startCloud, tokenFrom } from './harness.js';

interface Received { from: string; to: string[]; raw: string; user: string | null; secure: boolean }

const servers: Array<{ close(cb: () => void): void }> = [];
afterAll(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
});

/** A local SMTP server. `reject` answers the DATA of the next n messages with the given code. */
async function smtp(opts: Partial<SMTPServerOptions> = {}) {
  const received: Received[] = [];
  const failures: number[] = [];
  const server = new SMTPServer({
    authOptional: false,
    logger: false,
    onAuth(auth, _session, cb) {
      if (auth.username === 'devsync' && auth.password === 'p@ss:word') return cb(null, { user: 'devsync' });
      return cb(new Error('Invalid username or password'));
    },
    onData(stream, session, cb) {
      let raw = '';
      stream.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
      stream.on('end', () => {
        const code = failures.shift();
        if (code) {
          const err = new Error(code >= 500 ? 'Mailbox unavailable' : 'Try again later') as Error & { responseCode: number };
          err.responseCode = code;
          return cb(err);
        }
        received.push({ from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '', to: session.envelope.rcptTo.map((r) => r.address), raw, user: (session.user as string | undefined) ?? null, secure: session.secure });
        cb();
      });
    },
    ...opts,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  const port = (server.server.address() as { port: number }).port;
  return { received, port, failNext: (...codes: number[]) => failures.push(...codes) };
}

const url = (port: number, scheme = 'smtp') => `${scheme}://devsync:${encodeURIComponent('p@ss:word')}@127.0.0.1:${port}`;
const FROM = 'DevSync <noreply@devsync.test>';

describe('SMTP mail (Phase 10)', () => {
  it('sends over STARTTLS with authentication: sender, recipient, subject, body and Auto-Submitted arrive', async () => {
    const s = await smtp();
    const m = new SmtpMailer({ url: url(s.port), from: FROM, insecureSkipVerify: true });
    await m.send({ to: 'alice@example.test', subject: 'Verify your DevSync email', text: 'Open this link:\nhttp://cloud.test/verify-email#t=abc' });
    m.close();
    expect(s.received).toHaveLength(1);
    const r = s.received[0]!;
    expect(r).toMatchObject({ from: 'noreply@devsync.test', to: ['alice@example.test'], user: 'devsync', secure: true });
    expect(r.raw).toMatch(/^Subject: Verify your DevSync email\r?$/m);
    expect(r.raw).toMatch(/^Auto-Submitted: auto-generated\r?$/m);
    expect(r.raw).toContain('http://cloud.test/verify-email#t=abc');
  });

  it('works with TLS from the start (smtps://)', async () => {
    const s = await smtp({ secure: true });
    const m = new SmtpMailer({ url: url(s.port, 'smtps'), from: FROM, insecureSkipVerify: true });
    await m.send({ to: 'b@example.test', subject: 'Hi', text: 'Body' });
    m.close();
    expect(s.received[0]?.secure).toBe(true);
  });

  it('refuses to send in the clear when the server offers no STARTTLS (credentials never sent)', async () => {
    const s = await smtp({ disabledCommands: ['STARTTLS'] });
    const m = new SmtpMailer({ url: url(s.port), from: FROM, insecureSkipVerify: true, timeoutSec: 3 });
    await expect(m.send({ to: 'c@example.test', subject: 'x', text: 'y' })).rejects.toMatchObject({ code: 'unavailable' });
    m.close();
    expect(s.received).toHaveLength(0);
  });

  it('verifies the server certificate by default (a self-signed one is refused)', async () => {
    const s = await smtp();
    const m = new SmtpMailer({ url: url(s.port), from: FROM, timeoutSec: 3 });
    await expect(m.send({ to: 'd@example.test', subject: 'x', text: 'y' })).rejects.toBeInstanceOf(DevSyncError);
    m.close();
    expect(s.received).toHaveLength(0);
  });

  it('wrong credentials fail cleanly', async () => {
    const s = await smtp();
    const m = new SmtpMailer({ url: `smtp://devsync:wrong@127.0.0.1:${s.port}`, from: FROM, insecureSkipVerify: true, timeoutSec: 3 });
    await expect(m.send({ to: 'e@example.test', subject: 'x', text: 'y' })).rejects.toMatchObject({ code: 'unavailable' });
    m.close();
  });

  it('a temporary refusal (4xx) is retried once; a permanent one (5xx) is reported at once', async () => {
    const s = await smtp();
    const m = new SmtpMailer({ url: url(s.port), from: FROM, insecureSkipVerify: true });
    s.failNext(451);
    await m.send({ to: 'f@example.test', subject: 'retry', text: 'y' });
    expect(s.received.map((r) => r.to[0])).toEqual(['f@example.test']);
    s.failNext(550);
    await expect(m.send({ to: 'g@example.test', subject: 'x', text: 'y' })).rejects.toMatchObject({ code: 'unavailable' });
    s.failNext(451, 451);
    await expect(m.send({ to: 'h@example.test', subject: 'x', text: 'y' })).rejects.toMatchObject({ code: 'unavailable' });
    m.close();
    expect(s.received).toHaveLength(1);
  });

  it('a server that never answers fails within the timeout instead of hanging the request', async () => {
    const silent: Server = createServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    servers.push(silent);
    const port = (silent.address() as { port: number }).port;
    const m = new SmtpMailer({ url: url(port), from: FROM, timeoutSec: 1 });
    const started = Date.now();
    await expect(m.send({ to: 'i@example.test', subject: 'x', text: 'y' })).rejects.toMatchObject({ code: 'unavailable' });
    m.close();
    // One retry: at most two waits.
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('line breaks in a subject (from a display or project name) cannot add headers', async () => {
    const s = await smtp();
    const m = new SmtpMailer({ url: url(s.port), from: FROM, insecureSkipVerify: true });
    await m.send({ to: 'j@example.test', subject: 'Mallory invited you\r\nBcc: victim@example.test\r\nX-Evil: 1', text: 'y' });
    m.close();
    const raw = s.received[0]!.raw;
    expect(raw).not.toMatch(/^Bcc:/mi);
    expect(raw).not.toMatch(/^X-Evil:/mi);
    expect(s.received[0]!.to).toEqual(['j@example.test']);
  });

  it('the cloud sends its real emails through it: a registration link arrives and works', async () => {
    const s = await smtp();
    const mailer = new SmtpMailer({ url: url(s.port), from: FROM, insecureSkipVerify: true });
    const t = await startCloud({}, { mailer });
    try {
      expect((await t.call('POST', '/v1/auth/register', { body: { email: 'kim@example.test', password: 'correct horse battery staple', displayName: 'Kim' } })).status).toBe(202);
      expect(s.received.map((r) => r.to[0])).toEqual(['kim@example.test']);
      // Quoted-printable may wrap long lines: unfold before looking for the link.
      const body = s.received[0]!.raw.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
      expect((await t.call('POST', '/v1/auth/verify-email', { body: { token: tokenFrom(body) } })).status).toBe(200);
    } finally {
      mailer.close();
      await t.close();
    }
  });

  it('when the mail server is down, the request says so (503) instead of pretending it worked', async () => {
    const mailer = new SmtpMailer({ url: 'smtp://127.0.0.1:1', from: FROM, timeoutSec: 1 });
    const t = await startCloud({}, { mailer });
    try {
      const r = await t.call('POST', '/v1/auth/register', { body: { email: 'lee@example.test', password: 'correct horse battery staple', displayName: 'Lee' } });
      expect(r.status).toBe(503);
      expect(r.json.error.code).toBe('unavailable');
      // Nothing half-done: no account without its email.
      const n = await t.cloud.deps.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE email_normalized = 'lee@example.test'");
      expect(n[0]!.n).toBe(0);
    } finally {
      mailer.close();
      await t.close();
    }
  });
});
