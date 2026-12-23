import { parseArgs } from 'node:util';
import { isDevSyncError } from '@devsync/core';
import { DaemonClient, resolvePaths, startDaemon } from '@devsync/daemon';

const USAGE = `devsync <command>

  daemon                                     run the local daemon in the foreground
  status                                     show daemon and identity status
  dev-identity --email <e> --name <n>        create this machine's development identity (Phase 1 only)
  project register --name <n> [--repo <dir>] register a repository as a project (default: current dir)
  project list                               list projects you can access
  events list --project <id> [--after <n>] [--limit <n>]
  verify --project <id>                      check the project's event hash chain

  --json                                     print raw JSON`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    repo: { type: 'string' },
    project: { type: 'string' },
    after: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

function need(name: keyof typeof values): string {
  const v = values[name];
  if (typeof v !== 'string' || v === '') throw new UsageError(`--${name} is required`);
  return v;
}

class UsageError extends Error {}

function print(data: unknown, human: () => string): void {
  console.log(values.json ? JSON.stringify(data, null, 2) : human());
}

async function withClient<T>(fn: (c: DaemonClient) => Promise<T>): Promise<T> {
  const client = await DaemonClient.connect(resolvePaths().socketPath);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

async function main(): Promise<void> {
  const [cmd, sub] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    return;
  }
  switch (cmd) {
    case 'daemon': {
      const d = await startDaemon();
      const stop = () => void d.close().then(() => process.exit(0));
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      return;
    }
    case 'status': {
      try {
        await withClient(async (c) => {
          const health = await c.health();
          const me = await c.call<{ email: string; displayName: string; kind: string } | null>('identity.whoami');
          print({ health, identity: me }, () =>
            [`daemon: running (v${health.version}, pid ${health.pid})`, `identity: ${me ? `${me.displayName} <${me.email}> (${me.kind})` : 'none, run devsync dev-identity'}`].join('\n'),
          );
        });
      } catch (err) {
        if (isDevSyncError(err) && err.code === 'unavailable') {
          print({ health: null }, () => 'daemon: not running (start it with: devsync daemon)');
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      return;
    }
    case 'dev-identity': {
      const me = await withClient((c) => c.call<{ email: string; displayName: string }>('identity.setDev', { email: need('email'), displayName: need('name') }));
      print(me, () => `identity: ${me.displayName} <${me.email}>`);
      return;
    }
    case 'project': {
      if (sub === 'register') {
        const p = await withClient((c) => c.registerProject(need('name'), values.repo ?? process.cwd()));
        print(p, () => `registered "${p.name}" (${p.projectId}) at ${p.repoRoot}`);
        return;
      }
      if (sub === 'list') {
        const list = await withClient((c) => c.listProjects());
        print(list, () => (list.length ? list.map((p) => `${p.projectId}  ${p.role.padEnd(9)}  ${p.name}  ${p.repoRoot}`).join('\n') : 'no projects'));
        return;
      }
      break;
    }
    case 'events': {
      if (sub === 'list') {
        const events = await withClient((c) => c.listEvents(need('project'), Number(values.after ?? 0), Number(values.limit ?? 100)));
        print(events, () => events.map((e) => `${String(e.localSeq).padStart(5)}  ${e.createdAt}  ${e.type.padEnd(22)} ${e.actorType.padEnd(7)} ${JSON.stringify(e.payload)}`).join('\n') || 'no events');
        return;
      }
      break;
    }
    case 'verify': {
      const r = await withClient((c) => c.call<{ intact: boolean; broken: unknown }>('project.verify', { projectId: need('project') }));
      print(r, () => (r.intact ? 'event log intact' : `event log BROKEN at ${JSON.stringify(r.broken)}`));
      if (!r.intact) process.exitCode = 2;
      return;
    }
  }
  throw new UsageError(`unknown command: ${positionals.join(' ')}`);
}

main().catch((err: unknown) => {
  if (err instanceof UsageError) console.error(`${err.message}\n\n${USAGE}`);
  else if (isDevSyncError(err)) console.error(`error (${err.code}): ${err.message}`);
  else console.error(err);
  process.exitCode = 1;
});
