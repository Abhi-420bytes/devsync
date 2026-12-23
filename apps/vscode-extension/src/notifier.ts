import * as vscode from 'vscode';
import type { Connection } from './rpc.js';
import { short } from './tree.js';

/** Conflict, dependency, blocker, review-request, message and team-update toasts (§14), each shown once. */

export interface Notification { kind: string; at: string; text: string }

const MAX_TOASTS = 3;

export class Notifier {
  /** Per project: the newest notification time already handled. */
  private readonly seen = new Map<string, string>();

  constructor(
    private readonly conn: Connection,
    private readonly state: vscode.Memento,
  ) {}

  private key(projectId: string): string {
    return `devsync.notifiedUntil.${projectId}`;
  }

  /** Fetch new notifications and show them. The first check for a project only records where to start. */
  async check(projectId: string): Promise<Notification[]> {
    const from = this.seen.get(projectId) ?? this.state.get<string>(this.key(projectId));
    const now = new Date().toISOString();
    if (!from) {
      await this.mark(projectId, now);
      return [];
    }
    const list = await this.conn.call<Notification[]>('notifications.list', { projectId, since: from });
    const fresh = list.filter((n) => n.at > from).sort((a, b) => a.at.localeCompare(b.at));
    if (fresh.length === 0) return [];
    await this.mark(projectId, fresh[fresh.length - 1]?.at ?? now);
    for (const n of fresh.slice(-MAX_TOASTS)) void this.toast(n);
    if (fresh.length > MAX_TOASTS) void vscode.window.showInformationMessage(`DevSync: ${fresh.length - MAX_TOASTS} more notification(s). See the DevSync views.`);
    return fresh;
  }

  private async mark(projectId: string, at: string): Promise<void> {
    this.seen.set(projectId, at);
    await this.state.update(this.key(projectId), at);
  }

  private async toast(n: Notification): Promise<void> {
    const text = `DevSync: ${short(n.text, 300)}`;
    if (n.kind === 'conflict' || n.kind === 'verification_failed' || n.kind === 'blocker') {
      const pick = await vscode.window.showWarningMessage(text, n.kind === 'conflict' ? 'Show conflicts' : 'Show tasks');
      if (pick === 'Show conflicts') await vscode.commands.executeCommand('devsync.showConflicts');
      else if (pick === 'Show tasks') await vscode.commands.executeCommand('devsync.tasks.focus');
      return;
    }
    const pick = await vscode.window.showInformationMessage(text, n.kind === 'team_update' ? 'Show updates' : 'OK');
    if (pick === 'Show updates') await vscode.commands.executeCommand('devsync.updates.focus');
  }
}
