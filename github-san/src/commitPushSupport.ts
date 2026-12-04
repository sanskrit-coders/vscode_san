import * as fs from 'fs';
import * as path from 'path';
import { runGitWithOptions } from './gitHubUrlResolver';
import {
  formatFailureSummary,
  hasFailures,
  pushPendingSubmodules,
  PushResult,
  pushSubmodulesAndRepo,
} from './submodulePushSupport';

const GIT_QUERY_TIMEOUT_MS = 15_000;
const GIT_COMMIT_TIMEOUT_MS = 30_000;
const GIT_PUSH_TIMEOUT_MS = 180_000;

export interface RepoCommitState {
  readonly hasStaged: boolean;
  readonly hasUnstagedOrUntracked: boolean;
  readonly hasChanges: boolean;
  readonly currentBranch: string | null;
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
  readonly needsInitialPush: boolean;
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
  } else if (state.aheadCount === 0 && !state.needsInitialPush) {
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
    options.onProgress?.(`Pushing ${path.basename(repoRoot)} to ${remoteName}/${state.currentBranch}...`);
    const pushRes = await runGitWithOptions(
      repoRoot,
      ['push', '-u', remoteName, state.currentBranch],
      { timeoutMs: GIT_PUSH_TIMEOUT_MS, env: options.env },
    );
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

  return {
    committed,
    stagedAll,
    pushedRepo: true,
    pushedSubmodules: pushResult.pushedSubmodules,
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
