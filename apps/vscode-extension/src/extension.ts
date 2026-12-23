import { realpathSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { resolvePaths } from '@devsync/daemon/paths';
import { Docs } from './docs.js';
import { Notifier } from './notifier.js';
import { Connection, errorText, spawnDaemon, waitForDaemon } from './rpc.js';
import { ListProvider, short, type Node } from './tree.js';
import { UpdatePanel } from './updatePanel.js';
import {
  loadActivity, loadAgents, loadConflicts, loadDecisions, loadMembers, loadMemory, loadOverview, loadTasks, loadUpdates, memoryNode,
  type Identity, type Memory, type Project, type ViewCtx,
} from './views.js';

/**
 * DevSync for VS Code (§14). A thin client: everything comes from the daemon over its socket, for the project
 * bound to this workspace and only after the daemon has authorized the call.
 */

const STATE_PROJECT = 'devsync.projectId';

interface Config {
  cliPath: string;
  cliArgs: string[];
  home: string;
  cloudUrl: string;
  refreshSeconds: number;
  reportEditorSaves: boolean;
  notifications: boolean;
}

function config(): Config {
  const c = vscode.workspace.getConfiguration('devsync');
  return {
    cliPath: c.get<string>('cliPath') || 'devsync',
    cliArgs: c.get<string[]>('cliArgs') ?? [],
    home: c.get<string>('home') ?? '',
    cloudUrl: c.get<string>('cloudUrl') || 'http://localhost:8787',
    refreshSeconds: Math.max(5, c.get<number>('refreshSeconds') ?? 15),
    reportEditorSaves: c.get<boolean>('reportEditorSaves') ?? true,
    notifications: c.get<boolean>('notifications') ?? true,
  };
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const inside = (root: string, p: string) => p === root || p.startsWith(`${root}${sep}`);

/** Agent and teammate text in a Markdown document: kept as text, inside fences that it can't close. */
function quoteBlock(text: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}text\n${text}\n${fence}`;
}

export class DevSyncExtension implements ViewCtx {
  readonly conn: Connection;
  readonly providers: ListProvider[];
  readonly docs = new Docs();
  private readonly notifier: Notifier;
  private readonly status: vscode.StatusBarItem;
  private readonly updateButton: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;
  private up = false;
  private me: Identity | null = null;
  private projects: Project[] = [];
  private current: Project | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    const cfg = config();
    this.conn = new Connection(resolvePaths(cfg.home || undefined).socketPath, (up) => {
      this.up = up;
    });
    this.notifier = new Notifier(this.conn, context.globalState);
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.status.command = 'devsync.menu';
    this.updateButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
    this.updateButton.text = '$(cloud-upload) Update';
    this.updateButton.tooltip = 'DevSync: review and publish a Work Update of your prompts and what changed (no code)';
    this.updateButton.command = 'devsync.publishUpdate';

    this.providers = [
      new ListProvider('devsync.overview', loadOverview(this)),
      new ListProvider('devsync.agents', loadAgents(this)),
      new ListProvider('devsync.activity', loadActivity(this)),
      new ListProvider('devsync.tasks', loadTasks(this)),
      new ListProvider('devsync.memory', loadMemory(this)),
      new ListProvider('devsync.decisions', loadDecisions(this)),
      new ListProvider('devsync.conflicts', loadConflicts(this)),
      new ListProvider('devsync.updates', loadUpdates(this)),
      new ListProvider('devsync.members', loadMembers(this)),
    ];
    for (const p of this.providers) this.disposables.push(vscode.window.createTreeView(p.viewId, { treeDataProvider: p }), p);
    this.disposables.push(this.status, this.updateButton, this.docs, vscode.workspace.registerTextDocumentContentProvider(Docs.scheme, this.docs));
    this.registerCommands();
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => void this.onSaved(doc)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.refresh()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('devsync.refreshSeconds')) this.schedule();
      }),
    );
  }

  // ── ViewCtx ──
  project(): Project | null {
    return this.current;
  }
  identity(): Identity | null {
    return this.me;
  }
  daemonUp(): boolean {
    return this.up;
  }

  async start(): Promise<void> {
    await this.refresh();
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => void this.refresh(), config().refreshSeconds * 1000);
  }

  /** Re-read identity and projects, pick this workspace's project, refresh every view and check notifications. */
  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    this.up = await this.conn.ping();
    this.me = null;
    this.projects = [];
    if (this.up) {
      try {
        this.me = await this.conn.call<Identity | null>('identity.whoami');
        this.projects = this.me ? await this.conn.call<Project[]>('project.list') : [];
      } catch {
        // Shown in the views as they load.
      }
    }
    this.current = this.pickProject();
    this.renderStatus();
    await Promise.all(this.providers.map((p) => p.refresh()));
    if (this.current && config().notifications) {
      try {
        await this.notifier.check(this.current.projectId);
      } catch {
        // Next round.
      }
    }
  }

  /** The project bound to a workspace folder: the one chosen last if still here, else the first match. */
  private pickProject(): Project | null {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => real(f.uri.fsPath));
    const here = this.projects.filter((p) => folders.some((f) => inside(p.repoRoot, f) || inside(f, p.repoRoot)));
    const chosen = this.context.workspaceState.get<string>(STATE_PROJECT);
    return here.find((p) => p.projectId === chosen) ?? here[0] ?? null;
  }

  private renderStatus(): void {
    if (!this.up) {
      this.status.text = '$(debug-disconnect) DevSync: offline';
      this.status.tooltip = 'The DevSync daemon is not running. Click for options.';
    } else if (!this.me) {
      this.status.text = '$(account) DevSync: sign in';
      this.status.tooltip = 'Sign in to DevSync';
    } else if (!this.current) {
      this.status.text = '$(link) DevSync: bind project';
      this.status.tooltip = `Signed in as ${this.me.displayName}. This folder is not bound to a DevSync project.`;
    } else {
      this.status.text = `$(organization) DevSync: ${short(this.current.name, 30)}`;
      this.status.tooltip = `${this.me.displayName} · ${this.current.name} (${this.current.role}) · ${this.me.kind === 'dev' ? 'local identity' : 'signed in to the cloud'}`;
    }
    this.status.show();
    if (this.current) this.updateButton.show();
    else this.updateButton.hide();
  }

  /** The editor saved a file: tell the watcher it was the person (§12, Test 6). */
  private async onSaved(doc: vscode.TextDocument): Promise<void> {
    if (!config().reportEditorSaves || doc.uri.scheme !== 'file' || !this.current || !this.up) return;
    const path = real(doc.uri.fsPath);
    if (!inside(this.current.repoRoot, path)) return;
    try {
      await this.conn.call('editor.saved', { path });
    } catch {
      // Attribution falls back to "unknown"; never bother the person about it.
    }
  }

  private needProject(): Project | null {
    if (this.current) return this.current;
    void vscode.window.showWarningMessage('This folder is not bound to a DevSync project.', 'Bind project').then((p) => {
      if (p) void vscode.commands.executeCommand('devsync.bindProject');
    });
    return null;
  }

  private async run(f: () => Promise<unknown>): Promise<void> {
    try {
      await f();
    } catch (err) {
      void vscode.window.showErrorMessage(`DevSync: ${errorText(err)}`);
    }
  }

  private registerCommands(): void {
    const reg = (id: string, f: (...args: never[]) => Promise<unknown>) =>
      this.disposables.push(vscode.commands.registerCommand(id, (...args: never[]) => this.run(() => f(...args))));

    reg('devsync.refresh', () => this.refresh());
    reg('devsync.menu', () => this.menu());
    reg('devsync.startDaemon', () => this.startDaemon());
    reg('devsync.signIn', () => this.signIn());
    reg('devsync.signOut', () => this.signOut());
    reg('devsync.bindProject', () => this.bindProject());
    reg('devsync.switchProject', () => this.switchProject());
    reg('devsync.initClaude', () => this.initClaude());
    reg('devsync.getContext', (uri?: vscode.Uri) => this.getContext(uri));
    reg('devsync.searchMemory', () => this.searchMemory());
    reg('devsync.openMemory', (m: Memory) => this.docs.show(m.title, this.memoryDoc(m)));
    reg('devsync.showConflicts', async () => vscode.commands.executeCommand('devsync.conflicts.focus'));
    reg('devsync.publishUpdate', async () => {
      const p = this.needProject();
      if (p) UpdatePanel.show(this.conn, p, this.context.extensionUri, () => void this.refresh());
    });
    reg('devsync.openUpdate', (ref: string) => this.openUpdate(ref));
    reg('devsync.retractUpdate', (n: Node) => this.retractUpdate(n));
    reg('devsync.resolveConflict', (n: Node) => this.resolveConflict(n));
    reg('devsync.breakLock', (n: Node) => this.breakLock(n));
    reg('devsync.approveDecision', (n: Node) => this.decide(n, 'approved'));
    reg('devsync.rejectDecision', (n: Node) => this.decide(n, 'rejected'));
    reg('devsync.openFile', (path: string) => this.openFile(path));
    reg('devsync.openDashboard', () => this.openDashboard());
    reg('devsync.manageDevices', () => this.manageDevices());
  }

  /** The local web dashboard: the daemon makes a one-time sign-in link (two minutes, single use). */
  private async openDashboard(): Promise<void> {
    const r = await this.conn.call<{ url: string }>('dashboard.open');
    await vscode.env.openExternal(vscode.Uri.parse(r.url));
  }

  /** Devices are managed in the cloud dashboard, behind a real browser sign-in (never through this device's token). */
  private async manageDevices(): Promise<void> {
    const me = this.me;
    if (me?.kind !== 'cloud' || !me.cloudUrl) {
      void vscode.window.showInformationMessage('This computer uses a local development identity; there are no cloud devices to manage.');
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(`${me.cloudUrl.replace(/\/$/, '')}/account/devices/`));
  }

  private async menu(): Promise<void> {
    const items: Array<vscode.QuickPickItem & { cmd: string }> = !this.up
      ? [{ label: '$(play) Start the DevSync daemon', cmd: 'devsync.startDaemon' }]
      : !this.me
        ? [{ label: '$(account) Sign in', cmd: 'devsync.signIn' }]
        : [
          ...(this.current
            ? [
              { label: '$(cloud-upload) Publish a Work Update', cmd: 'devsync.publishUpdate' },
              { label: '$(file) Get context for the current file', cmd: 'devsync.getContext' },
              { label: '$(search) Search project memory', cmd: 'devsync.searchMemory' },
              { label: '$(warning) Show conflicts', cmd: 'devsync.showConflicts' },
              { label: '$(terminal) Connect Claude Code to DevSync in this folder', cmd: 'devsync.initClaude' },
            ]
            : [{ label: '$(link) Bind this folder to a project', cmd: 'devsync.bindProject' }]),
          { label: '$(globe) Open the dashboard', cmd: 'devsync.openDashboard' },
          ...(this.me.kind === 'cloud' ? [{ label: '$(device-desktop) Manage devices', cmd: 'devsync.manageDevices' }] : []),
          { label: '$(repo) Switch project', cmd: 'devsync.switchProject' },
          { label: '$(refresh) Refresh', cmd: 'devsync.refresh' },
          { label: '$(sign-out) Sign out', cmd: 'devsync.signOut' },
        ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'DevSync' });
    if (pick) await vscode.commands.executeCommand(pick.cmd);
  }

  private cliEnv(): NodeJS.ProcessEnv {
    const home = config().home;
    return home ? { ...process.env, DEVSYNC_HOME: home } : { ...process.env };
  }

  private async startDaemon(): Promise<void> {
    if (await this.conn.ping()) return this.refresh();
    const cfg = config();
    spawnDaemon(cfg.cliPath, cfg.cliArgs, this.cliEnv());
    const ok = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Starting the DevSync daemon…' }, () => waitForDaemon(this.conn, 10_000));
    if (!ok) {
      const pick = await vscode.window.showErrorMessage(`DevSync: could not start "${cfg.cliPath} daemon". Check the devsync.cliPath setting.`, 'Open settings');
      if (pick) await vscode.commands.executeCommand('workbench.action.openSettings', 'devsync');
    }
    await this.refresh();
  }

  private async signIn(): Promise<void> {
    const cloudUrl = await vscode.window.showInputBox({ prompt: 'DevSync Cloud address', value: config().cloudUrl, ignoreFocusOut: true });
    if (!cloudUrl) return;
    const start = await this.conn.call<{ userCode: string; verificationUri: string; verificationUriComplete: string; expiresIn: number; interval: number }>(
      'auth.loginStart', { cloudUrl, deviceName: `${userInfo().username} on ${hostname()} (VS Code)`.slice(0, 100) },
    );
    const open = await vscode.window.showInformationMessage(
      `Your sign-in code is ${start.userCode}`, { modal: true, detail: `Approve this device in your browser at ${start.verificationUri} and check that it shows the same code.` }, 'Open browser',
    );
    if (open !== 'Open browser') return;
    await vscode.env.openExternal(vscode.Uri.parse(start.verificationUriComplete));
    const done = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `DevSync: waiting for you to approve code ${start.userCode}…`, cancellable: true },
      async (_progress, token) => {
        const end = Date.now() + start.expiresIn * 1000;
        while (Date.now() < end && !token.isCancellationRequested) {
          await new Promise((r) => setTimeout(r, Math.max(start.interval, 1) * 1000));
          const r = await this.conn.call<{ status: string; identity?: { displayName: string } }>('auth.loginPoll');
          if (r.status === 'complete') return r.identity?.displayName ?? 'you';
        }
        return null;
      },
    );
    if (done) void vscode.window.showInformationMessage(`DevSync: signed in as ${done}.`);
    else void vscode.window.showWarningMessage('DevSync: sign-in did not complete. Try again when ready.');
    await this.refresh();
  }

  private async signOut(): Promise<void> {
    const ok = await vscode.window.showWarningMessage('Sign out of DevSync on this machine? This device is revoked and its projects are locked until you sign in again.', { modal: true }, 'Sign out');
    if (ok !== 'Sign out') return;
    await this.conn.call('auth.logout');
    await this.refresh();
  }

  private async pickFolder(): Promise<string | null> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      void vscode.window.showWarningMessage('Open the folder of a git repository first.');
      return null;
    }
    if (folders.length === 1) return real(folders[0]?.uri.fsPath ?? '');
    const pick = await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath, path: f.uri.fsPath })), { placeHolder: 'Which folder?' });
    return pick ? real(pick.path) : null;
  }

  private async bindProject(): Promise<void> {
    if (!this.me) return vscode.commands.executeCommand('devsync.signIn');
    const repoRoot = await this.pickFolder();
    if (!repoRoot) return;
    let bound: Project;
    if (this.me.kind === 'dev') {
      const name = await vscode.window.showInputBox({ prompt: 'Project name', value: basename(repoRoot), ignoreFocusOut: true });
      if (!name) return;
      bound = await this.conn.call<Project>('project.register', { name, repoRoot });
    } else {
      const available = await this.conn.call<Array<{ projectId: string; name: string | null; role: string; boundTo: string | null }>>('membership.refresh');
      const pick = await vscode.window.showQuickPick(
        [
          ...available.map((p) => ({ label: p.name ?? p.projectId, description: `${p.role}${p.boundTo ? ` · bound to ${p.boundTo}` : ''}`, projectId: p.projectId as string | null })),
          { label: '$(add) Create a new project for this folder', description: '', projectId: null },
        ],
        { placeHolder: 'Choose the project this folder belongs to' },
      );
      if (!pick) return;
      if (pick.projectId) bound = await this.conn.call<Project>('project.bind', { projectId: pick.projectId, repoRoot });
      else {
        const orgs = await this.conn.call<Array<{ id: string; name: string }>>('org.list');
        const org = orgs.length === 1 ? orgs[0] : (await vscode.window.showQuickPick(orgs.map((o) => ({ label: o.name, id: o.id })), { placeHolder: 'Organization' }));
        if (!org) return;
        const name = await vscode.window.showInputBox({ prompt: 'Project name', value: basename(repoRoot), ignoreFocusOut: true });
        if (!name) return;
        bound = await this.conn.call<Project>('project.register', { name, repoRoot, orgId: org.id });
      }
    }
    await this.context.workspaceState.update(STATE_PROJECT, bound.projectId);
    await this.refresh();
    const next = await vscode.window.showInformationMessage(`DevSync: "${bound.name}" is bound to this folder. Connect Claude Code to it now?`, 'Connect Claude Code');
    if (next) await this.initClaude();
  }

  private async switchProject(): Promise<void> {
    const projects = await this.conn.call<Project[]>('project.list');
    const pick = await vscode.window.showQuickPick(projects.map((p) => ({ label: p.name, description: `${p.role} · ${p.repoRoot}`, p })), { placeHolder: 'Project' });
    if (!pick) return;
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => real(f.uri.fsPath));
    if (!folders.some((f) => inside(pick.p.repoRoot, f) || inside(f, pick.p.repoRoot))) {
      const open = await vscode.window.showInformationMessage(`${pick.p.name} is at ${pick.p.repoRoot}, which is not open here.`, 'Open folder');
      if (open) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(pick.p.repoRoot), { forceNewWindow: true });
      return;
    }
    await this.context.workspaceState.update(STATE_PROJECT, pick.p.projectId);
    await this.refresh();
  }

  /** `devsync init` in a visible terminal, so the person sees exactly what it writes (§12). */
  private async initClaude(): Promise<void> {
    const p = this.needProject();
    if (!p) return;
    const cfg = config();
    const t = vscode.window.createTerminal({ name: 'DevSync init', cwd: p.repoRoot, shellPath: cfg.cliPath, shellArgs: [...cfg.cliArgs, 'init', '--repo', p.repoRoot], env: cfg.home ? { DEVSYNC_HOME: cfg.home } : {} });
    t.show();
  }

  private async getContext(uri?: vscode.Uri): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target || target.scheme !== 'file') {
      void vscode.window.showInformationMessage('Open a file in this project first.');
      return;
    }
    const r = await this.conn.call<{ path: string; text: string }>('context.forFile', { path: real(target.fsPath) });
    await this.docs.show(`Context ${basename(r.path)}`, `# DevSync context for ${r.path}\n\nThis is what DevSync would give an agent working on this file, plus its recent history.\n\n${quoteBlock(r.text)}\n`);
  }

  private async searchMemory(): Promise<void> {
    const p = this.needProject();
    if (!p) return;
    const query = await vscode.window.showInputBox({ prompt: 'Search project memory (facts, decisions, tasks, claims, updates)' });
    if (!query) return;
    const rows = await this.conn.call<Memory[]>('memory.search', { projectId: p.projectId, query, limit: 50 });
    if (rows.length === 0) {
      void vscode.window.showInformationMessage(`DevSync has no records matching "${query}".`);
      return;
    }
    const pick = await vscode.window.showQuickPick(rows.map((m) => ({ label: memoryNode(m).label, description: memoryNode(m).description ?? '', detail: short(m.body, 200), m })), { matchOnDescription: true, matchOnDetail: true });
    if (pick) await this.docs.show(pick.m.title, this.memoryDoc(pick.m));
  }

  private memoryDoc(m: Memory): string {
    return [
      `# ${short(m.title, 200)}`,
      '',
      `- Trust: **${m.trust}**${m.trust === 'UNTRUSTED' ? ' (flagged; agents never see this record)' : ''}`,
      `- Verification: ${m.verification}${m.evidenceCommit ? ` at ${m.evidenceCommit.slice(0, 10)}` : ''}`,
      `- Kind: ${m.category} / ${m.kind}`,
      m.author ? `- From: ${m.author}` : '',
      `- Recorded: ${m.createdAt}`,
      m.flags.length ? `- Flags: ${m.flags.join(', ')}` : '',
      m.files.length ? `- Files: ${m.files.join(', ')}` : '',
      '',
      quoteBlock(m.body),
      '',
    ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  }

  private async openUpdate(ref: string): Promise<void> {
    const p = this.needProject();
    if (!p) return;
    type Item = { asked: string | null; result: string | null; files: Array<{ path: string; change: string; added: number; removed: number }>; checks: Array<{ kind: string; ref: string; passed: boolean | null }>; flags: string[] | null };
    const u = await this.conn.call<{
      ref: string; author: string; status: string; publishedAt: string | null; headline: string; headlineFlags: string[] | null; branch: string | null; includePrompts: boolean;
      items: Item[]; note: string | null; noteFlags: string[] | null; summary: { tasks_done: string[]; tasks_open: string[]; blockers: string[] };
    }>('update.get', { projectId: p.projectId, ref });
    const out = [
      `# Work Update ${u.ref}${u.status === 'retracted' ? ' (retracted)' : ''}`,
      '',
      `${u.author} · ${u.publishedAt ?? ''}${u.branch ? ` · branch ${u.branch}` : ''}`,
      '',
      `Headline${u.headlineFlags ? ` (flagged: ${u.headlineFlags.join(', ')}; hidden from agents)` : ''}:`,
      quoteBlock(u.headline),
      '',
    ];
    u.items.forEach((it, i) => {
      out.push(`## Item ${i + 1}${it.flags ? ` (flagged: ${it.flags.join(', ')}; withheld from agents)` : ''}`, '');
      if (u.includePrompts && it.asked) out.push('Asked:', quoteBlock(it.asked), '');
      if (it.result) out.push('Result (UNVERIFIED):', quoteBlock(it.result), '');
      if (it.files.length) out.push(`Files: ${it.files.map((f) => `${f.path} (${f.change} +${f.added}/−${f.removed})`).join(', ')}`, '');
      if (it.checks.length) out.push(`Checks: ${it.checks.map((c) => `${c.kind} ${c.ref}${c.passed === null ? '' : c.passed ? ' passed' : ' FAILED'}`).join('; ')}`, '');
    });
    if (u.note) out.push(`## Note${u.noteFlags ? ` (flagged: ${u.noteFlags.join(', ')})` : ''}`, '', quoteBlock(u.note), '');
    const s = u.summary;
    if (s.tasks_done.length + s.tasks_open.length + s.blockers.length) {
      out.push('## Summary', '', ...s.tasks_done.map((t) => `- Done: ${short(t, 300)}`), ...s.tasks_open.map((t) => `- Open: ${short(t, 300)}`), ...s.blockers.map((t) => `- Blocker: ${short(t, 500)}`), '');
    }
    await this.docs.show(`Update ${u.ref}`, out.join('\n'));
  }

  private async retractUpdate(n: Node): Promise<void> {
    const p = this.needProject();
    if (!p || !n.ref) return;
    const ok = await vscode.window.showWarningMessage(`Retract ${n.ref}? Teammates' agents stop seeing it; people see it as retracted.`, { modal: true }, 'Retract');
    if (ok !== 'Retract') return;
    await this.conn.call('update.retract', { projectId: p.projectId, ref: n.ref });
    await this.refresh();
  }

  private async resolveConflict(n: Node): Promise<void> {
    const p = this.needProject();
    if (!p || !n.ref) return;
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Resolved', description: 'the changes were reconciled', status: 'resolved' },
        { label: 'Dismissed', description: 'not a real conflict', status: 'dismissed' },
        { label: 'Acknowledged', description: 'seen; still being worked out', status: 'acknowledged' },
      ],
      { placeHolder: `${n.ref}: ${n.label}` },
    );
    if (!pick) return;
    const note = await vscode.window.showInputBox({ prompt: 'Note (optional)' });
    if (note === undefined) return;
    await this.conn.call('conflict.resolve', { projectId: p.projectId, ref: n.ref, status: pick.status, ...(note ? { note } : {}) });
    await this.refresh();
  }

  private async breakLock(n: Node): Promise<void> {
    const p = this.needProject();
    if (!p || !n.ref) return;
    const ok = await vscode.window.showWarningMessage(`Break lock ${n.ref} on ${n.label}? The agent holding it is not told before its next edit.`, { modal: true }, 'Break lock');
    if (ok !== 'Break lock') return;
    await this.conn.call('lock.break', { projectId: p.projectId, ref: n.ref });
    await this.refresh();
  }

  private async decide(n: Node, verdict: 'approved' | 'rejected'): Promise<void> {
    const p = this.needProject();
    if (!p || !n.ref) return;
    const verb = verdict === 'approved' ? 'Approve' : 'Reject';
    const ok = await vscode.window.showWarningMessage(
      `${verb} decision ${n.ref}?`, { modal: true, detail: `${n.tooltip ?? n.label}\n\n${verdict === 'approved' ? 'Approved decisions are signed by this device and given to every agent as APPROVED.' : ''}` }, verb,
    );
    if (ok !== verb) return;
    await this.conn.call('decision.decide', { projectId: p.projectId, ref: n.ref, verdict });
    await this.refresh();
  }

  private async openFile(path: string | undefined): Promise<void> {
    const p = this.current;
    if (!p || !path) return;
    const abs = isAbsolute(path) ? path : join(p.repoRoot, path);
    const rel = relative(p.repoRoot, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return;
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: true });
    } catch {
      void vscode.window.showInformationMessage(`${rel} is not on disk here (deleted, or not pulled yet).`);
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const d of this.disposables.splice(0)) d.dispose();
    this.conn.close();
  }
}

let instance: DevSyncExtension | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<DevSyncExtension> {
  instance = new DevSyncExtension(context);
  context.subscriptions.push({ dispose: () => instance?.dispose() });
  void instance.start();
  return instance;
}

export function deactivate(): void {
  instance?.dispose();
  instance = null;
}
