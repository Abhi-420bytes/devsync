import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DevSyncError, isDevSyncError } from '@devsync/core';
import { DaemonClient, resolvePaths, startDaemon } from '@devsync/daemon';
import { BUNDLED } from './init.js';

const USAGE = `devsync <command>

  daemon [--port <n>]                        run the local daemon in the foreground, with the dashboard on 127.0.0.1 (default port 7341)
  dashboard [--no-open]                      open the local dashboard in your browser (prints a one-time sign-in link)
  status                                     show daemon and identity status
  login [--cloud <url>] [--device <name>]    sign this machine in to DevSync Cloud (default $DEVSYNC_CLOUD_URL or http://localhost:8787)
  logout                                     sign out and revoke this device
  dev-identity --email <e> --name <n>        local development identity, no cloud (Phase 1)
  org list | org create --name <n> --slug <s>
  recovery create --org <id>                 make the organization's recovery key (owners; shown once, write it down)
  recovery status --org <id>                 the current recovery key's fingerprint and how many key epochs it covers
  recovery restore --org <id>                after losing every device: type the recovery key (read from stdin) to get project keys back
  project register --name <n> --org <id> [--repo <dir>]   create a cloud project for a repository (default: current dir)
  project available                          cloud projects you belong to, bound here or not
  project bind --project <id> [--repo <dir>] bind a project you were invited to to your clone
  project list                               projects bound on this machine
  sync                                       refresh memberships, then push and pull every project now
  events list --project <id> [--after <n>] [--limit <n>]
  verify --project <id>                      check the project's event hash chain
  init [--repo <dir>] [--remove] [--claude-bin <path>]
                                             connect Claude Code in this project to DevSync (hooks + MCP, local only)
  hook <event>                               Claude Code hook entry point (used by the hooks init writes)
  mcp                                        DevSync MCP server over stdio (used by Claude Code)
  decision list [--status <s>] | decision approve <D-ref> | decision reject <D-ref>
                                             review decisions agents proposed; approvals are signed by this device
  settings show | settings set [--verify-command <cmd>]... [--developers-can-approve true|false] [--share-turns true|false] [--enable-tool <name>]...
                                             project settings (OWNER/ADMIN to change)
  facts [--refresh]                          verified facts read from the repository's manifests
  tasks                                      tasks agents reported, with their verification
  update                                     Work Update: review a draft of your prompts and what changed (no code) in $EDITOR, save to publish
  update --show | --yes | --file <f>         print the draft | publish it as drafted | publish an edited draft file
  update list | discard | retract <U-ref>
  notifications [--since <iso>]              conflicts, messages, reviews, blockers and team updates for you
  conflicts | conflicts resolve|dismiss|ack <C-ref> [--note <text>]
  locks | locks break <L-ref>                file locks agents hold (OWNER/ADMIN may break one)
  (these use --project <id>, or the project containing the current folder)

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
    status: { type: 'string' },
    refresh: { type: 'boolean', default: false },
    'verify-command': { type: 'string', multiple: true },
    'developers-can-approve': { type: 'string' },
    'share-turns': { type: 'string' },
    'enable-tool': { type: 'string', multiple: true },
    show: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    file: { type: 'string' },
    since: { type: 'string' },
    note: { type: 'string' },
    port: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

/**
 * Actions only a person may take (publish an Update, approve a decision, change settings, …). An agent could run
 * the CLI through its shell tool, so refuse inside a Claude Code session. Same-user malware is out of scope (§16).
 */
function personOnly(what: string): void {
  if (process.env['CLAUDECODE'] || process.env['CLAUDE_CODE_SESSION_ID'] || process.env['CLAUDE_PID'] || process.env['CLAUDE_CODE_ENTRYPOINT']) {
    throw new DevSyncError('forbidden', `${what} must be done by you in your own terminal, not by an agent inside Claude Code`);
  }
}

/** Open `file` in the person's editor and wait. Returns false if the editor failed to start. */
function edit(file: string): boolean {
  const editor = (process.env['VISUAL'] || process.env['EDITOR'] || 'vi').trim();
  const [cmd = 'vi', ...args] = editor.split(/\s+/);
  const r = spawnSync(cmd, [...args, file], { stdio: 'inherit' });
  return r.status === 0 && !r.error;
}

/** --project, or the bound project whose repository contains the current folder. */
async function projectHere(c: DaemonClient): Promise<string> {
  if (values.project) return values.project;
  const here = realpathSync(process.cwd());
  const project = (await c.listProjects()).find((p) => here === p.repoRoot || here.startsWith(`${p.repoRoot}${sep}`));
  if (!project) throw new UsageError(`${here} is not inside a DevSync project on this machine; pass --project <id>`);
  return project.projectId;
}

type Decision = { ref: string; title: string; description: string; reason: string | null; status: string; createdAt: string; approvals: Array<{ verdict: string; at: string }> };
type Task = { id: string; title: string; status: string; verificationStatus: string | null; claimSummary: string | null; statusNote: string | null };
type Fact = { title: string; body: string; verification: string; evidenceCommit: string | null; relatedFiles: string[] };

function need(name: 'email' | 'name' | 'org' | 'slug' | 'project'): string {
  const v = values[name];
  if (typeof v !== 'string' || v === '') throw new UsageError(`--${name} is required`);
  return v;
}

class UsageError extends Error {}

/** One secret line from stdin: not echoed when typed at a terminal, never taken from argv (shell history, ps). */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((done, fail) => {
    let text = '';
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish(null);
        if (ch === '\u0003') return finish(new UsageError('cancelled'));
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else if (ch >= ' ') text += ch;
      }
    };
    const finish = (err: Error | null) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (err) fail(err);
      else done(text.trim());
    };
    stdin.on('data', onData);
  });
}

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
      const port = values.port === undefined ? 7341 : Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a port number');
      // The bundle carries the dashboard next to it (dist/web); from source it is the web app's export.
      const webRoot = process.env['DEVSYNC_WEB_ROOT'] ?? fileURLToPath(new URL(BUNDLED ? './web' : '../../web/out', import.meta.url));
      const store = process.env['DEVSYNC_SECRET_STORE'] ?? 'auto';
      if (store !== 'auto' && store !== 'keychain' && store !== 'file') throw new UsageError('DEVSYNC_SECRET_STORE must be auto, keychain or file');
      const d = await startDaemon({
        watch: true, dashboard: { port, webRoot }, secretStore: store, allowDevIdentity: process.env['DEVSYNC_DEV_IDENTITY'] === '1',
      });
      if (d.dashboardUrl) console.log(`dashboard on ${d.dashboardUrl} (sign in with: devsync dashboard)`);
      const stop = () => void d.close().then(() => process.exit(0));
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      return;
    }
    case 'dashboard': {
      personOnly('Opening the dashboard');
      const { url } = await withClient((c) => c.call<{ url: string; expiresInSec: number }>('dashboard.open'));
      if (!values['no-open']) {
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
        spawnSync(opener, [url], { stdio: 'ignore' });
      }
      print({ url }, () => `${values['no-open'] ? 'Open' : 'Opened'} the dashboard. If it didn't open, use this one-time link within 2 minutes:\n${url}`);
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
      type SyncStatus = { projectId: string; online: boolean; keyEpoch: number | null; pending: number; lastPulledSeq: number; lastError?: string | null; rejected: number };
      const r = await withClient(async (c) => {
        const memberships = await c.call<Array<{ projectId: string; name: string | null; boundTo: string | null }>>('membership.refresh');
        const synced = await c.call<SyncStatus[]>('sync.now', {});
        return { memberships, synced };
      });
      const names = new Map(r.memberships.map((m) => [m.projectId, m.name ?? m.projectId]));
      print(r, () => [
        `memberships refreshed: ${r.memberships.length} project(s)`,
        ...r.synced.map((s) => `${names.get(s.projectId) ?? s.projectId}: ${s.lastError ? `not synced (${s.lastError})` : 'synced'}` +
          ` · ${s.pending} waiting to send · key epoch ${s.keyEpoch ?? 'none'}${s.rejected ? ` · ${s.rejected} refused` : ''}`),
      ].join('\n'));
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
    case 'recovery': {
      type Status = { key: { keyId: string; fingerprint: string; createdAt: string } | null; coverage: { epochs: number; covered: number } | null };
      if (sub === 'create') {
        personOnly('Creating a recovery key');
        const orgId = need('org');
        const r = await withClient((c) => c.call<{ keyId: string; fingerprint: string; recoveryKey: string }>('recovery.create', { orgId }));
        print(r, () => [
          'Recovery key for this organization (shown once; DevSync does not keep it):',
          '',
          `    ${r.recoveryKey}`,
          '',
          `fingerprint ${r.fingerprint}`,
          'Write it down and keep it somewhere safe and offline. Anyone with it and an owner sign-in can read every project.',
          'Any earlier recovery key of this organization no longer works. Member devices wrap their keys for this one as they sync.',
        ].join('\n'));
        return;
      }
      if (sub === 'status') {
        const r = await withClient((c) => c.call<Status>('recovery.status', { orgId: need('org') }));
        print(r, () => (r.key
          ? `recovery key ${r.key.fingerprint} (created ${r.key.createdAt}) · covers ${r.coverage?.covered ?? 0} of ${r.coverage?.epochs ?? 0} project key epochs`
          : 'no recovery key; an owner can make one with: devsync recovery create --org <id>'));
        return;
      }
      if (sub === 'restore') {
        personOnly('Restoring from the recovery key');
        const orgId = need('org');
        const recoveryKey = await readSecret('Recovery key (input hidden): ');
        if (!recoveryKey) throw new UsageError('no recovery key given');
        const r = await withClient((c) => c.call<{ fingerprint: string; projects: Array<{ projectId: string; restored: number[]; skipped: number }> }>('recovery.restore', { orgId, recoveryKey }));
        print(r, () => [
          `restored with recovery key ${r.fingerprint}:`,
          ...r.projects.map((p) => `${p.projectId}: key epochs ${p.restored.join(', ') || 'none'}${p.skipped ? ` · ${p.skipped} grant(s) ignored (bad signature)` : ''}`),
          'Bind each project to your clone (devsync project bind) to sync its history.',
        ].join('\n'));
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
    case 'decision': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        if (sub === 'list' || sub === undefined) {
          const list = await c.call<Decision[]>('decision.list', { projectId, ...(values.status ? { status: values.status } : {}) });
          print(list, () =>
            list.map((d) => `${d.ref}  ${d.status.padEnd(10)} ${d.createdAt.slice(0, 10)}  ${d.title}\n           ${d.description}${d.reason ? `\n           reason: ${d.reason}` : ''}`).join('\n') || 'no decisions');
          return;
        }
        if (sub === 'approve' || sub === 'reject') {
          personOnly(`devsync decision ${sub}`);
          const ref = positionals[2];
          if (!ref) throw new UsageError(`decision ${sub} needs a decision ref (see devsync decision list)`);
          const r = await c.call<{ ref: string; status: string }>('decision.decide', { projectId, ref, verdict: sub === 'approve' ? 'approved' : 'rejected' });
          print(r, () => `${r.ref} is now ${r.status}`);
          return;
        }
        throw new UsageError(`unknown command: decision ${sub}`);
      });
      return;
    }
    case 'settings': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        if (sub === 'show' || sub === undefined) {
          const r = await c.call<{ settings: Record<string, unknown>; version: number }>('settings.get', { projectId });
          print(r, () => `version ${r.version}\n${JSON.stringify(r.settings, null, 2)}`);
          return;
        }
        if (sub === 'set') {
          personOnly('devsync settings set');
          const flag = values['developers-can-approve'];
          if (flag !== undefined && flag !== 'true' && flag !== 'false') throw new UsageError('--developers-can-approve takes true or false');
          const share = values['share-turns'];
          if (share !== undefined && share !== 'true' && share !== 'false') throw new UsageError('--share-turns takes true or false');
          const patch = {
            projectId,
            ...(values['verify-command'] ? { verificationCommands: values['verify-command'] } : {}),
            ...(flag !== undefined ? { developersCanApprove: flag === 'true' } : {}),
            ...(share !== undefined ? { shareTurns: share === 'true' } : {}),
            ...(values['enable-tool'] ? { mcpOptInTools: values['enable-tool'] } : {}),
          };
          if (Object.keys(patch).length === 1) throw new UsageError('settings set needs at least one setting');
          const r = await c.call<{ settings: Record<string, unknown>; version: number }>('settings.update', patch);
          print(r, () => `saved (version ${r.version})\n${JSON.stringify(r.settings, null, 2)}`);
          return;
        }
        throw new UsageError(`unknown command: settings ${sub}`);
      });
      return;
    }
    case 'facts': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        if (values.refresh) await c.call('facts.refresh', { projectId });
        const list = await c.call<Fact[]>('facts.list', { projectId });
        print(list, () =>
          list.map((f) => `${f.verification === 'stale' ? 'STALE  ' : 'TRUSTED'} ${f.title}: ${f.body}  (${f.relatedFiles.join(', ')}${f.evidenceCommit ? ` @${f.evidenceCommit.slice(0, 7)}` : ''})`).join('\n') || 'no verified facts (try --refresh)');
      });
      return;
    }
    case 'tasks': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        const list = await c.call<Task[]>('tasks.list', { projectId });
        print(list, () =>
          list.map((t) => `T-${t.id.replace(/-/g, '').slice(-8)}  ${t.status.padEnd(12)} ${t.title}${t.claimSummary ? ` — claimed: ${t.claimSummary}` : ''}${t.verificationStatus ? ` [${t.verificationStatus}]` : ''}`).join('\n') || 'no tasks');
      });
      return;
    }
    case 'update': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        type Published = { ref: string; items: number; flagged: Array<{ item: number | string; reasons: string[] }>; bytes: number };
        const report = (r: Published) =>
          print(r, () => [
            `published ${r.ref} (${r.items} item(s), ${Math.ceil(r.bytes / 1024)} KiB). Teammates' agents get it at their next prompt or session.`,
            ...r.flagged.map((f) => `warning: ${typeof f.item === 'number' ? `item ${f.item + 1}` : f.item} was flagged (${f.reasons.join(', ')}) and is not shown to agents`),
          ].join('\n'));
        if (sub === 'list') {
          const list = await c.call<Array<{ ref: string; author: string; headline: string | null; status: string; publishedAt: string | null; items: number; flagged: number }>>('update.list', { projectId });
          print(list, () => list.map((u) => `${u.ref}  ${u.status.padEnd(9)} ${(u.publishedAt ?? '').slice(0, 16)}  ${u.author}: ${u.headline ?? ''} (${u.items} item(s)${u.flagged ? `, ${u.flagged} flagged` : ''})`).join('\n') || 'no updates');
          return;
        }
        if (sub === 'discard') {
          await c.call('update.discard', { projectId });
          print({ discarded: true }, () => 'draft discarded');
          return;
        }
        if (sub === 'retract') {
          personOnly('devsync update retract');
          const ref = positionals[2];
          if (!ref) throw new UsageError('update retract needs an update ref (see devsync update list)');
          const r = await c.call<{ ref: string }>('update.retract', { projectId, ref });
          print(r, () => `${r.ref} retracted: agents no longer see it`);
          return;
        }
        if (sub !== undefined) throw new UsageError(`unknown command: update ${sub}`);
        const { text } = await c.call<{ text: string }>('update.draft', { projectId });
        if (values.show) {
          console.log(text);
          return;
        }
        personOnly('Publishing a Work Update');
        if (values.file) {
          report(await c.call<Published>('update.publish', { projectId, text: readFileSync(values.file, 'utf8') }));
          return;
        }
        if (values.yes) {
          report(await c.call<Published>('update.publish', { projectId }));
          return;
        }
        if (!process.stdin.isTTY || !process.stdout.isTTY) throw new UsageError('devsync update needs a terminal to open your editor; use --show, then --file <edited file> or --yes');
        const dir = mkdtempSync(join(tmpdir(), 'devsync-update-'));
        const file = join(dir, 'UPDATE.txt');
        try {
          writeFileSync(file, text, { mode: 0o600 });
          const before = statSync(file).mtimeMs;
          if (!edit(file)) throw new UsageError('the editor exited with an error; nothing was published');
          if (statSync(file).mtimeMs === before) {
            console.log('not published: the draft was not saved (it is kept; run devsync update again)');
            return;
          }
          const edited = readFileSync(file, 'utf8');
          if (edited.split('\n').every((l) => l.startsWith('#') || l.trim() === '')) {
            console.log('not published: the draft was emptied');
            return;
          }
          report(await c.call<Published>('update.publish', { projectId, text: edited }));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
      return;
    }
    case 'notifications': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        const list = await c.call<Array<{ kind: string; at: string; text: string }>>('notifications.list', { projectId, ...(values.since ? { since: values.since } : {}) });
        print(list, () => list.map((n) => `${n.at.slice(0, 16)}  ${n.kind.padEnd(19)} ${n.text}`).join('\n') || 'nothing new');
      });
      return;
    }
    case 'conflicts': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        if (sub === undefined || sub === 'list') {
          const list = await c.call<Array<{ ref: string; severity: string; type: string; status: string; description: string; detectedAt: string }>>('conflict.list', { projectId });
          print(list, () => list.map((x) => `${x.ref}  ${x.severity.padEnd(6)} ${x.type.padEnd(10)} ${x.status.padEnd(12)} ${x.detectedAt.slice(0, 16)}  ${x.description}`).join('\n') || 'no open conflicts');
          return;
        }
        const status = ({ resolve: 'resolved', dismiss: 'dismissed', ack: 'acknowledged' } as Record<string, string>)[sub];
        if (!status) throw new UsageError(`unknown command: conflicts ${sub}`);
        personOnly(`devsync conflicts ${sub}`);
        const ref = positionals[2];
        if (!ref) throw new UsageError(`conflicts ${sub} needs a conflict ref (see devsync conflicts)`);
        const r = await c.call<{ ref: string; status: string }>('conflict.resolve', { projectId, ref, status, ...(values.note ? { note: values.note } : {}) });
        print(r, () => `${r.ref} is now ${r.status}`);
      });
      return;
    }
    case 'locks': {
      await withClient(async (c) => {
        const projectId = await projectHere(c);
        if (sub === undefined || sub === 'list') {
          const list = await c.call<Array<{ lockId: string; path: string; expiresAt: string; reason: string | null }>>('lock.list', { projectId });
          print(list, () => list.map((l) => `L-${l.lockId.replace(/-/g, '').slice(-8)}  ${l.expiresAt.slice(0, 16)}  ${l.path}  ${l.reason ?? ''}`).join('\n') || 'no locks');
          return;
        }
        if (sub !== 'break') throw new UsageError(`unknown command: locks ${sub}`);
        personOnly('devsync locks break');
        const ref = positionals[2];
        if (!ref) throw new UsageError('locks break needs a lock ref (see devsync locks)');
        const r = await c.call<{ ref: string }>('lock.break', { projectId, ref });
        print(r, () => `${r.ref} broken`);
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
