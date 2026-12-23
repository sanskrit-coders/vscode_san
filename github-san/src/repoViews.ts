import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildGitRevUriParts, GIT_REV_SCHEME, parseGitRevQuery } from './diffPathSupport';
import { ChangeFileRef, orderRepoFilesLikeTree } from './diffNavSupport';
import {
  inspectRepoCommitState,
  pushRepoAndSubmodules,
  stageAndCommit,
  syncRepoWithAutoCommit,
} from './commitPushSupport';
import { fetchAndIntegrateRemote } from './submodulePushSupport';
import { FileCommit, getFileContentAtCommit, listSyncCommits } from './gitHistorySupport';
import {
  formatFailureSummary,
  hasFailures,
  pushPendingSubmodules,
} from './submodulePushSupport';
import {
  buildCommitSummary,
  buildRepoTree,
  discoverRepos,
  fileUnderSubdir,
  getRepoStatus,
  mapLimit,
  matchScope,
  RepoDirNode,
  RepoSyncState,
  scopeSubdir,
} from './repoStatusSupport';
import {
  changesViewHtml,
  flattenRepoTrees,
  repoTooltipText,
  repoViewHtml,
  RepoRow,
} from './repoWebview';

const STATUS_WORDS: Record<string, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Unmerged',
  '?': 'Untracked',
};

function statusLetterOf(x: string, y: string): string {
  if (x === '?' && y === '?') {
    return 'U';
  }
  return y !== ' ' ? y : x;
}

/** Compact one-line repo summary: `main ↑2 ↓1 ●1 ~2 ?3`. */
export function repoSummary(state: RepoSyncState): string {
  const parts: string[] = [];
  if (state.detached) {
    parts.push('detached');
  } else if (state.branch) {
    parts.push(state.branch);
  }
  if (state.ahead > 0) {
    parts.push(`↑${state.ahead}`);
  }
  if (state.behind > 0) {
    parts.push(`↓${state.behind}`);
  }
  if (!state.hasUpstream && !state.detached) {
    parts.push('no-upstream');
  }
  if (state.staged > 0) {
    parts.push(`●${state.staged}`);
  }
  if (state.unstaged > 0) {
    parts.push(`~${state.unstaged}`);
  }
  if (state.untracked > 0) {
    parts.push(`?${state.untracked}`);
  }
  if (parts.length === 0) {
    return 'clean';
  }
  return parts.join(' ');
}

function repoDot(state: RepoSyncState): RepoRow['dot'] {
  const dirty = state.files.length > 0;
  if (state.ahead > 0 && state.behind > 0) {
    return 'diverged';
  }
  if (state.behind > 0) {
    return 'behind';
  }
  if (dirty || state.ahead > 0) {
    return 'dirty';
  }
  if (state.hasUpstream) {
    return 'clean';
  }
  return '';
}

function workspaceOf(fsPath: string, roots: string[]): string | null {
  for (const root of roots) {
    if (fsPath === root || fsPath.startsWith(root + path.sep)) {
      return root;
    }
  }
  return null;
}

/** Short label for a scope path, relative to its workspace folder when possible. */
export function scopeLabel(scope: string, roots: string[]): string {
  const ws = workspaceOf(scope, roots);
  if (ws) {
    const rel = path.relative(ws, scope);
    if (!rel) {
      return path.basename(ws);
    }
    return rel;
  }
  return scope;
}

function depthOf(fsPath: string): number {
  return fsPath.split(path.sep).length;
}

/**
 * Shows a failure message with a Retry button; choosing it re-runs the
 * failed action. Callers must handle their own errors so the fire-and-forget
 * retry cannot produce unhandled rejections.
 */
export async function showErrorWithRetry(message: string, retry: () => void): Promise<void> {
  const pick = await vscode.window.showErrorMessage(message, 'Retry');
  if (pick === 'Retry') {
    retry();
  }
}

interface BuiltInGitApiLike {
  getRepository?(uri: vscode.Uri): unknown;
}

/**
 * Nudges the built-in Git extension to refresh one repository. Must stay
 * repo-scoped: core registers `git.refresh` as repository-scoped, so calling
 * it bare pops an untitled "Choose a repository" picker whenever more than
 * one repository is open. When core has no matching repository open we skip
 * the call entirely — core still refreshes itself through its file watchers,
 * and our own views refresh via `refreshStatuses()`.
 */
export async function refreshBuiltInGitRepo(repoRoot: string): Promise<void> {
  try {
    const gitExtension = vscode.extensions.getExtension<{
      getAPI?: (version: number) => BuiltInGitApiLike | undefined | null;
    }>('vscode.git');
    if (!gitExtension) {
      return;
    }
    const api = gitExtension.isActive
      ? gitExtension.exports?.getAPI?.(1)
      : (await gitExtension.activate())?.getAPI?.(1);
    if (typeof api?.getRepository !== 'function') {
      return;
    }
    if (!api.getRepository(vscode.Uri.file(repoRoot))) {
      return;
    }
    await vscode.commands.executeCommand('git.refresh', vscode.Uri.file(repoRoot));
  } catch {
    // Best-effort only; never fail a push/pull/sync over a view refresh.
  }
}

function isUnderScope(repoRoot: string, scope: string | null): boolean {
  return matchScope(repoRoot, scope) !== 'none';
}

function makeNonce(): string {
  return `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

class RepoWebviewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    const nonce = makeNonce();
    view.webview.html = repoViewHtml(nonce, view.webview.cspSource);
    view.webview.onDidReceiveMessage((message: { cmd?: string; command?: string; args?: unknown[] }) => {
      if (message?.cmd === 'runCommand' && typeof message.command === 'string') {
        void vscode.commands.executeCommand(message.command, ...(message.args ?? []));
      }
    });
  }

  post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  focusFilter(): void {
    void vscode.commands.executeCommand('githubSan.repoTreeView.focus');
    this.post({ cmd: 'focusFilter' });
  }
}

class ChangesWebviewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(private readonly controller: RepoScopeController) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    const nonce = makeNonce();
    view.webview.html = changesViewHtml(nonce, view.webview.cspSource);
    view.webview.onDidReceiveMessage((message: { cmd?: string; command?: string; args?: unknown[]; value?: unknown; push?: unknown; message?: unknown }) => {
      if (!message) {
        return;
      }
      if (message.cmd === 'runCommand' && typeof message.command === 'string') {
        void vscode.commands.executeCommand(message.command, ...(message.args ?? []));
        return;
      }
      if (message.cmd === 'message') {
        this.controller.setCommitMessage(String(message.value ?? ''));
        return;
      }
      if (message.cmd === 'commit') {
        this.controller.setCommitMessage(String(message.message ?? ''));
        void this.controller.commitScope(Boolean(message.push));
      }
    });
    this.controller.pushChangesData();
  }

  post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }
}

interface ChangesEntry {
  repoRoot: string;
  label: string;
  state: RepoSyncState;
  ahead: FileCommit[];
  behind: FileCommit[];
}

/**
 * Owns the Repositories + Changes webview side bars: repo discovery, sync/change
 * status, directory scoping, and scope-wide commit/push.
 */
export class RepoScopeController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly repoWebview = new RepoWebviewProvider();
  private readonly changesWebview: ChangesWebviewProvider;
  private workspaceRoots: string[] = [];
  private repos: string[] = [];
  private statuses = new Map<string, RepoSyncState>();
  private treesByRoot = new Map<string, RepoDirNode>();
  private scope: string | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing = false;
  private refreshPending = false;
  private commitInFlight = false;
  private lastSuggestedMessage = '';
  private currentMessage = '';
  private lastCommitEntries: Array<{ label: string; files: number }> = [];
  private lastChangesPayload: {
    repos: Array<{
      repoRoot: string;
      files: Array<{ path: string }>;
    }>;
    scopeLabel: string;
    suggestion: string;
    emptyText: string;
  } | null = null;

  constructor(context: vscode.ExtensionContext) {
    this.changesWebview = new ChangesWebviewProvider(this);
    this.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(GIT_REV_SCHEME, {
        async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
          const parsed = parseGitRevQuery(uri.query);
          if (!parsed || parsed.rev === 'EMPTY') {
            return '';
          }
          try {
            const at = await getFileContentAtCommit(parsed.repoRoot, parsed.rev, parsed.relPath);
            return at.found ? at.content : '';
          } catch {
            return '';
          }
        },
      }),
      vscode.window.registerWebviewViewProvider('githubSan.repoTreeView', this.repoWebview, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.registerWebviewViewProvider('githubSan.changesView', this.changesWebview, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          this.scheduleStatusRefresh(750);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.rescan()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('githubSan.repoTreeDepth') ||
          event.affectsConfiguration('githubSan.repoTreeMaxRepos')
        ) {
          void this.rescan();
        }
      }),
    );
    context.subscriptions.push(this);
    this.attachGitListener(context);
    void this.rescan();
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const sub of this.subscriptions) {
      sub.dispose();
    }
    this.subscriptions.length = 0;
  }

  setScope(fsPath: string | null): void {
    this.scope = fsPath ? path.resolve(fsPath) : null;
    void vscode.commands.executeCommand('setContext', 'githubSan.repoScopeActive', this.scope !== null);
    this.pushRepoData();
    void this.renderChanges();
  }

  clearScope(): void {
    this.setScope(null);
  }

  setCommitMessage(value: string): void {
    this.currentMessage = value;
  }

  resetCommitMessage(): void {
    this.currentMessage = this.lastSuggestedMessage;
    this.changesWebview.post({ cmd: 'setMessage', value: this.lastSuggestedMessage });
  }

  focusCommitMessage(): void {
    void vscode.commands.executeCommand('githubSan.changesView.focus');
    this.changesWebview.post({ cmd: 'focusMessage' });
  }

  async rescan(): Promise<void> {
    this.workspaceRoots = (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => path.resolve(folder.uri.fsPath));
    const config = vscode.workspace.getConfiguration('githubSan');
    const maxDepth = config.get<number>('repoTreeDepth', 6);
    const maxRepos = config.get<number>('repoTreeMaxRepos', 300);
    const found: string[] = [];
    for (const root of this.workspaceRoots) {
      found.push(...discoverRepos(root, maxDepth));
    }
    this.repos = [...new Set(found)].sort().slice(0, Math.max(1, maxRepos));
    if (this.scope && !this.repos.some((r) => isUnderScope(r, this.scope))) {
      this.scope = null;
    }
    await this.refreshStatuses();
  }

  async refreshStatuses(): Promise<void> {
    if (this.refreshing) {
      this.refreshPending = true;
      return;
    }
    this.refreshing = true;
    try {
      const results = await mapLimit(this.repos, 8, async (repoRoot) => {
        try {
          return { repoRoot, state: await getRepoStatus(repoRoot) };
        } catch {
          return null;
        }
      });
      const next = new Map<string, RepoSyncState>();
      for (const result of results) {
        if (result) {
          next.set(result.repoRoot, result.state);
        }
      }
      for (const [root, state] of this.statuses) {
        if (!next.has(root) && this.repos.includes(root)) {
          next.set(root, state);
        }
      }
      this.statuses = next;
      this.pushRepoData();
      await this.renderChanges();
    } finally {
      this.refreshing = false;
      if (this.refreshPending) {
        this.refreshPending = false;
        void this.refreshStatuses();
      }
    }
  }

  scheduleStatusRefresh(delayMs = 2000): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshStatuses();
    }, delayMs);
  }

  reposUnderScope(): string[] {
    return this.repos.filter((r) => isUnderScope(r, this.scope));
  }

  expandAllRepos(): void {
    this.repoWebview.post({ cmd: 'expandAll' });
  }

  collapseAllRepos(): void {
    this.repoWebview.post({ cmd: 'collapseAll' });
  }

  findRepo(): void {
    this.repoWebview.focusFilter();
  }

  private pushRepoData(): void {
    const trees = new Map<string, RepoDirNode>();
    const summaries = new Map<string, { summary: string; tooltip: string; dot: '' | 'dirty' | 'clean' | 'behind' | 'diverged' }>();
    for (const repoRoot of this.repos) {
      const state = this.statuses.get(repoRoot);
      if (!state) {
        continue;
      }
      const summary = repoSummary(state);
      summaries.set(repoRoot, {
        summary,
        tooltip: repoTooltipText(repoRoot, summary),
        dot: repoDot(state),
      });
    }
    const byRoot = new Map<string, string[]>();
    for (const repo of this.repos) {
      const ws = workspaceOf(repo, this.workspaceRoots) ?? this.workspaceRoots[0];
      if (!ws) {
        continue;
      }
      const list = byRoot.get(ws) ?? [];
      list.push(repo);
      byRoot.set(ws, list);
    }
    for (const [ws, list] of byRoot) {
      trees.set(ws, buildRepoTree(ws, list));
    }
    this.treesByRoot = trees;
    this.repoWebview.post({
      cmd: 'data',
      rows: flattenRepoTrees(this.workspaceRoots, trees, summaries, this.scope),
      scope: this.scope,
    });
  }

  private async renderChanges(): Promise<void> {
    const scope = this.scope;
    const candidates = this.reposUnderScope()
      .map((repoRoot) => ({ repoRoot, state: this.statuses.get(repoRoot), match: matchScope(repoRoot, scope) }))
      .filter(
        (e): e is { repoRoot: string; state: RepoSyncState; match: 'full' | 'partial' } =>
          Boolean(e.state && (e.state.files.length > 0 || e.state.ahead > 0 || e.state.behind > 0)),
      );
    const withSync = await mapLimit(candidates, 8, async (e) => {
      const subRel = e.match === 'partial' && scope ? scopeSubdir(e.repoRoot, scope) : '';
      const files = subRel ? e.state.files.filter((f) => fileUnderSubdir(f, subRel)) : e.state.files;
      let ahead: FileCommit[] = [];
      let behind: FileCommit[] = [];
      if (e.state.ahead > 0 || e.state.behind > 0) {
        try {
          const sync = await listSyncCommits(e.repoRoot, 50, subRel ? [subRel] : []);
          ahead = sync.ahead;
          behind = sync.behind;
        } catch {
          ahead = [];
          behind = [];
        }
      }
      return { ...e, files, ahead, behind };
    });
    const visible = withSync.filter((e) => e.files.length > 0 || e.ahead.length > 0 || e.behind.length > 0);
    const entries = visible.map((e) => {
      const partial = e.match === 'partial';
      return {
        repoRoot: e.repoRoot,
        label: this.repoLabel(e.repoRoot),
        summary: repoSummary({
          ...e.state,
          files: e.files,
          ahead: partial ? e.ahead.length : e.state.ahead,
          behind: partial ? e.behind.length : e.state.behind,
        }),
        files: e.files.map((f) => ({
          path: f.path,
          letter: statusLetterOf(f.x, f.y),
          statusWord: STATUS_WORDS[statusLetterOf(f.x, f.y)] ?? statusLetterOf(f.x, f.y),
          absPath: path.join(e.repoRoot, ...f.path.split('/')),
        })),
        ahead: e.ahead,
        behind: e.behind,
        aheadTotal: partial ? e.ahead.length : e.state.ahead,
        behindTotal: partial ? e.behind.length : e.state.behind,
      };
    });
    const scopeCount = this.reposUnderScope().length;
    this.lastCommitEntries = entries.map((e) => ({ label: e.label, files: e.files.length }));
    const freshSuggestion = buildCommitSummary(this.lastCommitEntries);
    if (this.currentMessage.trim() === '' || this.currentMessage === this.lastSuggestedMessage) {
      this.currentMessage = freshSuggestion;
      this.changesWebview.post({ cmd: 'setMessage', value: freshSuggestion });
    }
    this.lastSuggestedMessage = freshSuggestion;
    this.lastChangesPayload = {
      repos: entries,
      scopeLabel: scope ? `Scope: ${scopeLabel(scope, this.workspaceRoots)}` : 'All repositories',
      suggestion: freshSuggestion,
      emptyText: scope
        ? `No changes under this scope (${scopeCount} repo(s) in scope, all clean and up to date).`
        : 'Working tree is clean.',
    };
    this.changesWebview.post({ cmd: 'data', ...this.lastChangesPayload });
  }

  /** Re-send the last Changes payload (e.g. when the webview re-resolves). */
  pushChangesData(): void {
    if (this.lastChangesPayload) {
      this.changesWebview.post({ cmd: 'data', ...this.lastChangesPayload });
    }
  }

  /** Ordered changed files currently visible in the Changes view. */
  getOrderedChangedFiles(): ChangeFileRef[] {
    if (this.lastChangesPayload) {
      return orderRepoFilesLikeTree(this.lastChangesPayload.repos);
    }
    const repos = this.reposUnderScope()
      .map((repoRoot) => ({ repoRoot, files: this.statuses.get(repoRoot)?.files ?? [] }))
      .filter((r) => r.files.length > 0);
    return orderRepoFilesLikeTree(repos);
  }

  private repoLabel(repoRoot: string): string {
    const ws = workspaceOf(repoRoot, this.workspaceRoots);
    if (ws) {
      const rel = path.relative(ws, repoRoot);
      if (rel && rel !== '.') {
        return this.workspaceRoots.length > 1 ? `${path.basename(ws)}/${rel}` : rel;
      }
      return path.basename(ws);
    }
    return repoRoot;
  }

  async openChange(repoRoot: string, relPath: string, preview = true): Promise<void> {
    const absPath = path.join(repoRoot, ...relPath.split('/'));
    let head = '';
    try {
      const at = await getFileContentAtCommit(repoRoot, 'HEAD', relPath);
      head = at.found ? at.content : '';
    } catch {
      head = '';
    }
    const existsOnDisk = fs.existsSync(absPath);
    if (!head && !existsOnDisk) {
      vscode.window.showWarningMessage(`No content available for ${relPath}.`);
      return;
    }
    const base = path.basename(relPath);
    const leftParts = buildGitRevUriParts(repoRoot, relPath, head ? 'HEAD' : 'EMPTY');
    const leftUri = vscode.Uri.from(leftParts);
    const rightUri = existsOnDisk
      ? vscode.Uri.file(absPath)
      : vscode.Uri.from(buildGitRevUriParts(repoRoot, relPath, 'EMPTY'));
    await vscode.commands.executeCommand(
      'vscode.diff',
      leftUri,
      rightUri,
      `${base} (HEAD ↔ working tree)`,
      { preview },
    );
  }

  async openSource(repoRoot: string, relPath: string): Promise<void> {
    const absPath = path.join(repoRoot, ...relPath.split('/'));
    if (!fs.existsSync(absPath)) {
      let cur = path.dirname(absPath);
      while (cur && !fs.existsSync(cur) && cur !== path.dirname(cur)) {
        cur = path.dirname(cur);
      }
      vscode.window.showWarningMessage(`Path does not exist on disk: ${relPath}`);
      if (cur && fs.existsSync(cur)) {
        await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(cur));
      }
      return;
    }
    const uri = vscode.Uri.file(absPath);
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) {
      // Reveal/select the folder in the Explorer view.
      await vscode.commands.executeCommand('revealInExplorer', uri);
      return;
    }
    await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
    await vscode.commands.executeCommand('revealInExplorer', uri);
  }

  async renamePath(repoRoot: string, relPath: string): Promise<void> {
    const absPath = path.join(repoRoot, ...relPath.split('/'));
    if (!fs.existsSync(absPath)) {
      vscode.window.showWarningMessage(`Path does not exist on disk: ${relPath}`);
      return;
    }
    const base = path.basename(absPath);
    const isDir = fs.statSync(absPath).isDirectory();
    const newName = await vscode.window.showInputBox({
      title: isDir ? 'Rename Folder' : 'Rename File',
      prompt: `New name for ${relPath}`,
      value: base,
      valueSelection: [0, base.lastIndexOf('.') > 0 && !isDir ? base.lastIndexOf('.') : base.length],
    });
    if (newName === undefined || newName === base || newName.trim() === '') {
      return;
    }
    if (newName.includes('/') || newName.includes('\\')) {
      vscode.window.showErrorMessage('Name must not contain path separators.');
      return;
    }
    const target = path.join(path.dirname(absPath), newName);
    if (fs.existsSync(target)) {
      vscode.window.showErrorMessage(`Target already exists: ${target}`);
      return;
    }
    try {
      await vscode.workspace.fs.rename(vscode.Uri.file(absPath), vscode.Uri.file(target), { overwrite: false });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Rename failed: ${detail}`);
      return;
    }
    this.scheduleStatusRefresh(300);
    await refreshBuiltInGitRepo(repoRoot);
  }

  /** Commit (and optionally push) every repo under the scope with work to do. */
  async commitScope(push: boolean, messageOverride?: string): Promise<void> {
    if (this.commitInFlight) {
      vscode.window.showInformationMessage('Commit / Push is already in progress.');
      return;
    }
    this.commitInFlight = true;
    try {
      await this.runCommitScope(push, messageOverride);
    } finally {
      this.commitInFlight = false;
    }
  }

  private async runCommitScope(push: boolean, messageOverride?: string): Promise<void> {
    const underScope = this.reposUnderScope();
    const dirty = underScope.filter((r) => (this.statuses.get(r)?.files.length ?? 0) > 0);
    const pushable = underScope.filter((r) => {
      const state = this.statuses.get(r);
      return state && (state.files.length > 0 || state.ahead > 0 || (!state.hasUpstream && !state.initialCommit));
    });
    const targets = push ? pushable : dirty;
    if (targets.length === 0) {
      vscode.window.showInformationMessage(
        push ? 'Everything is clean and up to date under this scope.' : 'No changes to commit under this scope.',
      );
      return;
    }
    const message = (messageOverride ?? this.currentMessage).trim();
    if (!message) {
      vscode.window.showWarningMessage('Type a commit message in the Github-san box above, then Commit again.');
      await vscode.commands.executeCommand('githubSan.changesView.focus');
      this.changesWebview.post({ cmd: 'focusMessage' });
      return;
    }
    this.currentMessage = message;
    const ordered = [...targets].sort((a, b) => depthOf(b) - depthOf(a));
    const committed: string[] = [];
    const commitFailed: string[] = [];
    const pushed: string[] = [];
    const pushFailed: string[] = [];
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Commit${push ? ' & Push' : ''} (${ordered.length} repo(s))`,
        cancellable: true,
      },
      async (progress, token) => {
        const isCancelled = (): boolean => token.isCancellationRequested;
        for (const repoRoot of ordered) {
          if (isCancelled()) {
            throw new Error('Commit cancelled.');
          }
          const state = this.statuses.get(repoRoot);
          if (!state || state.files.length === 0) {
            continue;
          }
          progress.report({ message: `Committing ${path.basename(repoRoot)}...` });
          try {
            const result = await stageAndCommit(repoRoot, message, {
              isCancelled,
              onProgress: (msg) => progress.report({ message: msg }),
            });
            if (result.committed) {
              committed.push(repoRoot);
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            commitFailed.push(`${path.basename(repoRoot)}: ${detail}`);
          }
        }
        if (push) {
          for (const repoRoot of ordered) {
            if (isCancelled()) {
              throw new Error('Push cancelled.');
            }
            const fresh = await inspectRepoCommitState(repoRoot).catch(() => null);
            if (!fresh || (fresh.aheadCount === 0 && !fresh.needsInitialPush && !committed.includes(repoRoot))) {
              continue;
            }
            progress.report({ message: `Pushing ${path.basename(repoRoot)}...` });
            try {
              await pushRepoAndSubmodules(repoRoot, fresh, {
                isCancelled,
                onProgress: (msg) => progress.report({ message: msg }),
              });
              pushed.push(repoRoot);
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              pushFailed.push(`${path.basename(repoRoot)}: ${detail}`);
            }
          }
        }
      },
    ).then(
      () => undefined,
      (err) => {
        const detail = err instanceof Error ? err.message : String(err);
        if (!/cancelled/i.test(detail)) {
          void showErrorWithRetry(`Commit${push ? ' & Push' : ''} failed: ${detail}`, () =>
            void this.commitScope(push),
          );
        }
      },
    );
    const summary: string[] = [];
    if (committed.length > 0) {
      summary.push(`committed ${committed.length}`);
    }
    if (pushed.length > 0) {
      summary.push(`pushed ${pushed.length}`);
    }
    const failures = [...commitFailed, ...pushFailed].filter((f) => !/cancelled/i.test(f));
    if (failures.length > 0) {
      await showErrorWithRetry(
        `Commit${push ? ' & Push' : ''} finished with ${failures.length} failure(s): ${failures.slice(0, 3).join('; ')}${failures.length > 3 ? '…' : ''}`,
        () => void this.commitScope(push),
      );
    } else if (summary.length > 0) {
      vscode.window.showInformationMessage(`Done: ${summary.join(', ')} (${ordered.length} repo(s) in scope).`);
      this.currentMessage = '';
      this.changesWebview.post({ cmd: 'setMessage', value: '' });
    } else {
      vscode.window.showInformationMessage('Nothing to do — all repositories are clean.');
    }
    await this.refreshStatuses();
    for (const repoRoot of ordered) {
      await refreshBuiltInGitRepo(repoRoot);
    }
  }

  /** Fetch + pull the upstream into one repository (works for submodules too). */
  async pullRepo(repoRoot: string): Promise<void> {
    const name = path.basename(repoRoot);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Pulling ${name}` },
        async (progress, token) => {
          // Never a bare `git pull`: without a configured pull strategy Git
          // refuses divergent branches ("Need to specify how to reconcile"),
          // and merges would violate the rebase-only rule. Route through the
          // same fetch+rebase integrator the push paths use (aborts cleanly,
          // auto-resolves safe submodule-pointer conflicts).
          await fetchAndIntegrateRemote(repoRoot, {
            onProgress: (msg) => progress.report({ message: msg }),
            isCancelled: () => token.isCancellationRequested,
          });
        },
      );
      vscode.window.showInformationMessage(`Pulled ${name}.`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (/uncommitted changes/i.test(detail)) {
        const picked = await vscode.window.showErrorMessage(
          `Pull failed in ${name}: ${detail}`,
          'Commit & Sync',
          'Retry',
        );
        if (picked === 'Commit & Sync') {
          void this.syncRepo(repoRoot);
          return;
        }
        if (picked === 'Retry') {
          void this.pullRepo(repoRoot);
          return;
        }
      } else {
        await showErrorWithRetry(`Pull failed in ${name}: ${detail}`, () => void this.pullRepo(repoRoot));
      }
    }
    await this.refreshStatuses();
    await refreshBuiltInGitRepo(repoRoot);
  }

  /** Push one repository (including ahead submodules bottom-up). */
  async pushRepo(repoRoot: string): Promise<void> {
    const name = path.basename(repoRoot);
    try {
      let pushed = false;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Pushing ${name}`, cancellable: true },
        async (progress, token) => {
          const isCancelled = (): boolean => token.isCancellationRequested;
          const fresh = await inspectRepoCommitState(repoRoot);
          if (fresh.aheadCount > 0 || fresh.needsInitialPush) {
            progress.report({ message: `Pushing ${name}...` });
            await pushRepoAndSubmodules(repoRoot, fresh, {
              isCancelled,
              onProgress: (msg) => progress.report({ message: msg }),
            });
            pushed = true;
          } else {
            const subRes = await pushPendingSubmodules(repoRoot, {
              mode: 'always',
              isCancelled,
              onProgress: (msg) => progress.report({ message: msg }),
            });
            if (hasFailures(subRes)) {
              throw new Error(formatFailureSummary(subRes));
            }
            pushed = subRes.pushedSubmodules.length > 0;
          }
        },
      ).then(undefined, (err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        if (!/cancelled/i.test(detail)) {
          throw new Error(detail);
        }
      });
      vscode.window.showInformationMessage(pushed ? `Pushed ${name}.` : `Nothing to push in ${name}.`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await showErrorWithRetry(`Push failed in ${name}: ${detail}`, () => void this.pushRepo(repoRoot));
    }
    await this.refreshStatuses();
    await refreshBuiltInGitRepo(repoRoot);
  }

  /** Pull, push, or sync every repository under `fsPath` bottom-up. */
  async runUnder(fsPath: string, action: 'pull' | 'push' | 'sync'): Promise<void> {
    const targets = this.repos
      .filter((r) => isUnderScope(r, fsPath))
      .sort((a, b) => depthOf(b) - depthOf(a));
    if (targets.length === 0) {
      vscode.window.showInformationMessage('No repositories found under this folder.');
      return;
    }
    if (targets.length === 1) {
      if (action === 'pull') return this.pullRepo(targets[0]);
      if (action === 'push') return this.pushRepo(targets[0]);
      return this.syncRepo(targets[0]);
    }
    const verb = action === 'pull' ? 'Pulling' : action === 'push' ? 'Pushing' : 'Syncing';
    const doneVerb = action === 'pull' ? 'Pulled' : action === 'push' ? 'Pushed' : 'Synced';
    const failed: string[] = [];
    let succeeded = 0;
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `${verb} ${targets.length} repo(s) under ${path.basename(fsPath)}`,
        cancellable: true,
      },
      async (progress, token) => {
        const isCancelled = (): boolean => token.isCancellationRequested;
        for (const repoRoot of targets) {
          if (isCancelled()) {
            throw new Error(`${verb} cancelled.`);
          }
          const name = path.basename(repoRoot);
          progress.report({ message: `${verb} ${name}...` });
          try {
            if (action === 'sync') {
              await syncRepoWithAutoCommit(repoRoot, {
                onProgress: (msg) => progress.report({ message: `${name}: ${msg}` }),
                isCancelled,
              });
            } else {
              if (action === 'pull') {
                await fetchAndIntegrateRemote(repoRoot, {
                  onProgress: (msg) => progress.report({ message: `${name}: ${msg}` }),
                  isCancelled,
                });
              }
              if (action === 'push') {
                const fresh = await inspectRepoCommitState(repoRoot);
                if (fresh.aheadCount > 0 || fresh.needsInitialPush) {
                  await pushRepoAndSubmodules(repoRoot, fresh, { isCancelled });
                }
              }
            }
            succeeded += 1;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            if (/cancelled/i.test(detail)) {
              throw new Error(detail);
            }
            failed.push(`${name}: ${detail}`);
          }
        }
      },
    ).then(undefined, (err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      if (!/cancelled/i.test(detail)) {
        failed.push(detail);
      }
    });
    if (failed.length > 0) {
      await showErrorWithRetry(
        `${verb} finished with ${failed.length} failure(s): ${failed.slice(0, 3).join('; ')}${failed.length > 3 ? '…' : ''}`,
        () => void this.runUnder(fsPath, action),
      );
    } else {
      vscode.window.showInformationMessage(`${doneVerb} ${succeeded} repo(s) under ${path.basename(fsPath)}.`);
    }
    await this.refreshStatuses();
    for (const repoRoot of targets) {
      await refreshBuiltInGitRepo(repoRoot);
    }
  }

  /** Sync one repository: auto-commit any dirty changes, pull upstream, then push. */
  async syncRepo(repoRoot: string): Promise<void> {
    const name = path.basename(repoRoot);
    try {
      let syncRes: { committed: boolean; commitMessage?: string } = { committed: false };
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Syncing ${name}`, cancellable: true },
        async (progress, token) => {
          const isCancelled = (): boolean => token.isCancellationRequested;
          syncRes = await syncRepoWithAutoCommit(repoRoot, {
            onProgress: (msg) => progress.report({ message: msg }),
            isCancelled,
          });
        },
      ).then(undefined, (err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        if (!/cancelled/i.test(detail)) {
          throw new Error(detail);
        }
      });
      vscode.window.showInformationMessage(
        syncRes.committed && syncRes.commitMessage
          ? `Committed ("${syncRes.commitMessage}") & synced ${name}.`
          : `Synced ${name}.`,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await showErrorWithRetry(`Sync failed in ${name}: ${detail}`, () => void this.syncRepo(repoRoot));
    }
    await this.refreshStatuses();
    await refreshBuiltInGitRepo(repoRoot);
  }

  private attachGitListener(context: vscode.ExtensionContext): void {
    const wire = async (): Promise<void> => {
      try {
        const extension = vscode.extensions.getExtension<{ getAPI: (version: number) => GitApiShape | undefined }>('vscode.git');
        if (!extension) {
          return;
        }
        const exports = extension.isActive ? extension.exports : await extension.activate();
        const api = exports?.getAPI?.(1);
        if (!api) {
          return;
        }
        const schedule = (): void => this.scheduleStatusRefresh();
        const subs: vscode.Disposable[] = [];
        for (const repo of api.repositories ?? []) {
          subs.push(repo.state.onDidChange(schedule));
        }
        if (typeof api.onDidOpenRepository === 'function') {
          subs.push(
            api.onDidOpenRepository((opened) => {
              const openedRepo = opened as { state?: { onDidChange?: vscode.Event<void> } };
              if (openedRepo?.state?.onDidChange) {
                subs.push(openedRepo.state.onDidChange(schedule));
              }
              schedule();
            }),
          );
        }
        if (typeof api.onDidCloseRepository === 'function') {
          subs.push(api.onDidCloseRepository(() => schedule()));
        }
        for (const sub of subs) {
          context.subscriptions.push(sub);
        }
      } catch {
        // Built-in Git extension unavailable — manual refresh still works.
      }
    };
    void wire();
  }
}

interface GitApiShape {
  repositories?: Array<{ state: { onDidChange: vscode.Event<void> } }>;
  onDidOpenRepository?: vscode.Event<unknown>;
  onDidCloseRepository?: vscode.Event<unknown>;
}
