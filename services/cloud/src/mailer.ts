import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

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
