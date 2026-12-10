import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { findGitLocation } from './gitHubUrlResolver';
import { CommitFile, FileCommit, listCommitFiles, listFileCommits } from './gitHistorySupport';

export interface HistoryTarget {
  readonly fsPath: string;
  readonly repoRoot: string;
  readonly relPath: string;
}

export type HistoryNode =
  | {
      kind: 'commit';
      repoRoot: string;
      hash: string;
      shortHash: string;
      author: string;
      date: string;
      subject: string;
    }
  | {
      kind: 'file';
      repoRoot: string;
      relPath: string;
      parentRelPath: string;
      displayBase: string;
      hash: string;
      shortHash: string;
      subject: string;
      status: string;
      statusLetter: string;
    }
  | { kind: 'message'; label: string; description?: string; commandId?: string };

const COMMIT_CONTEXT = 'githubSanHistoryCommit';
const FILE_CONTEXT = 'githubSanHistoryFile';

const FILE_STATUS_ICONS: Record<string, string> = {
  A: 'diff-added',
  M: 'diff-modified',
  D: 'diff-removed',
  R: 'diff-renamed',
  C: 'diff-renamed',
};

function historyLimit(): number {
  return vscode.workspace.getConfiguration('githubSan').get<number>('fileHistoryLimit', 200);
}

/**
 * Tree data provider backing the Git History side-bar view. The root lists
 * commits touching the target file (newest first); each commit expands to the
 * files it changed.
 */
export class FileHistoryProvider implements vscode.TreeDataProvider<HistoryNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private target: HistoryTarget | null = null;
  private readonly commitNodes = new Map<string, Extract<HistoryNode, { kind: 'commit' }>>();
  private readonly fileNodes = new Map<string, Extract<HistoryNode, { kind: 'file' }>>();

  dispose(): void {
    this.changeEmitter.dispose();
  }

  private clearCache(): void {
    this.commitNodes.clear();
    this.fileNodes.clear();
  }

  setTarget(target: HistoryTarget | null): void {
    const current = this.target;
    if (
      current &&
      target &&
      current.fsPath === target.fsPath &&
      current.repoRoot === target.repoRoot
    ) {
      return;
    }
    this.target = target;
    this.clearCache();
    this.changeEmitter.fire();
  }

  getTarget(): HistoryTarget | null {
    return this.target;
  }

  refresh(): void {
    this.clearCache();
    this.changeEmitter.fire();
  }

  /** Cached commit node (only present after the root has loaded it). */
  getCommitNode(repoRoot: string, hash: string): Extract<HistoryNode, { kind: 'commit' }> | null {
    const node = this.commitNodes.get(hash);
    return node && node.repoRoot === repoRoot ? node : null;
  }

  /** Cached file node (only present after its commit has been expanded). */
  getFileNode(
    repoRoot: string,
    hash: string,
    relPath: string,
  ): Extract<HistoryNode, { kind: 'file' }> | null {
    const node = this.fileNodes.get(`${hash}::${relPath}`);
    return node && node.repoRoot === repoRoot ? node : null;
  }

  async getChildren(element?: HistoryNode): Promise<HistoryNode[]> {
    if (!element) {
      if (!this.target) {
        return [
          {
            kind: 'message',
            label: 'Show history for active file',
            description: 'no file selected',
            commandId: 'githubSan.showActiveFileHistory',
          },
        ];
      }
      let commits: FileCommit[];
      try {
        commits = await listFileCommits(this.target.repoRoot, this.target.relPath, historyLimit());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return [{ kind: 'message', label: 'History failed to load', description: message }];
      }
      if (commits.length === 0) {
        return [{ kind: 'message', label: 'No commits found for this file' }];
      }
      const repoRoot = this.target.repoRoot;
      return commits.map((c) => {
        const cached = this.commitNodes.get(c.hash);
        if (cached && cached.repoRoot === repoRoot) {
          return cached;
        }
        const node: Extract<HistoryNode, { kind: 'commit' }> = {
          kind: 'commit',
          repoRoot,
          hash: c.hash,
          shortHash: c.shortHash,
          author: c.author,
          date: c.date,
          subject: c.subject,
        };
        this.commitNodes.set(c.hash, node);
        return node;
      });
    }
    if (element.kind === 'commit') {
      let files: CommitFile[];
      try {
        files = await listCommitFiles(element.repoRoot, element.hash);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return [{ kind: 'message', label: 'Files failed to load', description: message }];
      }
      if (files.length === 0) {
        return [{ kind: 'message', label: 'No files changed in this commit' }];
      }
      return files.map((f) => {
        const cacheKey = `${element.hash}::${f.path}`;
        const cached = this.fileNodes.get(cacheKey);
        if (cached && cached.repoRoot === element.repoRoot) {
          return cached;
        }
        const node: Extract<HistoryNode, { kind: 'file' }> = {
          kind: 'file',
          repoRoot: element.repoRoot,
          relPath: f.path,
          parentRelPath: f.oldPath ?? f.path,
          displayBase: path.basename(f.path),
          hash: element.hash,
          shortHash: element.shortHash,
          subject: element.subject,
          status: f.status,
          statusLetter: f.statusLetter,
        };
        this.fileNodes.set(cacheKey, node);
        return node;
      });
    }
    return [];
  }

  getTreeItem(node: HistoryNode): vscode.TreeItem {
    if (node.kind === 'commit') {
      const item = new vscode.TreeItem(
        `${node.shortHash} ${node.subject}`,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.description = `${node.author} • ${node.date}`;
      item.tooltip = new vscode.MarkdownString(
        `**${node.subject}**\n\n${node.author} • ${node.date}\n\n\`${node.hash}\``,
      );
      item.iconPath = new vscode.ThemeIcon('git-commit');
      item.contextValue = COMMIT_CONTEXT;
      item.command = {
        command: 'githubSan.openCommitFirstFile',
        title: 'Open First Changed File',
        arguments: [node],
      };
      return item;
    }
    if (node.kind === 'file') {
      const item = new vscode.TreeItem(node.relPath, vscode.TreeItemCollapsibleState.None);
      item.description =
        node.statusLetter === 'R' || node.statusLetter === 'C'
          ? `${node.status} (was ${node.parentRelPath})`
          : node.status;
      item.tooltip = new vscode.MarkdownString(
        `**${node.relPath}**\n\n${node.status} in \`${node.shortHash}\` ${node.subject}`,
      );
      item.iconPath = new vscode.ThemeIcon(FILE_STATUS_ICONS[node.statusLetter] ?? 'file');
      item.contextValue = FILE_CONTEXT;
      item.command = {
        command: 'githubSan.openHistoryDiff',
        title: 'Open File Diff',
        arguments: [node],
      };
      return item;
    }
    const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
    if (node.description) {
      item.description = node.description;
    }
    if (node.commandId) {
      item.command = { command: node.commandId, title: node.label };
    }
    return item;
  }

  getParent(node: HistoryNode): HistoryNode | undefined {
    if (node.kind === 'file') {
      return this.commitNodes.get(node.hash) ?? undefined;
    }
    return undefined;
  }
}

function isHistoryTempPath(fsPath: string): boolean {
  return fsPath.split(path.sep).some((part) => part.startsWith('github-san-history-'));
}

/**
 * Owns the history TreeView: explicit targets (pinned, follow paused) plus
 * optional follow-the-active-file tracking with a title-bar toggle.
 */
export class FileHistoryController implements vscode.Disposable {
  readonly provider = new FileHistoryProvider();
  private readonly view: vscode.TreeView<HistoryNode>;
  private readonly subscriptions: vscode.Disposable[] = [];
  private follow: boolean;

  constructor(context: vscode.ExtensionContext) {
    this.follow = vscode.workspace
      .getConfiguration('githubSan')
      .get<boolean>('fileHistoryFollowActiveEditor', true);
    this.view = vscode.window.createTreeView('githubSan.fileHistoryView', {
      treeDataProvider: this.provider,
      showCollapseAll: true,
    });
    this.subscriptions.push(
      this.view,
      this.provider,
      vscode.window.onDidChangeActiveTextEditor(
        (editor) => this.onActiveEditorChanged(editor),
        this,
      ),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('githubSan.fileHistoryFollowActiveEditor')) {
          this.follow = vscode.workspace
            .getConfiguration('githubSan')
            .get<boolean>('fileHistoryFollowActiveEditor', true);
          void this.updateFollowContext();
        }
      }, this),
    );
    context.subscriptions.push(this);
    void this.updateFollowContext();
  }

  dispose(): void {
    for (const sub of this.subscriptions) {
      sub.dispose();
    }
    this.subscriptions.length = 0;
  }

  isFollowing(): boolean {
    return this.follow;
  }

  async setFollow(follow: boolean): Promise<void> {
    this.follow = follow;
    await this.updateFollowContext();
    if (follow) {
      this.trackEditor(vscode.window.activeTextEditor);
    }
  }

  refresh(): void {
    this.provider.refresh();
  }

  /** Pin an explicit file target (pauses follow) and reveal the view. */
  async showFile(target: HistoryTarget): Promise<void> {
    this.provider.setTarget(target);
    this.view.title = path.basename(target.fsPath);
    await this.setFollow(false);
    await vscode.commands.executeCommand('githubSan.fileHistoryView.focus');
  }

  /** Target the active editor's file (when it is a Git-tracked file). */
  showActiveFile(): boolean {
    return this.trackEditor(vscode.window.activeTextEditor);
  }

  /**
   * Select the tree row for an opened file revision, expanding its commit if
   * needed. Returns false when the nodes are not loaded (yet).
   */
  async revealFile(repoRoot: string, hash: string, relPath: string): Promise<boolean> {
    let node = this.provider.getFileNode(repoRoot, hash, relPath);
    if (!node) {
      const commitNode = this.provider.getCommitNode(repoRoot, hash);
      if (!commitNode) {
        return false;
      }
      await this.provider.getChildren(commitNode);
      node = this.provider.getFileNode(repoRoot, hash, relPath);
    }
    if (!node) {
      return false;
    }
    await this.view.reveal(node, { select: true, focus: false, expand: true });
    return true;
  }

  private onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
    if (!this.follow) {
      return;
    }
    this.trackEditor(editor);
  }

  private trackEditor(editor: vscode.TextEditor | undefined): boolean {
    const uri = editor?.document.uri;
    if (!uri || uri.scheme !== 'file' || !uri.fsPath || isHistoryTempPath(uri.fsPath)) {
      return false;
    }
    const resolved = path.resolve(uri.fsPath);
    if (this.provider.getTarget()?.fsPath === resolved) {
      return true;
    }
    const loc = findGitLocation(resolved);
    if (!loc) {
      return false;
    }
    const relPath = path.relative(loc.repoRoot, resolved).split(path.sep).join('/');
    if (!relPath || relPath.startsWith('..')) {
      return false;
    }
    this.provider.setTarget({ fsPath: resolved, repoRoot: loc.repoRoot, relPath });
    this.view.title = path.basename(resolved);
    return true;
  }

  private async updateFollowContext(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'githubSan.fileHistoryFollowing', this.follow);
  }
}

export function isHistoryTempDir(dirPath: string): boolean {
  return path.basename(dirPath).startsWith('github-san-history-') &&
    path.resolve(dirPath).startsWith(path.resolve(os.tmpdir()));
}
