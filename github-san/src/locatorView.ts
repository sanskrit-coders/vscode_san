import * as vscode from 'vscode';
import {
  combineExcludePatterns,
  deriveDirRows,
  deriveDirRowsForRegex,
  escapeGlobInsensitiveLiteral,
  escapeGlobLiteral,
  locatorViewHtml,
  matchesLiteralQuery,
  parseRegexQuery,
  parseSequenceRegexQuery,
  regexProbePatterns,
  relativeToRoots,
  sequenceProbePatterns,
  shapeLocatorRows,
  toSlashes,
} from './locatorWebview';
import type { LocatorRow } from './locatorWebview';

export const LOCATOR_VIEW_ID = 'githubSan.locatorView';
const MAX_RESULTS = 200;
const DEBOUNCE_MS = 250;
const PREFILTER_CAP = 2000;

/**
 * Union of the effective `files.exclude` and `search.exclude` settings, so
 * Locate skips exactly what VS Code hides from file lists and search.
 * (`findFiles` with no explicit exclude only honors `files.exclude`.)
 */
function locateExcludePattern(): string | undefined {
  const filesExclude = vscode.workspace.getConfiguration('files').get<Record<string, unknown>>('exclude');
  const searchExclude = vscode.workspace.getConfiguration('search').get<Record<string, unknown>>('exclude');
  return combineExcludePatterns([filesExclude, searchExclude]);
}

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
      (
        message: { cmd?: string; value?: unknown; regex?: unknown; caseSensitive?: unknown; fsPath?: unknown; kind?: unknown; first?: unknown },
      ) => {
        if (!message) {
          return;
        }
        if (message.cmd === 'search') {
          this.onSearch(String(message.value ?? ''), message.regex === true, message.caseSensitive === true);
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

  private onSearch(rawValue: string, regexMode: boolean, caseSensitive: boolean): void {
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
    const slash = parseRegexQuery(rawValue.trim());
    const sequence = !slash && !regexMode ? parseSequenceRegexQuery(query) : null;
    const mySeq = ++this.seq;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (slash || regexMode) {
        void this.runRegexSearch(mySeq, slash ?? { source: query, flags: '' }, undefined, caseSensitive);
      } else if (sequence) {
        // Sequence queries are plain text, so they follow the Match Case
        // toggle like literal search (insensitive by default); character-
        // class probes keep recall under case-sensitive glob matching.
        void this.runRegexSearch(
          mySeq,
          sequence,
          sequenceProbePatterns(query, !caseSensitive),
          caseSensitive,
          true,
        );
      } else {
        void this.runLiteralSearch(mySeq, query, caseSensitive);
      }
    }, DEBOUNCE_MS);
  }

  private async runLiteralSearch(seq: number, query: string, caseSensitive: boolean): Promise<void> {
    const cts = new vscode.CancellationTokenSource();
    this.pendingSearch = cts;
    const exclude = locateExcludePattern();
    try {
      // Character-class probes when insensitive, since findFiles glob
      // matching is case-sensitive and plain probes would miss e.g.
      // `ahIndra/` for query `ahindra`.
      const literal = caseSensitive ? escapeGlobLiteral(query) : escapeGlobInsensitiveLiteral(query);
      // `findFiles` only returns files, so folders need a second probe for
      // files *under* matching directories, from which the distinct ancestor
      // directories named like the query are derived.
      const [fileUris, dirProbeUris] = await Promise.all([
        vscode.workspace.findFiles(`**/*${literal}*`, exclude, MAX_RESULTS, cts.token),
        vscode.workspace.findFiles(`**/${literal}*/**`, exclude, MAX_RESULTS, cts.token),
      ]);
      if (seq !== this.seq || cts.token.isCancellationRequested) {
        return;
      }
      const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
      const seenFiles = new Set(fileUris.map((uri) => uri.fsPath));
      const extraFiles = dirProbeUris.filter((uri) => !seenFiles.has(uri.fsPath));
      // Glob probe case behavior is not relied upon: when Match Case is on,
      // enforce it here over the workspace-relative paths.
      const keptFileUris = caseSensitive
        ? fileUris.filter((uri) => matchesLiteralQuery(uri.fsPath, roots, query, true))
        : fileUris;
      const keptExtraFiles = caseSensitive
        ? extraFiles.filter((uri) => matchesLiteralQuery(uri.fsPath, roots, query, true))
        : extraFiles;
      const dirRows = deriveDirRows(
        [...dirProbeUris, ...fileUris].map((uri) => uri.fsPath),
        query,
        roots,
        { caseSensitive },
      );
      const fileRows = [
        ...shapeLocatorRows(
          keptFileUris.map((uri) => uri.fsPath),
          roots,
        ),
        ...shapeLocatorRows(
          keptExtraFiles.map((uri) => uri.fsPath),
          roots,
        ),
      ];
      const rows = [...dirRows, ...fileRows].slice(0, MAX_RESULTS);
      const looksRegex = /[*?[\]()|+^$\\]/.test(query);
      this.post({
        cmd: 'data',
        rows,
        hint:
          rows.length === 0
            ? looksRegex
              ? `No files or folders match "${query}". Tip: enable the .* toggle or wrap in /…/ to search as a regular expression.`
              : `No files or folders match "${query}".`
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

  /**
   * Regex matching cannot be expressed as a glob, so enumerate a bounded file
   * listing once and filter workspace-relative paths in memory. Recall is
   * bounded by the listing cap (surfaced via the truncated hint); the same
   * listing doubles as the directory probe.
   */
  private async runRegexSearch(
    seq: number,
    parsed: { source: string; flags: string },
    probePatternsOverride?: readonly string[],
    caseSensitive = false,
    insensitiveByDefault = false,
  ): Promise<void> {
    // Match Case on strips any `i` flag; sequence (plain-text) queries gain
    // `i` when it is off, while explicit /pattern/flags keep their meaning.
    let effectiveFlags = parsed.flags.replace(/g/g, '');
    if (caseSensitive) {
      effectiveFlags = effectiveFlags.replace(/i/g, '');
    } else if (insensitiveByDefault && !effectiveFlags.includes('i')) {
      effectiveFlags += 'i';
    }
    let re: RegExp;
    try {
      re = new RegExp(parsed.source, effectiveFlags);
    } catch {
      if (seq === this.seq) {
        this.post({ cmd: 'data', rows: [], hint: `Invalid regular expression /${parsed.source}/${effectiveFlags}.` });
      }
      return;
    }
    const cts = new vscode.CancellationTokenSource();
    this.pendingSearch = cts;
    const exclude = locateExcludePattern();
    try {
      // Indexed probes per literal chunk (a file-name probe plus a
      // directory-contents probe each); matches are still decided by the
      // regex itself afterwards. Probing every chunk instead of only the
      // longest keeps multi-segment patterns recall-safe: each match only
      // needs to contain one probed chunk to be found.
      // Caveat: patterns whose every usable literal is optional
      // (alternations, quantified groups) can miss matches that omit them —
      // the truncation hint covers the bounded-recall cases.
      const patterns = probePatternsOverride ?? regexProbePatterns(parsed.source, effectiveFlags.includes('i'));
      const probedLists = await Promise.all(
        patterns.map((pattern) => vscode.workspace.findFiles(pattern, exclude, PREFILTER_CAP, cts.token)),
      );
      const seen = new Set<string>();
      const probed: vscode.Uri[] = [];
      let capped = false;
      for (const list of probedLists) {
        if (list.length >= PREFILTER_CAP) {
          capped = true;
        }
        for (const uri of list) {
          if (!seen.has(uri.fsPath)) {
            seen.add(uri.fsPath);
            probed.push(uri);
          }
        }
      }
      if (seq !== this.seq || cts.token.isCancellationRequested) {
        return;
      }
      const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
      const matches: string[] = [];
      for (const uri of probed) {
        re.lastIndex = 0;
        if (re.test(relativeToRoots(uri.fsPath, roots) ?? toSlashes(uri.fsPath))) {
          matches.push(uri.fsPath);
        }
      }
      const dirRows = deriveDirRowsForRegex(
        probed.map((uri) => uri.fsPath),
        re,
        roots,
      );
      const fileRows = shapeLocatorRows(matches, roots);
      const rows: LocatorRow[] = [...dirRows, ...fileRows].slice(0, MAX_RESULTS);
      this.post({
        cmd: 'data',
        rows,
        hint:
          rows.length === 0
            ? `No files or folders match /${parsed.source}/${effectiveFlags}.`
            : capped
              ? `Showing the first ${MAX_RESULTS} matches — keep typing to narrow down.`
              : undefined,
      });
    } catch {
      if (seq === this.seq) {
        this.post({ cmd: 'data', rows: [], hint: `Search failed for /${parsed.source}/${effectiveFlags}.` });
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
