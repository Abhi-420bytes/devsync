import * as vscode from 'vscode';
import { errorText } from './rpc.js';

/**
 * One generic tree for every DevSync view. Text that came from agents or teammates is only ever shown as a plain
 * label, description or tooltip string, never as trusted Markdown, so it can't carry command links.
 */
export interface Node {
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  /** A theme color id for the icon, e.g. `list.warningForeground`. */
  color?: string;
  contextValue?: string;
  /** The DevSync reference (C-…, L-…, D-…, U-…) that context-menu commands act on. */
  ref?: string;
  command?: { command: string; title: string; arguments?: unknown[] };
  children?: Node[];
  expanded?: boolean;
}

export class ListProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: Node[] = [];

  constructor(
    readonly viewId: string,
    private readonly load: () => Promise<Node[]>,
  ) {}

  /** The current top-level nodes (tests read them). */
  get items(): readonly Node[] {
    return this.roots;
  }

  async refresh(): Promise<void> {
    try {
      this.roots = await this.load();
    } catch (err) {
      this.roots = [{ label: errorText(err), icon: 'warning' }];
    }
    this.emitter.fire(undefined);
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const state = n.children?.length
      ? n.expanded === false ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(n.label, state);
    if (n.description !== undefined) item.description = n.description;
    if (n.tooltip !== undefined) item.tooltip = n.tooltip;
    if (n.icon) item.iconPath = n.color ? new vscode.ThemeIcon(n.icon, new vscode.ThemeColor(n.color)) : new vscode.ThemeIcon(n.icon);
    if (n.contextValue) item.contextValue = n.contextValue;
    if (n.command) item.command = n.command;
    return item;
  }

  getChildren(n?: Node): Node[] {
    return n ? n.children ?? [] : this.roots;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** "5 min ago" style times. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

/** One line of plain text, shortened. */
export function short(text: string | null | undefined, max = 120): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
