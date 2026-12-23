import * as fs from 'fs';
import * as path from 'path';
import { runGitWithOptions } from './gitHubUrlResolver';
import {
  executePushWithLockRecovery,
  fetchAndIntegrateRemote,
  formatFailureSummary,
  hasFailures,
  pushPendingSubmodules,
  PushResult,
  pushSubmodulesAndRepo,
  startCancelWatcher,
} from './submodulePushSupport';

const GIT_QUERY_TIMEOUT_MS = 15_000;
const GIT_COMMIT_TIMEOUT_MS = 30_000;

export interface RepoCommitState {
  readonly hasStaged: boolean;
  readonly hasUnstagedOrUntracked: boolean;
  readonly hasChanges: boolean;
  readonly currentBranch: string | null;
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
  readonly needsInitialPush: boolean;
  readonly suggestedCommitMessage: string;
}

export interface CommitAndPushOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly isCancelled?: () => boolean;
  readonly onProgress?: (message: string) => void;
}

export interface CommitAndPushResult {
  readonly committed: boolean;
  readonly stagedAll: boolean;
  readonly pushedRepo: boolean;
  readonly pushedSubmodules: readonly string[];
  readonly nothingToDo: boolean;
}

/**
 * Parses `git status --porcelain=v1 -z` output into staged/unstaged flags.
 */
export function parsePorcelainZStatus(stdout: string): {
  hasStaged: boolean;
  hasUnstagedOrUntracked: boolean;
} {
  let hasStaged = false;
  let hasUnstagedOrUntracked = false;
  const parts = stdout.split('\0');

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 3) {
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    if (x === '?' && y === '?') {
      hasUnstagedOrUntracked = true;
      continue;
    }
    if (x !== ' ') {
      hasStaged = true;
    }
    if (y !== ' ') {
      hasUnstagedOrUntracked = true;
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i++;
    }
  }

  return { hasStaged, hasUnstagedOrUntracked };
}

/**
 * Extracts staged and all changed/untracked repo-relative paths from
 * `git status --porcelain=v1 -z` output.
 */
export function parsePorcelainZPaths(stdout: string): {
  stagedPaths: string[];
  allPaths: string[];
} {
  const stagedPaths: string[] = [];
  const allPaths: string[] = [];
  const parts = stdout.split('\0');

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) {
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    allPaths.push(filePath);
    if (x !== '?' && x !== ' ') {
      stagedPaths.push(filePath);
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i++;
    }
  }

  return { stagedPaths, allPaths };
}

function repoDisplayLabel(repoRoot: string): string {
  const base = path.basename(repoRoot);
  if (base === 'content' || base === 'static') {
    const parent = path.basename(path.dirname(repoRoot));
    if (parent && parent !== '.') {
      return `${parent}/${base}`;
    }
  }
  return base || repoRoot;
}

function shortCommitPathLabel(relPath: string): string {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (clean.length <= 40) {
    return clean;
  }
  const parts = clean.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : clean;
}

/**
 * Builds a concise automatic commit message from changed/staged paths in `repoRoot`.
 */
export function buildAutoCommitMessage(repoRoot: string, statusPorcelainZ: string): string {
  const { hasStaged, hasUnstagedOrUntracked } = parsePorcelainZStatus(statusPorcelainZ);
  if (!hasStaged && !hasUnstagedOrUntracked) {
    return '';
  }
  const { stagedPaths, allPaths } = parsePorcelainZPaths(statusPorcelainZ);
  const targetPaths = hasStaged && stagedPaths.length > 0 ? stagedPaths : allPaths;
  const label = repoDisplayLabel(repoRoot);
  if (targetPaths.length === 0) {
    return `Update ${label}`;
  }
  const shown = targetPaths.slice(0, 3).map(shortCommitPathLabel).join(', ');
  if (targetPaths.length <= 3) {
    return `Update ${shown}`;
  }
  return `Update ${targetPaths.length} files in ${label} (${shown}, +${targetPaths.length - 3} more)`;
}

/**
 * Inspects working tree changes and push status for `repoRoot`.
 */
export async function inspectRepoCommitState(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<RepoCommitState> {
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    throw new Error(`Repository directory does not exist: ${repoRoot}`);
  }

  const statusRes = await runGitWithOptions(
    repoRoot,
    ['status', '--porcelain=v1', '-z'],
    { timeoutMs: GIT_QUERY_TIMEOUT_MS, env },
  );
  if (statusRes.exitCode !== 0) {
    throw new Error(extractGitError(statusRes.stderr, statusRes.stdout, 'git status failed'));
  }

  const { hasStaged, hasUnstagedOrUntracked } = parsePorcelainZStatus(statusRes.stdout);
  const hasChanges = hasStaged || hasUnstagedOrUntracked;
  const suggestedCommitMessage = buildAutoCommitMessage(repoRoot, statusRes.stdout);

  const branchRes = await runGitWithOptions(
    repoRoot,
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    { timeoutMs: GIT_QUERY_TIMEOUT_MS, env },
  );
  const currentBranch = branchRes.exitCode === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;

  const upstreamRes = await runGitWithOptions(
    repoRoot,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    { timeoutMs: GIT_QUERY_TIMEOUT_MS, env },
  );
  const hasUpstream = upstreamRes.exitCode === 0 && Boolean(upstreamRes.stdout.trim());

  let aheadCount = 0;
  let needsInitialPush = false;

  if (hasUpstream) {
    const aheadRes = await runGitWithOptions(
      repoRoot,
      ['rev-list', '--count', '@{u}..HEAD'],
      { timeoutMs: GIT_QUERY_TIMEOUT_MS, env },
    );
    if (aheadRes.exitCode === 0) {
      const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        aheadCount = parsed;
      }
    }
  } else if (currentBranch) {
    const headRes = await runGitWithOptions(
      repoRoot,
      ['rev-parse', '--verify', 'HEAD'],
      { timeoutMs: GIT_QUERY_TIMEOUT_MS, env },
    );
    if (headRes.exitCode === 0) {
      const remoteName = await pickDefaultRemote(repoRoot, env);
      if (remoteName) {
        needsInitialPush = true;
      }
    }
  }

  return {
    hasStaged,
    hasUnstagedOrUntracked,
    hasChanges,
    currentBranch,
    hasUpstream,
    aheadCount,
    needsInitialPush,
    suggestedCommitMessage,
  };
}

export interface StageCommitResult {
  readonly committed: boolean;
  readonly stagedAll: boolean;
  readonly state: RepoCommitState;
}

/**
 * Commits working tree changes (staging everything with `git add -A` when
 * nothing is staged yet). Push-neutral: callers decide whether to push.
 */
export async function stageAndCommit(
  repoRoot: string,
  commitMessage?: string,
  options: CommitAndPushOptions = {},
): Promise<StageCommitResult> {
  const state = await inspectRepoCommitState(repoRoot, options.env);

  let committed = false;
  let stagedAll = false;

  if (state.hasChanges) {
    const trimmed = commitMessage?.trim() ?? '';
    if (!trimmed) {
      throw new Error('Commit message cannot be empty.');
    }

    if (!state.hasStaged) {
      options.onProgress?.(`Staging all changes in ${path.basename(repoRoot)}...`);
      const addRes = await runGitWithOptions(repoRoot, ['add', '-A'], {
        timeoutMs: GIT_COMMIT_TIMEOUT_MS,
        env: options.env,
      });
      if (addRes.exitCode !== 0) {
        throw new Error(extractGitError(addRes.stderr, addRes.stdout, 'git add -A failed'));
      }
      stagedAll = true;
    }

    if (options.isCancelled?.()) {
      throw new Error('Commit & Push cancelled.');
    }

    options.onProgress?.(`Committing in ${path.basename(repoRoot)}...`);
    const commitRes = await runGitWithOptions(repoRoot, ['commit', '-m', trimmed], {
      timeoutMs: GIT_COMMIT_TIMEOUT_MS,
      env: options.env,
    });
    if (commitRes.exitCode !== 0) {
      throw new Error(extractGitError(commitRes.stderr, commitRes.stdout, 'git commit failed'));
    }
    committed = true;
  }

  return { committed, stagedAll, state };
}

/**
 * Pushes `repoRoot` (setting upstream with `-u` on first push) after pushing
 * any ahead submodules bottom-up. Push-neutral about commits.
 */
export async function pushRepoAndSubmodules(
  repoRoot: string,
  state: RepoCommitState,
  options: CommitAndPushOptions = {},
): Promise<{ pushedSubmodules: readonly string[] }> {
  let pushResult: PushResult;
  if (!state.hasUpstream && state.currentBranch) {
    const remoteName = await pickDefaultRemote(repoRoot, options.env);
    if (!remoteName) {
      throw new Error(`No Git remote configured in ${path.basename(repoRoot)}.`);
    }
    const subResult = await pushPendingSubmodules(repoRoot, {
      mode: 'always',
      env: options.env,
      isCancelled: options.isCancelled,
      onProgress: options.onProgress,
    });
    if (hasFailures(subResult)) {
      throw new Error(formatFailureSummary(subResult));
    }
    if (options.isCancelled?.()) {
      throw new Error('Repository push cancelled.');
    }
    await fetchAndIntegrateRemote(repoRoot, {
      remoteName,
      branchName: state.currentBranch,
      onProgress: options.onProgress,
      isCancelled: options.isCancelled,
      env: options.env,
    });
    options.onProgress?.(`Pushing ${path.basename(repoRoot)} to ${remoteName}/${state.currentBranch}...`);
    const pushWatcher = startCancelWatcher(options.isCancelled);
    let pushRes;
    try {
      pushRes = await executePushWithLockRecovery(
        repoRoot,
        ['push', '-u', remoteName, state.currentBranch],
        {
          remoteName,
          branchName: state.currentBranch,
          onProgress: options.onProgress,
          isCancelled: options.isCancelled,
          env: options.env,
        },
        pushWatcher.signal,
      );
    } finally {
      pushWatcher.stop();
    }
    if (pushRes.exitCode !== 0) {
      throw new Error(extractGitError(pushRes.stderr, pushRes.stdout, 'git push failed'));
    }
    pushResult = subResult;
  } else {
    pushResult = await pushSubmodulesAndRepo(repoRoot, {
      env: options.env,
      isCancelled: options.isCancelled,
      onProgress: options.onProgress,
    });
    if (hasFailures(pushResult)) {
      throw new Error(formatFailureSummary(pushResult));
    }
  }
  return { pushedSubmodules: pushResult.pushedSubmodules };
}

export interface SyncRepoResult {
  readonly committed: boolean;
  readonly commitMessage?: string;
  readonly integrated: boolean;
  readonly pushed: boolean;
}

/**
 * Syncs `repoRoot`: if the working tree has uncommitted changes, commits them
 * with an auto-generated message first so `fetchAndIntegrateRemote` can rebase
 * cleanly over new remote commits, then pushes any ahead commits.
 */
export async function syncRepoWithAutoCommit(
  repoRoot: string,
  options: CommitAndPushOptions = {},
): Promise<SyncRepoResult> {
  let committed = false;
  let commitMessage: string | undefined;

  const pre = await inspectRepoCommitState(repoRoot, options.env);
  if (pre.hasChanges) {
    commitMessage = pre.suggestedCommitMessage || `Update ${path.basename(repoRoot)}`;
    const first = await stageAndCommit(repoRoot, commitMessage, options);
    committed = first.committed;
    // If staged changes were committed separately while unstaged/untracked files
    // also existed, commit the rest so rebase sees a clean tree.
    const afterFirst = await inspectRepoCommitState(repoRoot, options.env);
    if (afterFirst.hasChanges) {
      const restMsg = afterFirst.suggestedCommitMessage || `Update ${path.basename(repoRoot)}`;
      const second = await stageAndCommit(repoRoot, restMsg, options);
      committed = committed || second.committed;
      commitMessage = commitMessage ? `${commitMessage}; ${restMsg}` : restMsg;
    }
  }

  if (options.isCancelled?.()) {
    throw new Error('Sync cancelled.');
  }

  options.onProgress?.(`Pulling ${path.basename(repoRoot)}...`);
  const integ = await fetchAndIntegrateRemote(repoRoot, options);

  if (options.isCancelled?.()) {
    throw new Error('Sync cancelled.');
  }

  let pushed = false;
  const fresh = await inspectRepoCommitState(repoRoot, options.env);
  if (fresh.aheadCount > 0 || fresh.needsInitialPush) {
    options.onProgress?.(`Pushing ${path.basename(repoRoot)}...`);
    await pushRepoAndSubmodules(repoRoot, fresh, options);
    pushed = true;
  }

  return {
    committed,
    commitMessage,
    integrated: integ.integrated,
    pushed,
  };
}

/**
 * Commits staged changes (or stages all changes with `git add -A` if nothing is staged)
 * and pushes submodules bottom-up plus `repoRoot`.
 */
export async function commitAndPushRepo(
  repoRoot: string,
  commitMessage?: string,
  options: CommitAndPushOptions = {},
): Promise<CommitAndPushResult> {
  const { committed, stagedAll, state } = await stageAndCommit(repoRoot, commitMessage, options);

  if (!state.hasChanges && state.aheadCount === 0 && !state.needsInitialPush) {
    return {
      committed: false,
      stagedAll: false,
      pushedRepo: false,
      pushedSubmodules: [],
      nothingToDo: true,
    };
  }

  if (options.isCancelled?.()) {
    throw new Error('Commit & Push cancelled.');
  }

  const { pushedSubmodules } = await pushRepoAndSubmodules(repoRoot, state, options);

  return {
    committed,
    stagedAll,
    pushedRepo: true,
    pushedSubmodules,
    nothingToDo: false,
  };
}

async function pickDefaultRemote(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const res = await runGitWithOptions(repoRoot, ['remote'], {
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
    env,
  });
  if (res.exitCode !== 0) {
    return null;
  }
  const remotes = res.stdout
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (remotes.includes('origin')) {
    return 'origin';
  }
  return remotes[0] ?? null;
}

function extractGitError(stderr: string, stdout: string, fallback: string): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join(' ');
  return combined || fallback;
}
