import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DevSyncError, type Logger } from '@devsync/core';
import nodemailer, { type Transporter } from 'nodemailer';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Pluggable transport (risk R13): console/file in development, SMTP via env for hosted deployments (Phase 10). */
export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export class MemoryMailer implements Mailer {
  readonly sent: Mail[] = [];
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail);
  }
  /** The newest mail to `to`, for tests. */
  last(to: string): Mail | undefined {
    return this.sent.filter((m) => m.to === to).at(-1);
  }
}

/** Development only: prints mail (including its links) to stderr. */
export class ConsoleMailer implements Mailer {
  async send(mail: Mail): Promise<void> {
    process.stderr.write(`\n── mail to ${mail.to}: ${mail.subject}\n${mail.text}\n──\n`);
  }
}

export class FileMailer implements Mailer {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  async send(mail: Mail): Promise<void> {
    appendFileSync(this.file, `${JSON.stringify({ at: new Date().toISOString(), ...mail })}\n`, { mode: 0o600 });
  }
}

export interface SmtpOptions {
  /** smtp://user:pass@host:587 (STARTTLS) or smtps://user:pass@host:465 (TLS from the start). */
  url: string;
  /** The From address, e.g. "DevSync <noreply@example.com>". */
  from: string;
  /** Refuse to send unless the connection is encrypted (default true). Off only for a local relay. */
  requireTls?: boolean;
  /** Seconds to wait for the server at each step (default 10). */
  timeoutSec?: number;
  /** Tests only: trust a self-signed certificate. */
  insecureSkipVerify?: boolean;
  log?: Logger;
}

/** One line, no control characters: header values come partly from users (display and project names). */
const headerSafe = (v: string, max: number) =>
  [...v].map((c) => { const n = c.charCodeAt(0); return n < 0x20 || n === 0x7f ? ' ' : c; }).join('').replace(/ {2,}/g, ' ').trim().slice(0, max);

/**
 * Sends mail through an SMTP server (risk R13). Encrypted by default: STARTTLS is required on smtp:// and the
 * server's certificate is verified. A failure becomes `unavailable` (503) so the person can try again; a temporary
 * one (4xx, a dropped connection) is retried once. Logs never include the body: its links are credentials.
 */
export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(private readonly opts: SmtpOptions) {
    const url = new URL(opts.url);
    if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') throw new Error('SMTP URL must start with smtp:// or smtps://');
    const secure = url.protocol === 'smtps:';
    const ms = (opts.timeoutSec ?? 10) * 1000;
    this.from = headerSafe(opts.from, 320);
    this.transport = nodemailer.createTransport({
      host: url.hostname,
      port: Number(url.port || (secure ? 465 : 587)),
      secure,
      requireTLS: !secure && opts.requireTls !== false,
      ignoreTLS: false,
      ...(url.username ? { auth: { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } } : {}),
      connectionTimeout: ms,
      greetingTimeout: ms,
      socketTimeout: ms,
      dnsTimeout: ms,
      tls: { rejectUnauthorized: opts.insecureSkipVerify !== true, minVersion: 'TLSv1.2', servername: url.hostname },
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async send(mail: Mail): Promise<void> {
    const message = {
      from: this.from,
      to: headerSafe(mail.to, 320),
      subject: headerSafe(mail.subject, 200),
      text: mail.text,
      headers: { 'Auto-Submitted': 'auto-generated' },
      disableFileAccess: true,
      disableUrlAccess: true,
    };
    for (let attempt = 1; ; attempt++) {
      try {
        await this.transport.sendMail(message);
        return;
      } catch (err) {
        const e = err as { responseCode?: number; code?: string; message?: string };
        const temporary = (e.responseCode !== undefined && e.responseCode >= 400 && e.responseCode < 500) || ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET'].includes(e.code ?? '');
        this.opts.log?.warn({ to: message.to, subject: message.subject, code: e.code, responseCode: e.responseCode, attempt }, 'mail not sent');
        if (temporary && attempt < 2) continue;
        throw new DevSyncError('unavailable', 'The email could not be sent. Please try again in a few minutes.');
      }
    }
  }

  /** Check the server is reachable and accepts our credentials (used at startup). */
  async verify(): Promise<void> {
    await this.transport.verify();
  }

  close(): void {
    this.transport.close();
  }
}
