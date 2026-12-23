import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { isDevSyncError } from '@devsync/core';
import { DaemonClient, resolvePaths, startDaemon } from '@devsync/daemon';

const USAGE = `devsync <command>

  daemon                                     run the local daemon in the foreground
  status                                     show daemon and identity status
  login [--cloud <url>] [--device <name>]    sign this machine in to DevSync Cloud (default $DEVSYNC_CLOUD_URL or http://localhost:8787)
  logout                                     sign out and revoke this device
  dev-identity --email <e> --name <n>        local development identity, no cloud (Phase 1)
  org list | org create --name <n> --slug <s>
  project register --name <n> --org <id> [--repo <dir>]   create a cloud project for a repository (default: current dir)
  project available                          cloud projects you belong to, bound here or not
  project bind --project <id> [--repo <dir>] bind a project you were invited to to your clone
  project list                               projects bound on this machine
  sync                                       refresh memberships from the cloud now
  events list --project <id> [--after <n>] [--limit <n>]
  verify --project <id>                      check the project's event hash chain
  init [--repo <dir>] [--remove] [--claude-bin <path>]
                                             connect Claude Code in this project to DevSync (hooks + MCP, local only)
  hook <event>                               Claude Code hook entry point (used by the hooks init writes)
  mcp                                        DevSync MCP server over stdio (used by Claude Code)

  --json                                     print raw JSON`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    repo: { type: 'string' },
    org: { type: 'string' },
    slug: { type: 'string' },
    cloud: { type: 'string' },
    device: { type: 'string' },
    project: { type: 'string' },
    after: { type: 'string' },
    remove: { type: 'boolean', default: false },
    'claude-bin': { type: 'string' },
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
            [`daemon: running (v${health.version}, pid ${health.pid})`, `identity: ${me ? `${me.displayName} <${me.email}> (${me.kind})` : 'not signed in (run devsync login)'}`].join('\n'),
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
    case 'login': {
      const cloudUrl = values.cloud ?? process.env['DEVSYNC_CLOUD_URL'] ?? 'http://localhost:8787';
      await withClient(async (c) => {
        const start = await c.call<{ userCode: string; verificationUriComplete: string; verificationUri: string; expiresIn: number; interval: number }>(
          'auth.loginStart', { cloudUrl, deviceName: values.device ?? `${process.env['USER'] ?? 'DevSync'} on ${process.platform}` },
        );
        console.log(`To sign in, open ${start.verificationUri} and enter the code:\n\n    ${start.userCode}\n\n(or open ${start.verificationUriComplete})\nWaiting for approval…`);
        const deadline = Date.now() + start.expiresIn * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, Math.max(start.interval, 1) * 1000));
          const r = await c.call<{ status: string; identity?: { displayName: string; email: string } }>('auth.loginPoll');
          if (r.status === 'complete') {
            print(r, () => `signed in as ${r.identity?.displayName} <${r.identity?.email}>`);
            return;
          }
        }
        throw new UsageError('the login code expired; run devsync login again');
      });
      return;
    }
    case 'logout': {
      const r = await withClient((c) => c.call<{ signedOut: boolean }>('auth.logout'));
      print(r, () => (r.signedOut ? 'signed out; this device was revoked' : 'not signed in'));
      return;
    }
    case 'sync': {
      const list = await withClient((c) => c.call<Array<{ projectId: string; name: string | null; role: string; boundTo: string | null }>>('membership.refresh'));
      print(list, () => `memberships refreshed: ${list.length} project(s)`);
      return;
    }
    case 'org': {
      if (sub === 'list') {
        const orgs = await withClient((c) => c.call<Array<{ id: string; name: string; slug: string; role: string }>>('org.list'));
        print(orgs, () => (orgs.length ? orgs.map((o) => `${o.id}  ${o.role.padEnd(6)}  ${o.slug}  ${o.name}`).join('\n') : 'no organizations'));
        return;
      }
      if (sub === 'create') {
        const o = await withClient((c) => c.call<{ id: string; slug: string }>('org.create', { name: need('name'), slug: need('slug') }));
        print(o, () => `created organization ${o.slug} (${o.id})`);
        return;
      }
      break;
    }
    case 'dev-identity': {
      const me = await withClient((c) => c.call<{ email: string; displayName: string }>('identity.setDev', { email: need('email'), displayName: need('name') }));
      print(me, () => `identity: ${me.displayName} <${me.email}>`);
      return;
    }
    case 'project': {
      if (sub === 'register') {
        const p = await withClient((c) =>
          c.call<{ name: string; projectId: string; repoRoot: string }>('project.register', { name: need('name'), repoRoot: resolve(values.repo ?? process.cwd()), ...(values.org ? { orgId: values.org } : {}) }),
        );
        print(p, () => `registered "${p.name}" (${p.projectId}) at ${p.repoRoot}`);
        return;
      }
      if (sub === 'available') {
        const list = await withClient((c) => c.call<Array<{ projectId: string; name: string | null; role: string; boundTo: string | null }>>('membership.refresh'));
        print(list, () => (list.length ? list.map((p) => `${p.projectId}  ${p.role.padEnd(9)}  ${p.name ?? ''}  ${p.boundTo ?? '(not bound on this machine)'}`).join('\n') : 'no projects'));
        return;
      }
      if (sub === 'bind') {
        const p = await withClient((c) => c.call<{ name: string; projectId: string; repoRoot: string; role: string }>('project.bind', { projectId: need('project'), repoRoot: resolve(values.repo ?? process.cwd()) }));
        print(p, () => `bound "${p.name}" (${p.role}) to ${p.repoRoot}`);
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
    case 'init': {
      const repoRoot = realpathSync(resolve(values.repo ?? process.cwd()));
      const projects = await withClient((c) => c.listProjects());
      const project = projects.find((p) => repoRoot === p.repoRoot || repoRoot.startsWith(`${p.repoRoot}${sep}`));
      if (!project) throw new UsageError(`${repoRoot} is not inside a DevSync project on this machine (see devsync project register / bind)`);
      const { runInit } = await import('./init.js');
      const r = runInit(project.repoRoot, { remove: values.remove, claudeBin: values['claude-bin'] });
      print(r, () =>
        [
          `${values.remove ? 'removed DevSync hooks from' : 'wrote DevSync hooks to'} ${r.settingsFile}`,
          r.excludedFromGit ? 'added .claude/settings.local.json to .git/info/exclude' : '',
          r.mcp === 'registered' ? 'registered the devsync MCP server (local scope)' : r.mcp === 'removed' ? 'removed the devsync MCP server' : '',
          r.manualCommand ? `claude was not found; run this in ${project.repoRoot}:\n    ${r.manualCommand}` : '',
          values.remove ? '' : 'Restart Claude Code sessions in this project to pick up the hooks.',
        ].filter(Boolean).join('\n'),
      );
      return;
    }
    case 'hook': {
      const { runHook } = await import('./hook.js');
      const out = await runHook(sub).catch(() => '');
      if (out) process.stdout.write(`${out}\n`);
      process.exit(0);
      return;
    }
    case 'mcp': {
      const { runMcpServer } = await import('@devsync/mcp-server');
      const pid = Number(process.env['CLAUDE_PID']);
      await runMcpServer({
        socketPath: resolvePaths().socketPath,
        cwd: process.env['CLAUDE_PROJECT_DIR'] ?? process.cwd(),
        claudeSessionId: process.env['CLAUDE_CODE_SESSION_ID'],
        claudePid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
        ppid: process.ppid,
      });
      return;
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
