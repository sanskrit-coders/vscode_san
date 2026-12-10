import * as vscode from 'vscode';
import { deriveDirRows, escapeGlobLiteral, locatorViewHtml, shapeLocatorRows } from './locatorWebview';

export const LOCATOR_VIEW_ID = 'githubSan.locatorView';
const MAX_RESULTS = 200;
const DEBOUNCE_MS = 250;

function makeNonce(): string {
  return `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/**
 * Owns the Explorer "Locate" webview: an inline filter box over workspace
 * files (same interaction as the Repositories view filter). Typing searches
 * via `workspace.findFiles`; Enter opens the first match pinned and reveals
 * it in the Explorer tree, clicking opens a preview tab.
 */
export class LocatorViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private timer?: NodeJS.Timeout;
  private seq = 0;
  private pendingSearch?: vscode.CancellationTokenSource;

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = locatorViewHtml(makeNonce(), view.webview.cspSource);
    view.webview.onDidReceiveMessage(
      (message: { cmd?: string; value?: unknown; fsPath?: unknown; kind?: unknown; first?: unknown }) => {
        if (!message) {
          return;
        }
        if (message.cmd === 'search') {
          this.onSearch(String(message.value ?? ''));
        } else if (message.cmd === 'open' && typeof message.fsPath === 'string') {
          const kind = message.kind === 'dir' ? 'dir' : 'file';
          void this.openEntry(message.fsPath, kind, message.first === true);
        }
      },
    );
    this.post({ cmd: 'focusFilter' });
  }

  focusFilter(): void {
    void vscode.commands.executeCommand(`${LOCATOR_VIEW_ID}.focus`);
    this.post({ cmd: 'focusFilter' });
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private onSearch(rawValue: string): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingSearch?.cancel();
    const query = rawValue.trim().replace(/^[/\\]+/, '');
    if (!query) {
      this.post({ cmd: 'data', rows: [] });
      return;
    }
    const mySeq = ++this.seq;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runSearch(mySeq, query);
    }, DEBOUNCE_MS);
  }

  private async runSearch(seq: number, query: string): Promise<void> {
    const cts = new vscode.CancellationTokenSource();
    this.pendingSearch = cts;
    try {
      const literal = escapeGlobLiteral(query);
      // `findFiles` only returns files, so folders need a second probe for
      // files *under* matching directories, from which the distinct ancestor
      // directories named like the query are derived.
      const [fileUris, dirProbeUris] = await Promise.all([
        vscode.workspace.findFiles(`**/*${literal}*`, undefined, MAX_RESULTS, cts.token),
        vscode.workspace.findFiles(`**/${literal}*/**`, undefined, MAX_RESULTS, cts.token),
      ]);
      if (seq !== this.seq || cts.token.isCancellationRequested) {
        return;
      }
      const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
      const seenFiles = new Set(fileUris.map((uri) => uri.fsPath));
      const extraFiles = dirProbeUris.filter((uri) => !seenFiles.has(uri.fsPath));
      const dirRows = deriveDirRows(
        dirProbeUris.map((uri) => uri.fsPath),
        query,
        roots,
      );
      const fileRows = [
        ...shapeLocatorRows(
          fileUris.map((uri) => uri.fsPath),
          roots,
        ),
        ...shapeLocatorRows(
          extraFiles.map((uri) => uri.fsPath),
          roots,
        ),
      ];
      const rows = [...dirRows, ...fileRows].slice(0, MAX_RESULTS);
      this.post({
        cmd: 'data',
        rows,
        hint:
          rows.length === 0
            ? `No files or folders match "${query}".`
            : fileUris.length >= MAX_RESULTS || dirProbeUris.length >= MAX_RESULTS
              ? `Showing the first ${MAX_RESULTS} matches — keep typing to narrow down.`
              : undefined,
      });
    } catch {
      if (seq === this.seq) {
        this.post({ cmd: 'data', rows: [], hint: `Search failed for "${query}".` });
      }
    } finally {
      if (this.pendingSearch === cts) {
        this.pendingSearch = undefined;
      }
      cts.dispose();
    }
  }

  private async openEntry(fsPath: string, kind: 'file' | 'dir', first: boolean): Promise<void> {
    try {
      const uri = vscode.Uri.file(fsPath);
      if (kind === 'dir') {
        await vscode.commands.executeCommand('revealInExplorer', uri);
        return;
      }
      await vscode.commands.executeCommand('vscode.open', uri, { preview: !first });
      if (first) {
        await vscode.commands.executeCommand('revealInExplorer', uri);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Could not open ${fsPath}: ${detail}`);
    }
  }
}
