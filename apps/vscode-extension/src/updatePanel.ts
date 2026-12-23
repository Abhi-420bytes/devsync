import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { errorText, type Connection } from './rpc.js';
import type { Project } from './views.js';

/**
 * The Work Update review panel (§20.3): the developer edits any text, unticks items, turns prompts off, then
 * publishes. Publishing is confirmed in a native dialog, outside the webview, and the daemon removes code again.
 */

export interface DraftEdits {
  headline?: string;
  includePrompts?: boolean;
  note?: string | null;
  items?: Array<{ n: number; asked: string | null; result: string | null }>;
  summary?: { tasks_done: string[]; tasks_open: string[]; blockers: string[] };
}

interface Published { ref: string; items: number; flagged: Array<{ item: number | string; reasons: string[] }>; bytes: number }

const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.slice(0, max) : null);
const strList = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().slice(0, max)).slice(0, 50) : [];

/** Check the shape of what the webview sent; the daemon validates again. Returns null when it isn't edits. */
export function toEdits(raw: unknown): DraftEdits | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r['items'])) return null;
  const items: NonNullable<DraftEdits['items']> = [];
  for (const it of r['items'].slice(0, 50)) {
    if (it === null || typeof it !== 'object') return null;
    const i = it as Record<string, unknown>;
    const n = i['n'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 50) return null;
    const asked = str(i['asked'], 4000);
    const result = str(i['result'], 600);
    items.push({ n, asked: asked?.trim() ? asked : null, result: result?.trim() ? result : null });
  }
  const s = (r['summary'] ?? {}) as Record<string, unknown>;
  const note = str(r['note'], 2000);
  return {
    headline: (str(r['headline'], 1000) ?? '').trim().slice(0, 200),
    includePrompts: r['includePrompts'] !== false,
    note: note?.trim() ? note : null,
    items,
    summary: { tasks_done: strList(s['tasks_done'], 300), tasks_open: strList(s['tasks_open'], 300), blockers: strList(s['blockers'], 500) },
  };
}

export class UpdatePanel {
  static current: UpdatePanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];

  static show(conn: Connection, project: Project, extensionUri: vscode.Uri, onPublished: () => void): UpdatePanel {
    if (UpdatePanel.current && UpdatePanel.current.project.projectId === project.projectId) {
      UpdatePanel.current.panel.reveal();
      return UpdatePanel.current;
    }
    UpdatePanel.current?.panel.dispose();
    const media = vscode.Uri.joinPath(extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel('devsync.update', `Work Update: ${project.name}`, vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true,
    });
    UpdatePanel.current = new UpdatePanel(panel, conn, project, media, onPublished);
    return UpdatePanel.current;
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly conn: Connection,
    readonly project: Project,
    media: vscode.Uri,
    private readonly onPublished: () => void,
  ) {
    panel.webview.html = html(panel.webview, media);
    this.disposables.push(
      panel.webview.onDidReceiveMessage((m: unknown) => void this.onMessage(m)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private post(msg: unknown): void {
    void this.panel.webview.postMessage(msg);
  }

  async load(): Promise<void> {
    try {
      const { draft } = await this.conn.call<{ draft: unknown }>('update.draft', { projectId: this.project.projectId });
      this.post({ type: 'draft', draft });
    } catch (err) {
      this.post({ type: 'error', message: errorText(err) });
    }
  }

  async onMessage(m: unknown): Promise<void> {
    const type = m !== null && typeof m === 'object' ? (m as { type?: unknown }).type : undefined;
    if (type === 'ready' || type === 'refresh') return this.load();
    if (type === 'cancel') return this.panel.dispose();
    if (type === 'discard') {
      const ok = await vscode.window.showWarningMessage('Discard this Work Update draft? Nothing is published.', { modal: true }, 'Discard');
      if (ok !== 'Discard') return;
      try {
        await this.conn.call('update.discard', { projectId: this.project.projectId });
        this.panel.dispose();
      } catch (err) {
        this.post({ type: 'error', message: errorText(err) });
      }
      return;
    }
    if (type !== 'publish') return;
    const edits = toEdits((m as { edits?: unknown }).edits);
    if (!edits) return this.post({ type: 'error', message: 'The form sent something unexpected; nothing was published.' });
    if (edits.items?.length === 0 && !edits.note) return this.post({ type: 'error', message: 'Keep at least one item or write a note.' });
    const what = `${edits.items?.length ?? 0} item(s)${edits.includePrompts ? ', with your prompts' : ', without your prompts'}`;
    const ok = await vscode.window.showInformationMessage(
      `Publish this Work Update (${what}) to your team? Their Claude sessions will see it. Code is removed before it is sent.`, { modal: true }, 'Publish',
    );
    if (ok !== 'Publish') return;
    try {
      const r = await this.conn.call<Published>('update.publish', { projectId: this.project.projectId, edits });
      this.post({ type: 'published', ref: r.ref });
      void vscode.window.showInformationMessage(`Published ${r.ref} (${r.items} item(s)). Teammates' agents get it at their next prompt or session.`);
      if (r.flagged.length) {
        void vscode.window.showWarningMessage(
          `DevSync's checks flagged ${r.flagged.map((f) => (typeof f.item === 'number' ? `item ${f.item + 1}` : f.item)).join(', ')} (${[...new Set(r.flagged.flatMap((f) => f.reasons))].join(', ')}). Agents won't see those parts.`,
        );
      }
      this.onPublished();
      this.panel.dispose();
    } catch (err) {
      this.post({ type: 'error', message: errorText(err) });
    }
  }

  private dispose(): void {
    if (UpdatePanel.current === this) UpdatePanel.current = undefined;
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

/** The panel's page: no inline code, scripts only with this load's nonce, data only through postMessage. */
export function html(webview: vscode.Webview, media: vscode.Uri): string {
  const nonce = randomBytes(18).toString('base64');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'update-panel.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(media, 'update-panel.css'));
  const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource}; font-src ${webview.cspSource}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style.toString()}">
<title>Work Update</title>
</head>
<body>
<main id="app"><p class="muted">Building your draft…</p></main>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}
