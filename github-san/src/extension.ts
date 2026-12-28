import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ActiveEditorContextLike,
  computeSyncedPreviewFontSize,
  extractFilePaths,
  toLineRange,
} from './actionSupport';
import { commitAndPushRepo, inspectRepoCommitState } from './commitPushSupport';
import {
  didCursorWrapOrStay,
  findAdjacentItem,
  firstDifferingLine,
  isFirstLineChanged,
} from './diffNavSupport';
import { parseGitRevQuery, resolveDiffSourcePath } from './diffPathSupport';
import {
  extendMarkdownItForHugo,
  extractHugoDocumentLinks,
  FrontMatterRenderMode,
  MarkdownItLike,
} from './hugoPreviewSupport';
import {
  DiffPlan,
  launchOrReuseDiffSan,
  planSelection,
  resolveExecutable,
} from './diffSanSupport';
import { FileHistoryController, HistoryNode } from './fileHistoryView';
import {
  addFileContext,
  createSession,
  OpencodeServerManager,
  pickServerRoot,
  resolveOpencodeBinary,
  sessionTitleFor,
  sessionWebUrl,
} from './opencodeWebSupport';
import { RepoScopeController, refreshBuiltInGitRepo, showErrorWithRetry } from './repoViews';
import { LOCATOR_VIEW_ID, LocatorViewProvider } from './locatorView';
import {
  CommitFile,
  CommitRef,
  countDiffHunks,
  getCommitPatch,
  getFileContentAtCommit,
  listCommitFiles,
  materializeCommitFileDiff,
  pickPreferredFile,
} from './gitHistorySupport';
import {
  findGitLocation,
  LineRange,
  parseGithubBaseUrl,
  resolveGithubUrl,
  runGit,
  toHugoIncludePath,
  toHugoLiveUrl,
} from './gitHubUrlResolver';
import { computeDetailsFoldingRanges, findAdjacentDetailsTag } from './markdownDetailsFolding';
import {
  discoverSubmodulesBottomUp,
  enableGlobalRecurseSubmodules,
  formatFailureSummary,
  hasFailures,
  installPrePushHook,
  pushPendingSubmodules,
  pushSubmodulesAndRepo,
  resolveTargetRepoRoot,
} from './submodulePushSupport';

interface GitHeadState {
  readonly name?: string;
  readonly ahead?: number;
}

interface GitRepositoryLike {
  readonly rootUri: vscode.Uri;
  readonly state: {
    readonly HEAD?: GitHeadState;
    readonly onDidChange: vscode.Event<void>;
  };
}

interface GitApiLike {
  readonly repositories: readonly GitRepositoryLike[];
  readonly onDidOpenRepository: vscode.Event<GitRepositoryLike>;
  readonly onDidCloseRepository: vscode.Event<GitRepositoryLike>;
  registerPostCommitCommandsProvider?: (provider: {
    getCommands(repository: GitRepositoryLike): vscode.Command[];
  }) => vscode.Disposable;
}

interface GitExtensionExportsLike {
  getAPI(version: number): GitApiLike;
}

let historyController: FileHistoryController | null = null;
let repoScopeController: RepoScopeController | null = null;
let opencodeServers: OpencodeServerManager | null = null;

interface HistoryDiffEntry {
  readonly repoRoot: string;
  readonly hash: string;
  readonly shortHash: string;
  readonly subject: string;
  readonly relPath: string;
  readonly files: CommitFile[];
}

/** Temp modified-side file -> commit context, for cross-file hunk navigation. */
const historyDiffRegistry = new Map<string, HistoryDiffEntry>();
/** Temp diff/history file path -> actual repository file path. */
const diffTempToSourceMap = new Map<string, string>();

let lastHunkNav: { key: string; action: 'next' | 'prev'; time: number } | null = null;
const DOUBLE_PRESS_MS = 500;
const MAX_LANDING_STEPS = 100;

/**
 * Registers Github-san commands for opening/copying submodule GitHub URLs,
 * launching `diff_san`, and pushing/configuring Git submodules cleanly.
 */
export function activate(context: vscode.ExtensionContext): { extendMarkdownIt: (md: MarkdownItLike) => MarkdownItLike } {
  const activeExtensionPushes = new Set<string>();

  context.subscriptions.push(
    vscode.commands.registerCommand('githubSan.openInBrowser', async (...args: unknown[]) => {
      await handleGithubUrlCommand(args, async (url) => {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      });
    }),
    vscode.commands.registerCommand('githubSan.copyUrl', async (...args: unknown[]) => {
      await handleGithubUrlCommand(args, async (url) => {
        await vscode.env.clipboard.writeText(url);
        vscode.window.showInformationMessage(`GitHub URL copied: ${url}`);
      });
    }),
    vscode.commands.registerCommand('githubSan.copyPath', async (...args: unknown[]) => {
      await handleCopyPath(args);
    }),
    vscode.commands.registerCommand('githubSan.copyHugoPath', async (...args: unknown[]) => {
      await handleCopyHugoPath(args);
    }),
    vscode.commands.registerCommand('githubSan.copyLiveHugoPath', async (...args: unknown[]) => {
      await handleCopyLiveHugoPath(args);
    }),
    vscode.commands.registerCommand('githubSan.openInOpencode', async (...args: unknown[]) => {
      await handleOpenInOpencode(args);
    }),
    vscode.commands.registerCommand('githubSan.showFileHistory', async (...args: unknown[]) => {
      await handleShowFileHistory(args);
    }),
    vscode.commands.registerCommand('githubSan.showActiveFileHistory', async () => {
      if (!historyController?.showActiveFile()) {
        vscode.window.showWarningMessage('Open a file inside a Git repository first.');
      }
    }),
    vscode.commands.registerCommand('githubSan.refreshFileHistory', () => {
      historyController?.refresh();
    }),
    vscode.commands.registerCommand('githubSan.followFileHistory', async () => {
      await historyController?.setFollow(true);
    }),
    vscode.commands.registerCommand('githubSan.pauseFileHistory', async () => {
      await historyController?.setFollow(false);
    }),
    vscode.commands.registerCommand('githubSan.openHistoryDiff', async (node: HistoryNode) => {
      if (node?.kind !== 'file') {
        return;
      }
      await openCommitFileDiff(
        node.repoRoot,
        node.relPath,
        node.parentRelPath,
        node.displayBase,
        { hash: node.hash, shortHash: node.shortHash, subject: node.subject },
        true,
      );
      await historyController?.revealFile(node.repoRoot, node.hash, node.relPath);
    }),
    vscode.commands.registerCommand('githubSan.openCommitFirstFile', async (node: HistoryNode) => {
      if (node?.kind !== 'commit') {
        return;
      }
      await openCommitFirstFile(node.repoRoot, {
        hash: node.hash,
        shortHash: node.shortHash,
        subject: node.subject,
      });
    }),
    vscode.commands.registerCommand('githubSan.diffHistoryWithDiffSan', async (node?: HistoryNode) => {
      if (node?.kind === 'file') {
        await diffHistoryFileWithDiffSan(
          node.repoRoot,
          node.relPath,
          node.parentRelPath,
          node.displayBase,
          { hash: node.hash, shortHash: node.shortHash, subject: node.subject },
        );
        return;
      }
      // Invoked from a history diff editor: open this tab's own pair in diff_san.
      const found = activeHistoryDiffTab();
      if (!found || !historyDiffRegistry.has(found.key)) {
        vscode.window.showWarningMessage('Open a Git History file diff first.');
        return;
      }
      const left = found.input.original;
      const right = found.input.modified;
      if (left.scheme !== 'file' || right.scheme !== 'file') {
        vscode.window.showWarningMessage('Open a Git History file diff first.');
        return;
      }
      await launchFilePairWithDiffSan(
        left.fsPath,
        right.fsPath,
        `Diff ${path.basename(right.fsPath)} (diff_san)`,
      );
    }),
    vscode.commands.registerCommand('githubSan.diffCommitWithDiffSan', async (node?: HistoryNode) => {
      if (node?.kind !== 'commit') {
        return;
      }
      let files: CommitFile[];
      try {
        files = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Files changed in ${node.shortHash}` },
          () => listCommitFiles(node.repoRoot, node.hash),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Could not list commit files: ${message}`);
        return;
      }
      if (files.length === 0) {
        vscode.window.showInformationMessage(`No files changed in ${node.shortHash}.`);
        return;
      }
      let chosen = files[0];
      if (files.length > 1) {
        const picked = await vscode.window.showQuickPick(
          files.map((f) => ({
            label: f.path,
            description: f.oldPath ? `${f.status} (was ${f.oldPath})` : f.status,
            file: f,
          })),
          { placeHolder: `${node.shortHash} ${node.subject} — pick a file for diff_san` },
        );
        if (!picked) {
          return;
        }
        chosen = picked.file;
      }
      await diffHistoryFileWithDiffSan(
        node.repoRoot,
        chosen.path,
        chosen.oldPath ?? chosen.path,
        path.basename(chosen.path),
        { hash: node.hash, shortHash: node.shortHash, subject: node.subject },
      );
    }),
    vscode.commands.registerCommand('githubSan.openHistoryFileAtRevision', async (node: HistoryNode) => {
      if (node?.kind !== 'file') {
        return;
      }
      await openFileAtRevision(node.repoRoot, node.hash, node.shortHash, node.relPath, node.displayBase);
    }),
    vscode.commands.registerCommand('githubSan.showCommitPatch', async (node: HistoryNode) => {
      if (node?.kind !== 'commit') {
        return;
      }
      await showCommitPatchDoc(node.repoRoot, node.hash, node.shortHash, node.subject);
    }),
    vscode.commands.registerCommand('githubSan.copyHistoryCommitHash', async (node: HistoryNode) => {
      const hash = node?.kind === 'commit' || node?.kind === 'file' ? node.hash : null;
      if (!hash) {
        return;
      }
      await vscode.env.clipboard.writeText(hash);
      vscode.window.showInformationMessage(`Commit copied: ${hash}`);
    }),
    vscode.commands.registerCommand('githubSan.copyHistoryCommitPatch', async (node: HistoryNode) => {
      if (node?.kind !== 'commit') {
        return;
      }
      await copyCommitPatch(node.repoRoot, node.hash, node.shortHash);
    }),
    vscode.commands.registerCommand('githubSan.openHistoryCommitOnGitHub', async (node: HistoryNode) => {
      if (node?.kind !== 'commit') {
        return;
      }
      await openCommitOnGitHub(node.repoRoot, node.hash);
    }),
    vscode.commands.registerCommand('githubSan.historyNextHunk', async () => {
      await handleHistoryHunkNav('next');
    }),
    vscode.commands.registerCommand('githubSan.historyPrevHunk', async () => {
      await handleHistoryHunkNav('prev');
    }),
    vscode.commands.registerCommand('githubSan.nextChange', async () => {
      await handleDiffChangeNav(1);
    }),
    vscode.commands.registerCommand('githubSan.prevChange', async () => {
      await handleDiffChangeNav(-1);
    }),
    vscode.commands.registerCommand('githubSan.setRepoScope', async (node?: { fsPath?: string }) => {
      if (!repoScopeController) {
        return;
      }
      const fsPath = node?.fsPath ?? getActiveEditorContext()?.uri.fsPath;
      if (!fsPath) {
        vscode.window.showWarningMessage('Select a folder or repository in the Repositories view first.');
        return;
      }
      let scope = path.resolve(fsPath);
      try {
        if (fs.statSync(scope).isFile()) {
          scope = path.dirname(scope);
        }
      } catch {
        // Use the path as given.
      }
      repoScopeController.setScope(scope);
    }),
    vscode.commands.registerCommand('githubSan.clearRepoScope', async () => {
      repoScopeController?.clearScope();
    }),
    vscode.commands.registerCommand('githubSan.rescanRepos', async () => {
      await repoScopeController?.rescan();
    }),
    vscode.commands.registerCommand('githubSan.expandAllRepos', async () => {
      await repoScopeController?.expandAllRepos();
    }),
    vscode.commands.registerCommand('githubSan.collapseAllRepos', async () => {
      repoScopeController?.collapseAllRepos();
    }),
    vscode.commands.registerCommand('githubSan.findRepo', async () => {
      await repoScopeController?.findRepo();
    }),
    vscode.commands.registerCommand('githubSan.scopeCommit', async () => {
      await repoScopeController?.commitScope(false);
    }),
    vscode.commands.registerCommand('githubSan.scopeCommitPush', async () => {
      await repoScopeController?.commitScope(true);
    }),
    vscode.commands.registerCommand('githubSan.resetCommitMessage', async () => {
      repoScopeController?.resetCommitMessage();
    }),
    vscode.commands.registerCommand('githubSan.syncRepo', async (node?: { repoRoot?: string; fsPath?: string }) => {
      if (!repoScopeController) {
        vscode.window.showWarningMessage('Select a repository first.');
        return;
      }
      if (node?.repoRoot) {
        await repoScopeController.syncRepo(node.repoRoot);
        return;
      }
      if (node?.fsPath) {
        await repoScopeController.runUnder(node.fsPath, 'sync');
        return;
      }
      const root = activeEditorRepoRoot();
      if (!root) {
        vscode.window.showWarningMessage('Select a repository first.');
        return;
      }
      await repoScopeController.syncRepo(root);
    }),
    vscode.commands.registerCommand('githubSan.pullRepo', async (node?: { repoRoot?: string; fsPath?: string }) => {
      if (!repoScopeController) {
        vscode.window.showWarningMessage('Select a repository first.');
        return;
      }
      if (node?.repoRoot) {
        await repoScopeController.pullRepo(node.repoRoot);
        return;
      }
      if (node?.fsPath) {
        await repoScopeController.runUnder(node.fsPath, 'pull');
        return;
      }
      const root = activeEditorRepoRoot();
      if (!root) {
        vscode.window.showWarningMessage('Select a repository first.');
        return;
      }
      await repoScopeController.pullRepo(root);
    }),
    vscode.commands.registerCommand('githubSan.pushRepo', async (node?: { repoRoot?: string; fsPath?: string }) => {
      if (!repoScopeController) {
        vscode.window.showWarningMessage('Select a repository first.');
        return;
      }
      if (node?.repoRoot) {
        await repoScopeController.pushRepo(node.repoRoot);
        return;
      }
      if (node?.fsPath) {
        await repoScopeController.runUnder(node.fsPath, 'push');
        return;
      }
      const root = activeEditorRepoRoot();
      if (!root) {
        vscode.window.showWarningMessage('Select a repository first.');
        return;
      }
      await repoScopeController.pushRepo(root);
    }),
    vscode.commands.registerCommand(
      'githubSan.openRepoChange',
      async (node?: { repoRoot?: string; relPath?: string }) => {
        if (!node?.repoRoot || !node?.relPath || !repoScopeController) {
          return;
        }
        await repoScopeController.openChange(node.repoRoot, node.relPath);
      },
    ),
    vscode.commands.registerCommand(
      'githubSan.jumpToSource',
      async (node?: { repoRoot?: string; relPath?: string }, ...rest: unknown[]) => {
        if (node?.repoRoot && node?.relPath && repoScopeController) {
          await repoScopeController.openSource(node.repoRoot, node.relPath);
          return;
        }
        const editorCtx = getActiveEditorContext();
        const args = node !== undefined ? [node, ...rest] : rest;
        const extracted = extractFilePaths(args, editorCtx);
        const rawPath = extracted.paths[0];
        if (!rawPath) {
          vscode.window.showWarningMessage('Select a file first.');
          return;
        }
        const actualPath = resolveDiffSourcePath(rawPath, diffTempToSourceMap);
        if (!fs.existsSync(actualPath)) {
          vscode.window.showWarningMessage(`File does not exist on disk: ${actualPath}`);
          return;
        }
        const uri = vscode.Uri.file(actualPath);
        await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
        await vscode.commands.executeCommand('revealInExplorer', uri);
      },
    ),
    vscode.commands.registerCommand(
      'githubSan.renameRepoPath',
      async (node?: { repoRoot?: string; relPath?: string }) => {
        if (!node?.repoRoot || !node?.relPath || !repoScopeController) {
          vscode.window.showWarningMessage('Select a folder in Github-san Changes to rename.');
          return;
        }
        await repoScopeController.renamePath(node.repoRoot, node.relPath);
      },
    ),
    vscode.window.tabGroups.onDidChangeTabs((event) => {
      for (const tab of event.closed) {
        const input = tab.input;
        if (input instanceof vscode.TabInputTextDiff && input.modified.scheme === 'file') {
          historyDiffRegistry.delete(path.resolve(input.modified.fsPath));
          diffTempToSourceMap.delete(path.resolve(input.original.fsPath));
          diffTempToSourceMap.delete(path.resolve(input.modified.fsPath));
        } else if (input instanceof vscode.TabInputText && input.uri.scheme === 'file') {
          diffTempToSourceMap.delete(path.resolve(input.uri.fsPath));
        }
      }
    }),
    vscode.commands.registerCommand('githubSan.diffWithDiffSan', async (...args: unknown[]) => {
      await handleDiffWithDiffSan(args);
    }),
    vscode.commands.registerCommand('githubSan.pushWithSubmodules', async (...args: unknown[]) => {
      await handlePushWithSubmodules(args, activeExtensionPushes);
    }),
    vscode.commands.registerCommand('githubSan.commitAndPush', async (...args: unknown[]) => {
      await handleCommitAndPush(args, activeExtensionPushes);
    }),
    vscode.commands.registerCommand('githubSan.enableSubmoduleAutoPush', async (...args: unknown[]) => {
      await handleEnableSubmoduleAutoPush(args);
    }),
    vscode.commands.registerCommand('githubSan.nextDetailsTag', () => {
      jumpToDetailsTag('next');
    }),
    vscode.commands.registerCommand('githubSan.prevDetailsTag', () => {
      jumpToDetailsTag('prev');
    }),
    vscode.languages.registerFoldingRangeProvider(
      { language: 'markdown' },
      {
        provideFoldingRanges(document) {
          const enabled = vscode.workspace
            .getConfiguration('githubSan')
            .get<boolean>('foldMarkdownDetails', true);
          if (!enabled) {
            return [];
          }
          const lines: string[] = [];
          for (let i = 0; i < document.lineCount; i++) {
            lines.push(document.lineAt(i).text);
          }
          return computeDetailsFoldingRanges(lines).map(
            (range) => new vscode.FoldingRange(range.start, range.end, vscode.FoldingRangeKind.Region),
          );
        },
      },
    ),
    vscode.languages.registerDocumentLinkProvider(
      { language: 'markdown', scheme: 'file', pattern: '**/*.md' },
      {
        provideDocumentLinks(document) {
          const lines: string[] = [];
          for (let i = 0; i < document.lineCount; i++) {
            lines.push(document.lineAt(i).text);
          }
          return extractHugoDocumentLinks(lines, document.uri.fsPath).map((hit) => {
            const range = new vscode.Range(hit.line, hit.startCol, hit.line, hit.endCol);
            let target = vscode.Uri.file(hit.resolved.fsPath);
            if (hit.resolved.fragment) {
              target = target.with({ fragment: hit.resolved.fragment.slice(1) });
            }
            const link = new vscode.DocumentLink(range, target);
            link.tooltip = hit.resolved.fsPath;
            return link;
          });
        },
      },
    ),
  );

  historyController = new FileHistoryController(context);
  repoScopeController = new RepoScopeController(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      LOCATOR_VIEW_ID,
      new LocatorViewProvider(context),
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  void setupGitExtensionIntegration(context, activeExtensionPushes);
  void syncMarkdownPreviewFontSize();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('editor.fontSize') ||
        event.affectsConfiguration('githubSan.syncMarkdownPreviewFontSize')
      ) {
        void syncMarkdownPreviewFontSize();
      }
    }),
  );

  return {
    extendMarkdownIt(md: MarkdownItLike): MarkdownItLike {
      return extendMarkdownItForHugo(
        md,
        (fsPath, resourceProvider) => {
          const uri = vscode.Uri.file(fsPath);
          const rp = resourceProvider as { asWebviewUri?: (u: vscode.Uri) => vscode.Uri } | undefined;
          return rp?.asWebviewUri ? rp.asWebviewUri(uri).toString(true) : uri.toString(true);
        },
        (currentDocument) => {
          const docUri =
            currentDocument?.fsPath
              ? vscode.Uri.file(currentDocument.fsPath)
              : null;
          const mode = vscode.workspace
            .getConfiguration('markdown', docUri)
            .get<string>('preview.frontMatter', 'table');
          if (mode === 'hide' || mode === 'codeBlock' || mode === 'table') {
            return mode as FrontMatterRenderMode;
          }
          return 'table';
        },
      );
    },
  };
}

async function syncMarkdownPreviewFontSize(): Promise<void> {
  const enabled = vscode.workspace
    .getConfiguration('githubSan')
    .get<boolean>('syncMarkdownPreviewFontSize', true);
  if (!enabled) {
    return;
  }
  const editorFontSize = vscode.workspace.getConfiguration('editor').get<number>('fontSize');
  const previewConfig = vscode.workspace.getConfiguration('markdown.preview');
  const currentPreviewFontSize = previewConfig.get<number>('fontSize');
  const targetSize = computeSyncedPreviewFontSize(editorFontSize, currentPreviewFontSize);
  if (targetSize === null) {
    return;
  }
  try {
    await previewConfig.update('fontSize', targetSize, vscode.ConfigurationTarget.Global);
  } catch (err) {
    console.warn('github-san: failed to sync markdown.preview.fontSize', err);
  }
}

export function deactivate(): void {
  historyController = null;
  repoScopeController = null;
  try {
    opencodeServers?.dispose();
  } catch {
    // Ignore shutdown errors.
  }
  opencodeServers = null;
}

function jumpToDetailsTag(direction: 'prev' | 'next'): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const lines: string[] = [];
  for (let i = 0; i < editor.document.lineCount; i++) {
    lines.push(editor.document.lineAt(i).text);
  }
  const active = editor.selection.active;
  const target = findAdjacentDetailsTag(
    lines,
    { line: active.line, character: active.character },
    direction,
  );
  if (!target) {
    return;
  }
  const pos = new vscode.Position(target.line, target.character);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(
    new vscode.Range(pos, pos),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
}

function resolveFirstPath(args: readonly unknown[]): {
  readonly targetPath: string | undefined;
  readonly invokedFromEditor: boolean;
} {
  const editorCtx = getActiveEditorContext();
  const extracted = extractFilePaths(args, editorCtx);
  const raw = extracted.paths[0];
  return {
    targetPath: raw ? resolveDiffSourcePath(raw, diffTempToSourceMap) : undefined,
    invokedFromEditor: extracted.invokedFromEditor,
  };
}

async function handleGithubUrlCommand(
  args: readonly unknown[],
  onSuccess: (url: string) => Promise<void>,
): Promise<void> {
  const editorCtx = getActiveEditorContext();
  const { targetPath, invokedFromEditor } = resolveFirstPath(args);
  if (!targetPath) {
    vscode.window.showWarningMessage('Select a local file or folder inside a Git repository first.');
    return;
  }

  let lineRange: LineRange | null = null;
  if (invokedFromEditor && editorCtx) {
    lineRange = toLineRange(editorCtx.selection);
  }

  try {
    const url = await resolveGithubUrl(targetPath, lineRange);
    await onSuccess(url);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Github-san failed: ${message}`);
  }
}

async function handleCopyPath(args: readonly unknown[]): Promise<void> {
  const { targetPath } = resolveFirstPath(args);
  if (!targetPath) {
    vscode.window.showWarningMessage('Select a local file or folder first.');
    return;
  }
  await vscode.env.clipboard.writeText(targetPath);
  vscode.window.showInformationMessage(`Path copied: ${targetPath}`);
}

async function handleCopyHugoPath(args: readonly unknown[]): Promise<void> {
  const { targetPath } = resolveFirstPath(args);
  if (!targetPath) {
    vscode.window.showWarningMessage('Select a local file or folder first.');
    return;
  }
  const repoRoot =
    resolveTargetRepoRoot([targetPath], getLocalWorkspaceDirs()) ?? findGitLocation(targetPath)?.repoRoot ?? null;
  const hugoPath = toHugoIncludePath(targetPath, { repoRoot });
  await vscode.env.clipboard.writeText(hugoPath);
  vscode.window.showInformationMessage(`Hugo path copied: ${hugoPath}`);
}

async function handleCopyLiveHugoPath(args: readonly unknown[]): Promise<void> {
  const { targetPath } = resolveFirstPath(args);
  if (!targetPath) {
    vscode.window.showWarningMessage('Select a local file or folder first.');
    return;
  }
  const repoRoot =
    resolveTargetRepoRoot([targetPath], getLocalWorkspaceDirs()) ?? findGitLocation(targetPath)?.repoRoot ?? null;
  const liveUrl = toHugoLiveUrl(targetPath, { repoRoot });
  await vscode.env.clipboard.writeText(liveUrl);
  vscode.window.showInformationMessage(`Live Hugo URL copied: ${liveUrl}`);
}

async function handleOpenInOpencode(args: readonly unknown[]): Promise<void> {
  const editorCtx = getActiveEditorContext();
  const extracted = extractFilePaths(args, editorCtx);
  const targetPath = extracted.paths[0];
  if (!targetPath) {
    vscode.window.showWarningMessage('Select a local file first.');
    return;
  }
  const absPath = path.resolve(targetPath);
  const serverRoot = pickServerRoot(absPath, getLocalWorkspaceDirs());
  const configPath = vscode.workspace.getConfiguration('githubSan').get<string>('opencodeBin');
  const executable = resolveOpencodeBinary({ configPath });
  if (!executable) {
    vscode.window.showErrorMessage(
      'Could not find the OpenCode CLI. Install OpenCode (https://opencode.ai) or set githubSan.opencodeBin.',
    );
    return;
  }
  if (!opencodeServers) {
    opencodeServers = new OpencodeServerManager();
  }
  const manager = opencodeServers;
  try {
    const prepared = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Opening OpenCode GUI...',
        cancellable: true,
      },
      async (progress, token) => {
        const isCancelled = (): boolean => token.isCancellationRequested;
        const server = await manager.ensureServer(serverRoot, {
          executable,
          onProgress: (message) => progress.report({ message }),
          isCancelled,
          getFontSize: () => vscode.workspace.getConfiguration('editor').get<number>('fontSize'),
        });
        if (isCancelled()) {
          throw new Error('Open in OpenCode cancelled.');
        }
        const title = sessionTitleFor(serverRoot, absPath);
        progress.report({ message: `Preparing chat context for ${path.basename(absPath)}...` });
        const sessionId = await createSession(server.origin, server.password, title);
        await addFileContext(server.origin, server.password, sessionId, absPath);
        return { ...server, sessionId, title };
      },
    );
    openOpencodeWebview(prepared.title, prepared.origin, prepared.password, prepared.sessionId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/cancelled/i.test(message)) {
      vscode.window.showErrorMessage(`Open in OpenCode failed: ${message}`);
    }
  }
}

function openOpencodeWebview(title: string, origin: string, password: string, sessionId: string): void {
  const panel = vscode.window.createWebviewPanel(
    'githubSan.opencodeGui',
    `OpenCode — ${title}`,
    vscode.ViewColumn.Beside,
    // NOTE: enableScripts must stay true. With it false, VS Code sandboxes the
    // whole webview and sandbox flags accumulate down the frame tree, so the
    // iframed OpenCode app could not run any scripts (blank noscript page).
    // Our own page ships no scripts; only the iframed app executes code.
    { enableScripts: true, retainContextWhenHidden: true },
  );
  const url = sessionWebUrl(origin, password, sessionId).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  panel.webview.html =
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
    'frame-src http://127.0.0.1:* http://localhost:*; style-src \'unsafe-inline\';">' +
    '</head><body style="margin:0;padding:0;overflow:hidden;background-color:var(--vscode-editor-background);">' +
    `<iframe src="${url}" title="OpenCode GUI" style="border:0;width:100vw;height:100vh;" ` +
    'sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"></iframe>' +
    '</body></html>';
}

async function handleShowFileHistory(args: readonly unknown[]): Promise<void> {
  const { targetPath } = resolveFirstPath(args);
  if (!targetPath) {
    vscode.window.showWarningMessage('Select a local file inside a Git repository first.');
    return;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    vscode.window.showWarningMessage(`File not found: ${targetPath}`);
    return;
  }
  if (!stat.isFile()) {
    vscode.window.showWarningMessage('Git file history needs a file (not a folder).');
    return;
  }
  const loc = findGitLocation(targetPath);
  if (!loc) {
    vscode.window.showWarningMessage(`Not inside a Git repository: ${targetPath}`);
    return;
  }
  const relPath = path.relative(loc.repoRoot, path.resolve(targetPath)).split(path.sep).join('/');
  if (!relPath || relPath.startsWith('..')) {
    vscode.window.showWarningMessage(`File is outside its Git repository: ${targetPath}`);
    return;
  }

  if (!historyController) {
    vscode.window.showErrorMessage('Git History view is not initialized.');
    return;
  }
  await historyController.showFile({
    fsPath: path.resolve(targetPath),
    repoRoot: loc.repoRoot,
    relPath,
  });
}

function activeHistoryDiffTab(): {
  tab: vscode.Tab;
  key: string;
  input: vscode.TabInputTextDiff;
} | null {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input;
  if (!tab || !(input instanceof vscode.TabInputTextDiff) || input.modified.scheme !== 'file') {
    return null;
  }
  return { tab, key: path.resolve(input.modified.fsPath), input };
}

async function handleHistoryHunkNav(action: 'next' | 'prev'): Promise<void> {
  const builtin =
    action === 'next'
      ? 'workbench.action.compareEditor.nextChange'
      : 'workbench.action.compareEditor.previousChange';
  const found = activeHistoryDiffTab();
  if (!found || !historyDiffRegistry.has(found.key)) {
    await vscode.commands.executeCommand(builtin);
    return;
  }
  const now = Date.now();
  if (
    lastHunkNav &&
    lastHunkNav.action === action &&
    lastHunkNav.key === found.key &&
    now - lastHunkNav.time <= DOUBLE_PRESS_MS
  ) {
    lastHunkNav = null;
    await advanceHistoryFile(found.tab, found.key, action === 'next' ? 1 : -1);
    return;
  }
  await vscode.commands.executeCommand(builtin);
  lastHunkNav = { key: found.key, action, time: Date.now() };
}

async function advanceHistoryFile(tab: vscode.Tab, key: string, dir: 1 | -1): Promise<void> {
  const entry = historyDiffRegistry.get(key);
  if (!entry || entry.files.length === 0) {
    vscode.window.showInformationMessage('No other files recorded for this commit.');
    return;
  }
  let idx = entry.files.findIndex((f) => f.path === entry.relPath);
  if (idx < 0) {
    idx = dir > 0 ? -1 : 0;
  }
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx >= entry.files.length) {
    vscode.window.showInformationMessage(
      dir > 0
        ? `Already at the last file in ${entry.shortHash} (${entry.files.length} file(s)).`
        : `Already at the first file in ${entry.shortHash} (${entry.files.length} file(s)).`,
    );
    return;
  }
  const target = entry.files[nextIdx];
  const keepPreview = tab.isPreview;
  await vscode.window.tabGroups.close(tab);
  historyDiffRegistry.delete(key);
  await openCommitFileDiff(
    entry.repoRoot,
    target.path,
    target.oldPath ?? target.path,
    path.basename(target.path),
    { hash: entry.hash, shortHash: entry.shortHash, subject: entry.subject },
    keepPreview,
  );
  await historyController?.revealFile(entry.repoRoot, entry.hash, target.path);
  if (dir > 0) {
    await landOnFirstChange();
  } else {
    // Step through every hunk to land on the last one (bounded for huge diffs).
    const hunks = await countDiffHunks(entry.repoRoot, entry.hash, target.path).catch(() => 0);
    const steps = Math.min(Math.max(hunks, 0), MAX_LANDING_STEPS);
    for (let i = 0; i < steps; i++) {
      await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
    }
  }
}

interface ScmChangeLike {
  readonly uri: vscode.Uri;
  readonly originalUri?: vscode.Uri;
}

interface ScmRepoLike {
  readonly state: {
    readonly workingTreeChanges: readonly ScmChangeLike[];
    readonly indexChanges: readonly ScmChangeLike[];
    readonly mergeChanges: readonly ScmChangeLike[];
  };
}

interface ScmGitApiLike {
  getRepository?(uri: vscode.Uri): ScmRepoLike | null | undefined;
}

async function landOnFirstChange(): Promise<void> {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input;
  if (!(input instanceof vscode.TabInputTextDiff)) {
    await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
    return;
  }
  const [origDoc, modDoc] = await Promise.all([
    vscode.workspace.openTextDocument(input.original),
    vscode.workspace.openTextDocument(input.modified),
  ]);
  const origText = origDoc.getText();
  const modText = modDoc.getText();
  const editor = vscode.window.activeTextEditor;
  const pos0 = new vscode.Position(0, 0);
  if (editor) {
    editor.selection = new vscode.Selection(pos0, pos0);
  }
  if (isFirstLineChanged(origText, modText)) {
    editor?.revealRange(new vscode.Range(pos0, pos0), vscode.TextEditorRevealType.InCenter);
    return;
  }
  const firstDiff = firstDifferingLine(origText, modText);
  if (firstDiff === null) {
    return;
  }
  await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = vscode.window.activeTextEditor;
    if (cur && cur.selection.active.line > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    await vscode.commands.executeCommand('workbench.action.compareEditor.nextChange');
  }
  const finalEditor = vscode.window.activeTextEditor;
  if (finalEditor && finalEditor.selection.active.line === 0) {
    const targetPos = new vscode.Position(
      Math.min(firstDiff, Math.max(finalEditor.document.lineCount - 1, 0)),
      0,
    );
    finalEditor.selection = new vscode.Selection(targetPos, targetPos);
    finalEditor.revealRange(new vscode.Range(targetPos, targetPos), vscode.TextEditorRevealType.InCenter);
  }
}

async function landOnLastChange(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const pos0 = new vscode.Position(0, 0);
    editor.selection = new vscode.Selection(pos0, pos0);
  }
  await vscode.commands.executeCommand('workbench.action.compareEditor.previousChange');
  const cur = vscode.window.activeTextEditor;
  if (cur && cur.selection.active.line === 0) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await vscode.commands.executeCommand('workbench.action.compareEditor.previousChange');
      if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.selection.active.line > 0) {
        return;
      }
    }
  }
}

async function closeTabIfReplacedCleanly(tab: vscode.Tab, keepPreview: boolean): Promise<void> {
  if (keepPreview || tab.isDirty) {
    return;
  }
  if (tab.group.tabs.includes(tab)) {
    await vscode.window.tabGroups.close(tab, true);
  }
}

async function findAdjacentScmChange(
  input: vscode.TabInputTextDiff,
  dir: 1 | -1,
): Promise<{ handled: boolean; target: ScmChangeLike | null }> {
  if (input.original.scheme !== 'git' || input.modified.scheme !== 'file') {
    return { handled: false, target: null };
  }
  const gitExtension = vscode.extensions.getExtension<{
    getAPI?: (version: number) => ScmGitApiLike | undefined | null;
  }>('vscode.git');
  if (!gitExtension) {
    return { handled: false, target: null };
  }
  const api = gitExtension.isActive
    ? gitExtension.exports?.getAPI?.(1)
    : (await gitExtension.activate())?.getAPI?.(1);
  const repo = api?.getRepository?.(input.modified);
  if (!repo) {
    return { handled: false, target: null };
  }
  const targetFsPath = path.resolve(input.modified.fsPath);
  const preferIndex = /HEAD|~/.test(input.original.query);
  const lists = preferIndex
    ? [repo.state.indexChanges, repo.state.workingTreeChanges, repo.state.mergeChanges]
    : [repo.state.workingTreeChanges, repo.state.indexChanges, repo.state.mergeChanges];
  for (const list of lists) {
    const idx = list.findIndex((c) => path.resolve(c.uri.fsPath) === targetFsPath);
    if (idx >= 0) {
      return { handled: true, target: findAdjacentItem(list, idx, dir) };
    }
  }
  return { handled: false, target: null };
}

async function handleDiffChangeNav(dir: 1 | -1): Promise<void> {
  const builtin =
    dir > 0
      ? 'workbench.action.compareEditor.nextChange'
      : 'workbench.action.compareEditor.previousChange';
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input;
  if (!tab || !(input instanceof vscode.TabInputTextDiff)) {
    await vscode.commands.executeCommand(builtin);
    return;
  }

  const editorBefore = vscode.window.activeTextEditor;
  const beforeUri = editorBefore?.document.uri.toString();
  const beforeSelection = editorBefore?.selection;

  await vscode.commands.executeCommand(builtin);

  const editorAfter = vscode.window.activeTextEditor;
  const afterUri = editorAfter?.document.uri.toString();
  const afterLine = editorAfter?.selection.active.line;

  if (!didCursorWrapOrStay(beforeUri, beforeSelection?.active.line, afterUri, afterLine, dir)) {
    return;
  }

  const restoreAtBoundary = (msg: string): void => {
    if (editorBefore && beforeSelection) {
      editorBefore.selection = beforeSelection;
      editorBefore.revealRange(beforeSelection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    vscode.window.setStatusBarMessage(msg, 2500);
  };

  // 1. Git History commit diff: step across the commit's changed files.
  const histFound = activeHistoryDiffTab();
  if (histFound && historyDiffRegistry.has(histFound.key)) {
    const entry = historyDiffRegistry.get(histFound.key)!;
    const idx = entry.files.findIndex((f) => f.path === entry.relPath);
    const target = findAdjacentItem(entry.files, idx, dir);
    if (!target) {
      restoreAtBoundary(
        dir > 0
          ? `Github-san: Already at the last change of the last file in ${entry.shortHash}.`
          : `Github-san: Already at the first change of the first file in ${entry.shortHash}.`,
      );
      return;
    }
    await advanceHistoryFile(histFound.tab, histFound.key, dir);
    return;
  }

  // 2. Github-san Changes view diff (or matching file in the Changes list).
  const orderedChanges = repoScopeController?.getOrderedChangedFiles() ?? [];
  if (orderedChanges.length > 0) {
    const revParams = parseGitRevQuery(input.original.query);
    let idx = -1;
    if (revParams) {
      const targetRoot = path.resolve(revParams.repoRoot);
      idx = orderedChanges.findIndex(
        (c) => path.resolve(c.repoRoot) === targetRoot && c.relPath === revParams.relPath,
      );
    } else if (input.modified.scheme === 'file') {
      const targetPath = path.resolve(input.modified.fsPath);
      idx = orderedChanges.findIndex(
        (c) => path.resolve(path.join(c.repoRoot, ...c.relPath.split('/'))) === targetPath,
      );
    }
    if (idx >= 0) {
      const target = findAdjacentItem(orderedChanges, idx, dir);
      if (!target) {
        restoreAtBoundary(
          dir > 0
            ? 'Github-san: Already at the last change of the last file.'
            : 'Github-san: Already at the first change of the first file.',
        );
        return;
      }
      const keepPreview = tab.isPreview;
      await repoScopeController!.openChange(target.repoRoot, target.relPath, keepPreview);
      await closeTabIfReplacedCleanly(tab, keepPreview);
      if (dir > 0) {
        await landOnFirstChange();
      } else {
        await landOnLastChange();
      }
      return;
    }
  }

  // 3. Built-in VS Code Git SCM diff (`git:` scheme vs working tree file).
  const scm = await findAdjacentScmChange(input, dir);
  if (scm.handled) {
    if (!scm.target) {
      restoreAtBoundary(
        dir > 0
          ? 'Github-san: Already at the last change of the last file.'
          : 'Github-san: Already at the first change of the first file.',
      );
      return;
    }
    const keepPreview = tab.isPreview;
    if (scm.target.originalUri) {
      await vscode.commands.executeCommand(
        'vscode.diff',
        scm.target.originalUri,
        scm.target.uri,
        path.basename(scm.target.uri.fsPath),
        { preview: keepPreview },
      );
    } else {
      await vscode.commands.executeCommand('git.openChange', scm.target.uri);
    }
    await closeTabIfReplacedCleanly(tab, keepPreview);
    if (dir > 0) {
      await landOnFirstChange();
    } else {
      await landOnLastChange();
    }
  }
}

async function openCommitFileDiff(
  repoRoot: string,
  relPath: string,
  parentRelPath: string,
  displayBase: string,
  commit: CommitRef,
  preview = false,
): Promise<void> {
  // Side-by-side diff of parent vs this commit (F1 / Shift+F1 jump between hunks,
  // double-press crosses into the next/previous file of the same commit).
  const [materialized, siblings] = await Promise.all([
    materializeCommitFileDiff(repoRoot, relPath, parentRelPath, displayBase, commit),
    listCommitFiles(repoRoot, commit.hash).catch((): CommitFile[] => []),
  ]);
  const actualSourcePath = path.join(repoRoot, ...relPath.split('/'));
  diffTempToSourceMap.set(path.resolve(materialized.leftFile), actualSourcePath);
  diffTempToSourceMap.set(path.resolve(materialized.rightFile), actualSourcePath);
  historyDiffRegistry.set(path.resolve(materialized.rightFile), {
    repoRoot,
    hash: commit.hash,
    shortHash: commit.shortHash,
    subject: commit.subject,
    relPath,
    files: siblings,
  });
  if (preview) {
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.file(materialized.leftFile),
      vscode.Uri.file(materialized.rightFile),
      materialized.title,
      { preview: true },
    );
    return;
  }
  await vscode.commands.executeCommand(
    'vscode.diff',
    vscode.Uri.file(materialized.leftFile),
    vscode.Uri.file(materialized.rightFile),
    materialized.title,
  );
}

/**
 * Open a commit as a proper side-by-side diff, preferring the file the user
 * invoked history on (the tree target) over the first changed file.
 */
async function openCommitFirstFile(repoRoot: string, commit: CommitRef): Promise<void> {
  let files: CommitFile[];
  try {
    files = await listCommitFiles(repoRoot, commit.hash);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Could not list commit files: ${message}`);
    return;
  }
  const target = historyController?.provider.getTarget();
  const preferred = pickPreferredFile(
    files,
    target && target.repoRoot === repoRoot ? target.relPath : null,
  );
  if (!preferred) {
    vscode.window.showInformationMessage(`No files changed in ${commit.shortHash}.`);
    return;
  }
  await openCommitFileDiff(
    repoRoot,
    preferred.path,
    preferred.oldPath ?? preferred.path,
    path.basename(preferred.path),
    commit,
    true,
  );
  await historyController?.revealFile(repoRoot, commit.hash, preferred.path);
}

/** Launch local-diff-san on an explicit left/right file pair. */
async function launchFilePairWithDiffSan(leftFile: string, rightFile: string, label: string): Promise<void> {
  const configPath = vscode.workspace.getConfiguration('githubSan').get<string>('diffSanExecutable');
  const result = await launchOrReuseDiffSan(
    () => resolveExecutable({ configPath, workspaceDirs: getLocalWorkspaceDirs() }),
    { mode: 'TWO_FILES', label, arguments: [leftFile, rightFile] },
  );
  if (!result.started) {
    vscode.window.showErrorMessage(`diff_san failed: ${result.errorMessage ?? 'Unknown error'}`);
  }
}

/** Open a file revision's commit diff in the local-diff-san GUI. */
async function diffHistoryFileWithDiffSan(
  repoRoot: string,
  relPath: string,
  parentRelPath: string,
  displayBase: string,
  commit: CommitRef,
): Promise<void> {
  let materialized;
  try {
    materialized = await materializeCommitFileDiff(repoRoot, relPath, parentRelPath, displayBase, commit);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Could not load file revisions: ${message}`);
    return;
  }
  await launchFilePairWithDiffSan(
    materialized.leftFile,
    materialized.rightFile,
    `Diff file at ${commit.shortHash} (diff_san)`,
  );
}

async function openFileAtRevision(
  repoRoot: string,
  hash: string,
  shortHash: string,
  relPath: string,
  displayBase: string,
): Promise<void> {
  const at = await getFileContentAtCommit(repoRoot, hash, relPath);
  if (!at.found) {
    vscode.window.showWarningMessage(`File did not exist at ${shortHash}.`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-history-'));
  const tmpFile = path.join(
    tmpDir,
    `${path.parse(displayBase).name}.${shortHash}${path.extname(displayBase)}`,
  );
  fs.writeFileSync(tmpFile, at.content, 'utf8');
  diffTempToSourceMap.set(path.resolve(tmpFile), path.join(repoRoot, ...relPath.split('/')));
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(tmpFile));
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function showCommitPatchDoc(
  repoRoot: string,
  hash: string,
  shortHash: string,
  subject: string,
): Promise<void> {
  let patch: string;
  try {
    patch = await getCommitPatch(repoRoot, hash, '.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Could not load patch: ${message}`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-history-'));
  const safeSubject = truncateSubject(subject).replace(/[^\w.\- ]+/g, '').trim().replace(/\s+/g, '_');
  const tmpFile = path.join(tmpDir, `${shortHash}${safeSubject ? `_${safeSubject}` : ''}.diff`);
  fs.writeFileSync(tmpFile, patch, 'utf8');
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(tmpFile));
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function copyCommitPatch(repoRoot: string, hash: string, shortHash: string): Promise<void> {
  try {
    const patch = await getCommitPatch(repoRoot, hash, '.');
    await vscode.env.clipboard.writeText(patch);
    vscode.window.showInformationMessage(`Patch copied: ${shortHash}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Could not copy patch: ${message}`);
    return;
  }
}

async function openCommitOnGitHub(repoRoot: string, hash: string): Promise<void> {
  const remoteRes = await runGit(repoRoot, 'config', '--get', 'remote.origin.url');
  const base = parseGithubBaseUrl(remoteRes.exitCode === 0 ? remoteRes.stdout : null);
  if (!base) {
    vscode.window.showWarningMessage('No GitHub remote found for this repository.');
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(`${base}/commit/${hash}`));
}

function truncateSubject(subject: string, max = 60): string {
  return subject.length > max ? `${subject.slice(0, max - 1)}…` : subject;
}

async function handleDiffWithDiffSan(args: readonly unknown[]): Promise<void> {
  const editorCtx = getActiveEditorContext();
  const extracted = extractFilePaths(args, editorCtx);
  let targetPaths = extracted.paths.map((p) => resolveDiffSourcePath(p, diffTempToSourceMap));

  if (targetPaths.length === 0) {
    const workspaceDirs = getLocalWorkspaceDirs();
    if (workspaceDirs.length === 1) {
      targetPaths = [workspaceDirs[0]];
    }
  }

  const plan = planSelection(targetPaths);
  if (!plan) {
    vscode.window.showWarningMessage(
      'Select a file/directory inside a Git repository (diff against HEAD), or select two files to compare with diff_san.',
    );
    return;
  }

  await saveUnsavedDocuments(targetPaths, plan);

  const configPath = vscode.workspace
    .getConfiguration('githubSan')
    .get<string>('diffSanExecutable');

  const result = await launchOrReuseDiffSan(
    () => resolveExecutable({ configPath, workspaceDirs: getLocalWorkspaceDirs() }),
    plan,
  );
  if (!result.started) {
    vscode.window.showErrorMessage(`diff_san failed: ${result.errorMessage ?? 'Unknown error'}`);
  }
}

async function handleCommitAndPush(
  args: readonly unknown[],
  activeExtensionPushes: Set<string>,
  presetMessage?: string,
): Promise<void> {
  const { targetPath: initialTargetPath } = resolveFirstPath(args);
  let targetPath = initialTargetPath;
  if (!targetPath) {
    const workspaceDirs = getLocalWorkspaceDirs();
    if (workspaceDirs.length === 1) {
      targetPath = workspaceDirs[0];
    }
  }
  const loc = targetPath ? findGitLocation(targetPath) : null;
  if (!loc) {
    vscode.window.showWarningMessage('Select a file or folder inside a Git repository first.');
    return;
  }

  const repoRoot = loc.repoRoot;
  await saveDirtyDocumentsInDirectory(repoRoot);

  let state;
  try {
    state = await inspectRepoCommitState(repoRoot);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await showErrorWithRetry(`Commit & Push failed: ${message}`, () =>
      void handleCommitAndPush(args, activeExtensionPushes),
    );
    return;
  }

  if (!state.hasChanges && state.aheadCount === 0 && !state.needsInitialPush) {
    vscode.window.showInformationMessage(`Nothing to commit or push in ${path.basename(repoRoot)}.`);
    return;
  }

  let commitMessage: string | undefined = presetMessage;
  if (state.hasChanges && (!commitMessage || !commitMessage.trim())) {
    commitMessage = state.suggestedCommitMessage || `Update ${path.basename(repoRoot)}`;
  }

  activeExtensionPushes.add(repoRoot);
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Commit & Push (${path.basename(repoRoot)})`,
        cancellable: true,
      },
      async (progress, token) =>
        commitAndPushRepo(repoRoot, commitMessage, {
          isCancelled: () => token.isCancellationRequested,
          onProgress: (message) => progress.report({ message }),
        }),
    );

    void refreshBuiltInGitRepo(repoRoot);

    if (result.nothingToDo) {
      vscode.window.showInformationMessage(`Nothing to commit or push in ${path.basename(repoRoot)}.`);
      return;
    }

    const actionVerb = result.committed ? 'Committed and pushed' : 'Pushed';
    const msgSuffix = result.committed && commitMessage ? `: "${commitMessage}"` : '';
    const subSuffix =
      result.pushedSubmodules.length > 0
        ? ` (including submodules: ${result.pushedSubmodules.join(', ')})`
        : '';
    vscode.window.showInformationMessage(`${actionVerb} ${path.basename(repoRoot)}${msgSuffix}${subSuffix}.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.toLowerCase().includes('cancelled')) {
      await showErrorWithRetry(`Commit & Push failed: ${message}`, () =>
        void handleCommitAndPush(args, activeExtensionPushes, commitMessage),
      );
    }
  } finally {
    setTimeout(() => activeExtensionPushes.delete(repoRoot), 5000);
  }
}

async function handlePushWithSubmodules(
  args: readonly unknown[],
  activeExtensionPushes: Set<string>,
): Promise<void> {
  const repoRoot = resolveCommandRepoRoot(args);
  if (!repoRoot) {
    vscode.window.showWarningMessage('Open or select a local Git repository first.');
    return;
  }

  await saveAllDirtyLocalDocuments();

  activeExtensionPushes.add(repoRoot);
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Pushing submodules & ${path.basename(repoRoot)}`,
        cancellable: true,
      },
      async (progress, token) =>
        pushSubmodulesAndRepo(repoRoot, {
          isCancelled: () => token.isCancellationRequested,
          onProgress: (message) => progress.report({ message }),
        }),
    );

    if (hasFailures(result)) {
      await showErrorWithRetry(`Push Submodules & Repository failed: ${formatFailureSummary(result)}`, () =>
        void handlePushWithSubmodules(args, activeExtensionPushes),
      );
      return;
    }

    const summary =
      result.pushedSubmodules.length > 0
        ? `Pushed ${result.pushedSubmodules.length} submodule(s) (${result.pushedSubmodules.join(', ')}) and ${path.basename(repoRoot)}.`
        : `Pushed repository ${path.basename(repoRoot)}.`;
    vscode.window.showInformationMessage(summary);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.toLowerCase().includes('cancelled')) {
      await showErrorWithRetry(`Push Submodules & Repository failed: ${message}`, () =>
        void handlePushWithSubmodules(args, activeExtensionPushes),
      );
    }
  } finally {
    setTimeout(() => activeExtensionPushes.delete(repoRoot), 5000);
  }
}

async function handleEnableSubmoduleAutoPush(args: readonly unknown[]): Promise<void> {
  const repoRoots = collectWorkspaceRepoRootsWithSubmodules(args);
  const items: Array<{ label: string; description: string; setGlobal: boolean; installHook: boolean }> =
    repoRoots.length > 0
      ? [
          {
            label: 'Global Git Config + Repository pre-push Hook (Recommended)',
            description: 'Sets global push.recurseSubmodules=on-demand and installs bottom-up .git/hooks/pre-push',
            setGlobal: true,
            installHook: true,
          },
          {
            label: 'Global Git Config Only',
            description: 'Runs git config --global push.recurseSubmodules on-demand',
            setGlobal: true,
            installHook: false,
          },
          {
            label: 'Repository pre-push Hook Only',
            description: `Installs bottom-up pre-push hook in ${repoRoots.length} repository/repositories`,
            setGlobal: false,
            installHook: true,
          },
        ]
      : [
          {
            label: 'Enable Global Git Submodule Auto-Push',
            description: 'Runs git config --global push.recurseSubmodules on-demand',
            setGlobal: true,
            installHook: false,
          },
        ];

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Choose how Git should auto-push submodules',
  });
  if (!picked) {
    return;
  }

  try {
    const messages: string[] = [];
    let hasWarning = false;

    if (picked.setGlobal) {
      await enableGlobalRecurseSubmodules(repoRoots[0]);
      messages.push('Configured git config --global push.recurseSubmodules on-demand.');
    }
    if (picked.installHook) {
      const hookPaths: string[] = [];
      for (const root of repoRoots) {
        const res = await installPrePushHook(root);
        hookPaths.push(res.hookFile);
        if (res.customHooksPathWarning) {
          hasWarning = true;
          messages.push(res.customHooksPathWarning);
        }
      }
      if (hookPaths.length > 0) {
        messages.push(`Installed pre-push hook(s): ${hookPaths.join(', ')}.`);
      }
    }

    if (hasWarning) {
      vscode.window.showWarningMessage(messages.join(' '));
    } else {
      vscode.window.showInformationMessage(messages.join(' '));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Failed to configure Git submodule auto-push: ${message}`);
  }
}

async function setupGitExtensionIntegration(
  context: vscode.ExtensionContext,
  activeExtensionPushes: Set<string>,
): Promise<void> {
  const gitExtension = vscode.extensions.getExtension<GitExtensionExportsLike>('vscode.git');
  if (!gitExtension) {
    return;
  }
  const exports = gitExtension.isActive ? gitExtension.exports : await gitExtension.activate();
  const gitApi = exports?.getAPI?.(1);
  if (!gitApi) {
    return;
  }

  if (typeof gitApi.registerPostCommitCommandsProvider === 'function') {
    context.subscriptions.push(
      gitApi.registerPostCommitCommandsProvider({
        getCommands(repository: GitRepositoryLike): vscode.Command[] {
          const root = repository.rootUri?.scheme === 'file' ? repository.rootUri.fsPath : '';
          if (!root || !fs.existsSync(path.join(root, '.gitmodules'))) {
            return [];
          }
          return [
            {
              command: 'githubSan.pushWithSubmodules',
              title: 'Commit & Push Submodules + Repo',
              tooltip: 'Commit, then push ahead submodules bottom-up and push this repository',
            },
          ];
        },
      }),
    );
  }

  const repoWatchers = new Map<string, vscode.Disposable>();
  const syncInFlight = new Set<string>();

  const attachRepo = (repo: GitRepositoryLike) => {
    if (repo.rootUri?.scheme !== 'file') {
      return;
    }
    const repoRoot = path.resolve(repo.rootUri.fsPath);
    if (repoWatchers.has(repoRoot)) {
      return;
    }
    let lastAhead = repo.state.HEAD?.ahead ?? 0;
    let lastBranch = repo.state.HEAD?.name;

    const sub = repo.state.onDidChange(() => {
      const curAhead = repo.state.HEAD?.ahead ?? 0;
      const curBranch = repo.state.HEAD?.name;
      const justFinishedPush =
        lastAhead > 0 && curAhead === 0 && Boolean(lastBranch) && lastBranch === curBranch;
      lastAhead = curAhead;
      lastBranch = curBranch;

      if (!justFinishedPush || activeExtensionPushes.has(repoRoot) || syncInFlight.has(repoRoot)) {
        return;
      }
      if (!fs.existsSync(path.join(repoRoot, '.gitmodules'))) {
        return;
      }
      const autoEnabled = vscode.workspace
        .getConfiguration('githubSan')
        .get<boolean>('autoPushSubmodules', true);
      if (!autoEnabled) {
        return;
      }

      syncInFlight.add(repoRoot);
      void autoPushSubmodulesSilently(repoRoot, gitApi).finally(() => {
        syncInFlight.delete(repoRoot);
      });
    });

    repoWatchers.set(repoRoot, sub);
    context.subscriptions.push(sub);
  };

  for (const repo of gitApi.repositories) {
    attachRepo(repo);
  }
  context.subscriptions.push(gitApi.onDidOpenRepository(attachRepo));
  context.subscriptions.push(
    gitApi.onDidCloseRepository((repo) => {
      if (repo.rootUri?.scheme !== 'file') {
        return;
      }
      const repoRoot = path.resolve(repo.rootUri.fsPath);
      const sub = repoWatchers.get(repoRoot);
      if (sub) {
        sub.dispose();
        repoWatchers.delete(repoRoot);
      }
    }),
  );
}

async function autoPushSubmodulesSilently(repoRoot: string, gitApi: GitApiLike): Promise<void> {
  try {
    const submodules = await discoverSubmodulesBottomUp(repoRoot);
    if (submodules.length === 0) {
      return;
    }
    const result = await pushPendingSubmodules(repoRoot, {
      mode: 'autoWhenNotConfigured',
    });
    if (hasFailures(result)) {
      vscode.window.showErrorMessage(`Submodule Auto-Push Failed: ${formatFailureSummary(result)}`);
      return;
    }
    if (result.pushedSubmodules.length > 0 && gitApi.repositories.length > 0) {
      void refreshBuiltInGitRepo(repoRoot);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Submodule Auto-Push Failed: ${message}`);
  }
}

function resolveCommandRepoRoot(args: readonly unknown[]): string | null {
  const fromScm = extractScmRootPath(args);
  if (fromScm) {
    return fromScm;
  }
  const editorCtx = getActiveEditorContext();
  const extracted = extractFilePaths(args, editorCtx);
  return resolveTargetRepoRoot(extracted.paths, getLocalWorkspaceDirs());
}

function extractScmRootPath(args: readonly unknown[]): string | null {
  for (const arg of args) {
    if (!arg || typeof arg !== 'object') {
      continue;
    }
    const candidate = arg as { rootUri?: unknown; resourceUri?: unknown };
    if (candidate.rootUri && isFileUri(candidate.rootUri)) {
      const loc = findGitLocation(candidate.rootUri.fsPath);
      if (loc) {
        return loc.repoRoot;
      }
    }
  }
  return null;
}

function collectWorkspaceRepoRootsWithSubmodules(args: readonly unknown[]): string[] {
  const roots = new Set<string>();
  const primary = resolveCommandRepoRoot(args);
  if (primary) {
    roots.add(primary);
  }
  for (const dir of getLocalWorkspaceDirs()) {
    const loc = findGitLocation(dir);
    if (loc && fs.existsSync(path.join(loc.repoRoot, '.gitmodules'))) {
      roots.add(loc.repoRoot);
    }
  }
  return [...roots];
}

function isFileUri(value: unknown): value is vscode.Uri {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const maybeUri = value as { scheme?: unknown; fsPath?: unknown };
  return maybeUri.scheme === 'file' && typeof maybeUri.fsPath === 'string';
}

function getLocalWorkspaceDirs(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
}

async function saveDirtyDocumentsInDirectory(dirPath: string): Promise<void> {
  const resolvedDir = path.resolve(dirPath);
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty || doc.uri.scheme !== 'file') {
      continue;
    }
    const docPath = path.resolve(doc.uri.fsPath);
    if (docPath === resolvedDir || docPath.startsWith(resolvedDir + path.sep)) {
      await doc.save();
    }
  }
}

async function saveAllDirtyLocalDocuments(): Promise<void> {
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.isDirty && doc.uri.scheme === 'file') {
      await doc.save();
    }
  }
}

async function saveUnsavedDocuments(targetPaths: readonly string[], plan: DiffPlan): Promise<void> {
  if (plan.mode === 'HEAD_DIRECTORY') {
    const targetDirs = targetPaths.map((p) => path.resolve(p));
    for (const doc of vscode.workspace.textDocuments) {
      if (!doc.isDirty || doc.uri.scheme !== 'file') {
        continue;
      }
      const docPath = path.resolve(doc.uri.fsPath);
      if (targetDirs.some((dir) => docPath === dir || docPath.startsWith(dir + path.sep))) {
        await doc.save();
      }
    }
    return;
  }

  const targetSet = new Set(targetPaths.map((p) => path.resolve(p)));
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.isDirty && doc.uri.scheme === 'file' && targetSet.has(path.resolve(doc.uri.fsPath))) {
      await doc.save();
    }
  }
}

function activeEditorRepoRoot(): string | null {
  const editor = vscode.window.activeTextEditor;
  const fsPath = editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : null;
  if (!fsPath) {
    return null;
  }
  return findGitLocation(fsPath)?.repoRoot ?? null;
}

function getActiveEditorContext(): ActiveEditorContextLike | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return null;
  }
  return {
    uri: {
      scheme: editor.document.uri.scheme,
      fsPath: editor.document.uri.fsPath,
    },
    selection: {
      startLine: editor.selection.start.line,
      startCharacter: editor.selection.start.character,
      endLine: editor.selection.end.line,
      endCharacter: editor.selection.end.character,
    },
  };
}
