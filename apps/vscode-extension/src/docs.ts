import * as vscode from 'vscode';

/** Read-only documents (records, Updates, file context) under the `devsync` scheme: no "save changes?" prompts. */
export class Docs implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'devsync';
  private readonly content = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private seq = 0;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.content.get(uri.toString()) ?? '';
  }

  /** Show `text` as a Markdown document titled `title`. Keeps the last 50 documents. */
  async show(title: string, text: string): Promise<vscode.Uri> {
    const safe = title.replace(/[^\w.\- ]+/g, '-').slice(0, 80) || 'DevSync';
    const uri = vscode.Uri.from({ scheme: Docs.scheme, path: `/${safe}.md`, query: String(++this.seq) });
    this.content.set(uri.toString(), text);
    while (this.content.size > 50) {
      const first = this.content.keys().next().value;
      if (first === undefined) break;
      this.content.delete(first);
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    return uri;
  }

  /** The text last shown under `uri` (tests). */
  text(uri: vscode.Uri): string | undefined {
    return this.content.get(uri.toString());
  }

  dispose(): void {
    this.emitter.dispose();
    this.content.clear();
  }
}
