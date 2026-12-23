/**
 * A small stand-in for the `vscode` module, enough to run the extension against a real daemon in Vitest.
 * Dialogs, inputs and pickers answer from queues the test fills; everything shown is recorded in `harness`.
 */
import { join } from 'node:path';

type Listener<T> = (e: T) => unknown;

export class EventEmitter<T> {
  private listeners: Array<Listener<T>> = [];
  readonly event = (l: Listener<T>) => {
    this.listeners.push(l);
    return { dispose: () => { this.listeners = this.listeners.filter((x) => x !== l); } };
  };
  fire(e: T): void {
    for (const l of [...this.listeners]) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export class Uri {
  private constructor(readonly scheme: string, readonly path: string, readonly query = '') {}
  static file(p: string): Uri {
    return new Uri('file', p);
  }
  static parse(s: string): Uri {
    const m = /^([a-z][\w+.-]*):(.*)$/i.exec(s);
    return m ? new Uri(m[1] ?? '', m[2] ?? '') : new Uri('file', s);
  }
  static from(c: { scheme: string; path: string; query?: string }): Uri {
    return new Uri(c.scheme, c.path, c.query ?? '');
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(base.scheme, join(base.path, ...parts));
  }
  get fsPath(): string {
    return this.path;
  }
  toString(): string {
    return `${this.scheme}:${this.path}${this.query ? `?${this.query}` : ''}`;
  }
}

export enum TreeItemCollapsibleState { None = 0, Collapsed = 1, Expanded = 2 }
export enum StatusBarAlignment { Left = 1, Right = 2 }
export enum ViewColumn { Active = -1, Beside = -2, One = 1 }
export enum ProgressLocation { SourceControl = 1, Window = 10, Notification = 15 }

export class ThemeColor {
  constructor(readonly id: string) {}
}
export class ThemeIcon {
  constructor(readonly id: string, readonly color?: ThemeColor) {}
}
export class TreeItem {
  description?: string;
  tooltip?: string;
  iconPath?: ThemeIcon;
  contextValue?: string;
  command?: unknown;
  constructor(readonly label: string, readonly collapsibleState: TreeItemCollapsibleState) {}
}

export interface FakeStatusItem { text: string; tooltip: string; command: string; visible: boolean; show(): void; hide(): void; dispose(): void }
export interface FakePanel {
  title: string;
  disposed: boolean;
  posted: unknown[];
  webview: { html: string; cspSource: string; asWebviewUri(u: Uri): Uri; postMessage(m: unknown): Promise<boolean>; onDidReceiveMessage: (l: Listener<unknown>) => { dispose(): void } };
  /** What the webview script would send. */
  send(m: unknown): void;
  reveal(): void;
  onDidDispose: (l: Listener<void>) => { dispose(): void };
  dispose(): void;
}

type Answer = string | undefined;
type QuickPickItem = { label: string; [k: string]: unknown };

export const harness = {
  settings: {} as Record<string, unknown>,
  messages: [] as Array<{ level: 'info' | 'warning' | 'error'; text: string; modal: boolean }>,
  /** Answers for showInformation/Warning/ErrorMessage, in order; when empty the message is dismissed. */
  answers: [] as Answer[],
  inputs: [] as Answer[],
  /** Picks a quick-pick item by label (substring), in order. */
  picks: [] as Array<string | undefined>,
  statusItems: [] as FakeStatusItem[],
  panels: [] as FakePanel[],
  shownDocs: [] as Array<{ uri: Uri; text: string }>,
  terminals: [] as Array<{ name: string; cwd: string; shellPath: string; shellArgs: string[]; env: Record<string, string> }>,
  opened: [] as string[],
  executed: [] as string[],
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  providers: new Map<string, { provideTextDocumentContent(u: Uri): string }>(),
  saved: new EventEmitter<{ uri: Uri }>(),
  folders: new EventEmitter<unknown>(),
  config: new EventEmitter<{ affectsConfiguration(s: string): boolean }>(),
  reset(): void {
    this.settings = {};
    this.messages = [];
    this.answers = [];
    this.inputs = [];
    this.picks = [];
    this.statusItems = [];
    this.panels = [];
    this.shownDocs = [];
    this.terminals = [];
    this.opened = [];
    this.executed = [];
    this.commands.clear();
    this.providers.clear();
    workspace.workspaceFolders = [];
  },
};

function message(level: 'info' | 'warning' | 'error') {
  return async (text: string, ...rest: unknown[]): Promise<Answer> => {
    const opts = rest[0] !== null && typeof rest[0] === 'object' ? (rest[0] as { modal?: boolean }) : null;
    const buttons = rest.filter((r): r is string => typeof r === 'string');
    harness.messages.push({ level, text, modal: opts?.modal === true });
    if (buttons.length === 0) return undefined;
    const a = harness.answers.shift();
    return a !== undefined && buttons.includes(a) ? a : undefined;
  };
}

export const window = {
  activeTextEditor: undefined as undefined | { document: { uri: Uri } },
  createStatusBarItem(): FakeStatusItem {
    const s: FakeStatusItem = {
      text: '', tooltip: '', command: '', visible: false,
      show() { s.visible = true; }, hide() { s.visible = false; }, dispose() { s.visible = false; },
    };
    harness.statusItems.push(s);
    return s;
  },
  createTreeView: () => ({ dispose() {} }),
  showInformationMessage: message('info'),
  showWarningMessage: message('warning'),
  showErrorMessage: message('error'),
  showInputBox: async () => harness.inputs.shift(),
  async showQuickPick<T extends QuickPickItem>(items: T[] | Promise<T[]>): Promise<T | undefined> {
    const want = harness.picks.shift();
    if (want === undefined) return undefined;
    return (await items).find((i) => i.label.includes(want));
  },
  withProgress: <T>(_o: unknown, task: (p: { report(): void }, t: { isCancellationRequested: boolean }) => Promise<T>) => task({ report() {} }, { isCancellationRequested: false }),
  createWebviewPanel(_type: string, title: string): FakePanel {
    const received = new EventEmitter<unknown>();
    const disposed = new EventEmitter<void>();
    const panel: FakePanel = {
      title, disposed: false, posted: [],
      webview: {
        html: '', cspSource: 'vscode-resource:',
        asWebviewUri: (u: Uri) => Uri.from({ scheme: 'vscode-resource', path: u.path }),
        postMessage: async (m: unknown) => {
          panel.posted.push(m);
          return true;
        },
        onDidReceiveMessage: received.event,
      },
      send: (m) => received.fire(m),
      reveal() {},
      onDidDispose: disposed.event,
      dispose() {
        if (panel.disposed) return;
        panel.disposed = true;
        disposed.fire();
      },
    };
    harness.panels.push(panel);
    return panel;
  },
  async showTextDocument(doc: Uri | { uri: Uri; getText(): string }) {
    if (doc instanceof Uri) {
      harness.opened.push(doc.fsPath);
      return {};
    }
    harness.shownDocs.push({ uri: doc.uri, text: doc.getText() });
    return {};
  },
  createTerminal(o: { name: string; cwd: string; shellPath: string; shellArgs: string[]; env: Record<string, string> }) {
    harness.terminals.push(o);
    return { show() {}, dispose() {} };
  },
};

export const workspace = {
  workspaceFolders: [] as Array<{ name: string; uri: Uri }>,
  getConfiguration: (section: string) => ({
    get: <T>(key: string): T | undefined => harness.settings[`${section}.${key}`] as T | undefined,
  }),
  onDidSaveTextDocument: harness.saved.event,
  onDidChangeWorkspaceFolders: harness.folders.event,
  onDidChangeConfiguration: harness.config.event,
  registerTextDocumentContentProvider(scheme: string, p: { provideTextDocumentContent(u: Uri): string }) {
    harness.providers.set(scheme, p);
    return { dispose: () => harness.providers.delete(scheme) };
  },
  async openTextDocument(uri: Uri) {
    const p = harness.providers.get(uri.scheme);
    const text = p ? p.provideTextDocumentContent(uri) : '';
    return { uri, getText: () => text };
  },
};

export const commands = {
  registerCommand(id: string, f: (...args: unknown[]) => unknown) {
    harness.commands.set(id, f);
    return { dispose: () => harness.commands.delete(id) };
  },
  async executeCommand(id: string, ...args: unknown[]) {
    harness.executed.push(id);
    const f = harness.commands.get(id);
    return f ? f(...args) : undefined;
  },
};

export const env = {
  openExternal: async (u: Uri) => {
    harness.opened.push(u.toString());
    return true;
  },
};

/** An ExtensionContext with in-memory state. */
export function fakeContext(extensionPath: string) {
  const memento = () => {
    const m = new Map<string, unknown>();
    return { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => { m.set(k, v); }, keys: () => [...m.keys()] };
  };
  return { subscriptions: [] as Array<{ dispose(): void }>, globalState: memento(), workspaceState: memento(), extensionUri: Uri.file(extensionPath) };
}
