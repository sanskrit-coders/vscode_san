import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CommandResult,
  findGitLocation,
  runGitWithOptions,
} from './gitHubUrlResolver';

const GIT_QUERY_TIMEOUT_MS = 15_000;
const GIT_PUSH_TIMEOUT_MS = 600_000;
const GIT_FETCH_TIMEOUT_MS = 600_000;
const GIT_PULL_TIMEOUT_MS = 120_000;
const GIT_COMMIT_TIMEOUT_MS = 30_000;
const HOOK_BEGIN_MARKER = '# >>> github-san submodule auto-push >>>';
const HOOK_END_MARKER = '# <<< github-san submodule auto-push <<<';

export type PushMode = 'autoWhenNotConfigured' | 'always';

export interface SubmoduleEntry {
  readonly relativePath: string;
  readonly root: string;
  readonly configuredBranch?: string;
}

export interface PushResult {
  readonly pushedSubmodules: readonly string[];
  readonly skippedDetachedSubmodules: readonly string[];
  readonly failedSubmodules: Readonly<Record<string, string>>;
  readonly skippedBecauseConfigured: boolean;
}

export interface HookInstallResult {
  readonly hookFile: string;
  readonly updated: boolean;
  readonly customHooksPathWarning?: string;
}

export interface PushSubmodulesOptions {
  readonly excludedRoots?: ReadonlySet<string>;
  readonly mode?: PushMode;
  readonly isCancelled?: () => boolean;
  readonly onProgress?: (message: string) => void;
  readonly env?: NodeJS.ProcessEnv;
}

export interface IntegrateRemoteOptions {
  readonly remoteName?: string | null;
  readonly branchName?: string | null;
  readonly onProgress?: (message: string) => void;
  readonly isCancelled?: () => boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface IntegrateRemoteResult {
  /** True when local commits were replayed onto the fetched remote tip. */
  readonly integrated: boolean;
  readonly remoteName: string | null;
}

/**
 * Fetches the remote and rebases local commits onto it when it has moved
 * ahead. Safe to call before any push: a no-op without a remote/branch or
 * when already up to date, refuses dirty trees instead of touching them, and
 * records moved submodule pointers in their own commit first so the rebase
 * has a clean tree to work with.
 */
export async function fetchAndIntegrateRemote(
  repoRoot: string,
  options: IntegrateRemoteOptions = {},
): Promise<IntegrateRemoteResult> {
  const label = path.basename(repoRoot);
  let branch = options.branchName ?? null;
  if (!branch) {
    const branchRes = await runGitQuery(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options.env);
    if (branchRes.exitCode !== 0 || !branchRes.stdout.trim()) {
      return { integrated: false, remoteName: null };
    }
    branch = branchRes.stdout.trim();
  }

  let remote = options.remoteName ?? null;
  let upstreamRef: string | null = null;
  const upstreamRes = await runGitQuery(
    repoRoot,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    options.env,
  );
  if (upstreamRes.exitCode === 0 && upstreamRes.stdout.trim()) {
    upstreamRef = upstreamRes.stdout.trim();
    if (!remote) {
      const slashIdx = upstreamRef.indexOf('/');
      remote = slashIdx > 0 ? upstreamRef.slice(0, slashIdx) : null;
    }
  }
  if (!remote) {
    remote = await resolvePreferredRemote(repoRoot, options.env);
  }
  if (!remote) {
    return { integrated: false, remoteName: null };
  }
  if (!upstreamRef) {
    // No tracking ref yet (e.g. fresh `push -u`): integrate against the
    // remote branch only when it already exists.
    const refCheck = await runGitQuery(
      repoRoot,
      ['show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`],
      options.env,
    );
    if (refCheck.exitCode !== 0) {
      return { integrated: false, remoteName: remote };
    }
    upstreamRef = `${remote}/${branch}`;
  }
  if (options.isCancelled?.()) {
    throw new Error('Fetch cancelled.');
  }
  // Fetch only the tracked branch, never every ref: on giant repositories a
  // full `git fetch <remote>` can take minutes (negotiating all branches and
  // tags), while sync only ever needs the upstream tip.
  const fetchRef = upstreamRef.slice(upstreamRef.indexOf('/') + 1);
  const fetchArgs =
    upstreamRef.indexOf('/') > 0 && fetchRef ? ['fetch', remote, fetchRef] : ['fetch', remote];
  const fetchWatcher = startCancelWatcher(options.isCancelled);
  let fetchResult;
  try {
    options.onProgress?.(`Fetching ${label}...`);
    fetchResult = await runGitWithOptions(repoRoot, fetchArgs, {
      timeoutMs: GIT_FETCH_TIMEOUT_MS,
      env: options.env,
      signal: fetchWatcher.signal,
    });
  } finally {
    fetchWatcher.stop();
  }
  if (fetchResult.exitCode !== 0) {
    throw new Error(extractError(fetchResult, `git fetch ${remote} failed`));
  }
  const behindRes = await runGitQuery(repoRoot, ['rev-list', '--count', `HEAD..${upstreamRef}`], options.env);
  const behind = behindRes.exitCode === 0 ? Number.parseInt(behindRes.stdout.trim(), 10) : 0;
  if (!Number.isFinite(behind) || behind <= 0) {
    return { integrated: false, remoteName: remote };
  }
  // Record moved submodule pointers first so the tree only holds real changes.
  await recordSubmodulePointers(repoRoot, options);
  if (options.isCancelled?.()) {
    throw new Error('Pull cancelled.');
  }
  const statusRes = await runGitQuery(repoRoot, ['status', '--porcelain=v1', '-z'], options.env);
  if (statusRes.exitCode !== 0) {
    throw new Error(extractError(statusRes, 'git status failed'));
  }
  if (hasTrackedWorkingTreeChanges(statusRes.stdout)) {
    throw new Error(
      `${label}: the remote has ${behind} new commit(s), but the working tree has uncommitted changes — ` +
        `commit or stash them, or run Sync/Pull to integrate the remote changes.`,
    );
  }
  options.onProgress?.(`Rebasing ${label} onto ${remote} (${behind} commit(s) behind)...`);
  const rebaseEnv: NodeJS.ProcessEnv = { ...options.env, GIT_EDITOR: 'true' };
  const rebaseRes = await runGitWithOptions(repoRoot, ['rebase', upstreamRef], {
    timeoutMs: GIT_PULL_TIMEOUT_MS,
    env: rebaseEnv,
  });
  if (rebaseRes.exitCode === 0) {
    return { integrated: true, remoteName: remote };
  }
  const originalDetail = extractError(rebaseRes, 'git rebase failed');
  if (!(await isRebaseInProgress(repoRoot, options.env))) {
    await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
    const detail = originalDetail;
    throw new Error(
      `${label}: could not rebase onto ${remote} (${detail}) — resolve the conflicts via Sync/Pull, then push again. ` +
        `The interrupted rebase was aborted; no work was lost.`,
    );
  }
  // Auto-resolve conflicts that touch ONLY submodule gitlinks when the
  // worktree submodule already contains the remote side (the normal case
  // after bottom-up submodule pushes: worktree holds the merged tip).
  const subPaths = await getSubmodulePathSet(repoRoot, options.env);
  for (let attempt = 0; attempt < 20; attempt++) {
    if (options.isCancelled?.()) {
      await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
      throw new Error('Pull cancelled.');
    }
    const unmerged = await getUnmergedPaths(repoRoot, options.env);
    if (unmerged.length === 0) {
      const cont = await runGitWithOptions(repoRoot, ['rebase', '--continue'], {
        timeoutMs: GIT_PULL_TIMEOUT_MS,
        env: rebaseEnv,
      });
      if (cont.exitCode === 0) {
        if (!(await isRebaseInProgress(repoRoot, options.env))) {
          return { integrated: true, remoteName: remote };
        }
        continue;
      }
      const skip = await runGitWithOptions(repoRoot, ['rebase', '--skip'], {
        timeoutMs: GIT_PULL_TIMEOUT_MS,
        env: rebaseEnv,
      });
      if (skip.exitCode === 0) {
        if (!(await isRebaseInProgress(repoRoot, options.env))) {
          return { integrated: true, remoteName: remote };
        }
        continue;
      }
      await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
      const detail = extractError(cont, originalDetail);
      throw new Error(
        `${label}: could not rebase onto ${remote} (${detail}) — resolve the conflicts via Sync/Pull, then push again. ` +
          `The interrupted rebase was aborted; no work was lost.`,
      );
    }
    const nonSub = unmerged.filter((p) => !subPaths.has(p));
    if (nonSub.length > 0) {
      await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
      throw new Error(
        `${label}: could not rebase onto ${remote} (${originalDetail}) — conflicting file(s) ${nonSub.join(', ')} ` +
          `need manual resolution via Sync/Pull, then push again. The interrupted rebase was aborted; no work was lost.`,
      );
    }
    for (const rel of unmerged) {
      const safety = await isWorktreeSubmoduleResolutionSafe(repoRoot, rel, options.env);
      if (!safety.ok) {
        await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
        throw new Error(
          `${label}: could not rebase onto ${remote} (${originalDetail}) — submodule '${rel}' ${safety.reason}, ` +
            `resolve the conflicts via Sync/Pull, then push again. The interrupted rebase was aborted; no work was lost.`,
        );
      }
      const addRes = await runGitWithOptions(repoRoot, ['add', '--', rel], {
        timeoutMs: GIT_QUERY_TIMEOUT_MS,
        env: options.env,
      });
      if (addRes.exitCode !== 0) {
        await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
        throw new Error(extractError(addRes, 'git add of submodule pointers failed'));
      }
    }
    options.onProgress?.(`Resolved submodule pointer(s) in ${label}, continuing rebase...`);
    const contRes = await runGitWithOptions(repoRoot, ['rebase', '--continue'], {
      timeoutMs: GIT_PULL_TIMEOUT_MS,
      env: rebaseEnv,
    });
    if (contRes.exitCode === 0) {
      if (!(await isRebaseInProgress(repoRoot, options.env))) {
        return { integrated: true, remoteName: remote };
      }
    }
    // Otherwise loop again: either more commits need the same treatment or
    // an emptied pointer commit needs a skip on the next pass.
  }
  await runGitQuery(repoRoot, ['rebase', '--abort'], options.env);
  throw new Error(
    `${label}: could not rebase onto ${remote} (${originalDetail}) — resolve the conflicts via Sync/Pull, then push again. ` +
      `The interrupted rebase was aborted; no work was lost.`,
  );
}

/**
 * Stages submodule gitlinks that moved (e.g. after a nested push rebased
 * them) and records them in an automatic "Update submodule" commit, so the
 * working tree only holds real user changes before a rebase. Returns the
 * recorded submodule paths, or an empty list when there was nothing to do.
 */
export async function recordSubmodulePointers(
  repoRoot: string,
  options: IntegrateRemoteOptions = {},
): Promise<string[]> {
  const modulesRes = await runGitQuery(
    repoRoot,
    ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'],
    options.env,
  );
  if (modulesRes.exitCode !== 0 || !modulesRes.stdout.trim()) {
    return [];
  }
  const subPaths = new Set<string>();
  for (const line of modulesRes.stdout.split(/\r?\n/)) {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx > 0) {
      subPaths.add(line.slice(spaceIdx + 1).trim());
    }
  }
  if (subPaths.size === 0) {
    return [];
  }
  const statusRes = await runGitQuery(repoRoot, ['status', '--porcelain=v1', '-z', '--', '.'], options.env);
  if (statusRes.exitCode !== 0) {
    return [];
  }
  const dirtyGitlinks: string[] = [];
  const parts = statusRes.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4 || entry[2] !== ' ') {
      continue;
    }
    const relPath = entry.slice(3);
    if (subPaths.has(relPath)) {
      dirtyGitlinks.push(relPath);
    }
    const x = entry[0];
    const y = entry[1];
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i++;
    }
  }
  if (dirtyGitlinks.length === 0) {
    return [];
  }
  options.onProgress?.(`Recording updated submodule pointer(s) in ${path.basename(repoRoot)}...`);
  const addRes = await runGitWithOptions(repoRoot, ['add', '--', ...dirtyGitlinks], {
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
    env: options.env,
  });
  if (addRes.exitCode !== 0) {
    throw new Error(extractError(addRes, 'git add of submodule pointers failed'));
  }
  const names = dirtyGitlinks.map((relPath) => relPath.split('/').pop() ?? relPath).join(', ');
  const commitRes = await runGitWithOptions(repoRoot, ['commit', '-m', `Update submodule(s): ${names}`], {
    timeoutMs: GIT_COMMIT_TIMEOUT_MS,
    env: options.env,
  });
  if (commitRes.exitCode !== 0) {
    throw new Error(extractError(commitRes, 'git commit of submodule pointers failed'));
  }
  return dirtyGitlinks;
}

/**
 * True when `git status --porcelain=v1 -z` output contains staged or unstaged
 * TRACKED changes. Untracked files are ignored: they never block a rebase
 * unless they collide, in which case the rebase itself refuses safely.
 */
export function hasTrackedWorkingTreeChanges(porcelainZ: string): boolean {
  const parts = (porcelainZ || '').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 3) {
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const isRename = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    if (x === '?' && y === '?') {
      // Untracked files never block a rebase on their own.
      continue;
    }
    if (x !== ' ' || y !== ' ') {
      return true;
    }
    if (isRename) {
      // Rename/copy records occupy two NUL-separated tokens.
      i++;
    }
  }
  return false;
}

/** Paths declared in `.gitmodules` (e.g. `sub`, `outer/inner`). */
async function getSubmodulePathSet(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<Set<string>> {
  const paths = new Set<string>();
  const res = await runGitQuery(
    repoRoot,
    ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'],
    env,
  );
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return paths;
  }
  for (const line of res.stdout.split(/\r?\n/)) {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx > 0) {
      paths.add(line.slice(spaceIdx + 1).trim());
    }
  }
  return paths;
}

/** Paths with unresolved merge conflicts (stages 1-3 present). */
async function getUnmergedPaths(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const res = await runGitQuery(repoRoot, ['ls-files', '--unmerged', '-z'], env);
  if (res.exitCode !== 0) {
    return [];
  }
  const out = new Set<string>();
  for (const entry of (res.stdout || '').split('\0')) {
    if (!entry) {
      continue;
    }
    const tabIdx = entry.indexOf('\t');
    if (tabIdx >= 0) {
      const rel = entry.slice(tabIdx + 1).trim();
      if (rel) {
        out.add(rel);
      }
    }
  }
  return [...out];
}

/** The blob SHA recorded at a given merge stage (1=base, 2=ours, 3=theirs). */
async function getStageSha(
  repoRoot: string,
  relPath: string,
  stage: 1 | 2 | 3,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const res = await runGitQuery(repoRoot, ['ls-files', '-s', '-z', '--', relPath], env);
  if (res.exitCode !== 0) {
    return null;
  }
  for (const entry of (res.stdout || '').split('\0')) {
    if (!entry) {
      continue;
    }
    const tabIdx = entry.indexOf('\t');
    if (tabIdx < 0) {
      continue;
    }
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    if (meta.length >= 3 && meta[2] === String(stage)) {
      return meta[1];
    }
  }
  return null;
}

async function isRebaseInProgress(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const headCheck = await runGitQuery(
    repoRoot,
    ['rev-parse', '--verify', '--quiet', 'REBASE_HEAD'],
    env,
  );
  if (headCheck.exitCode === 0) {
    return true;
  }
  const gitDirRes = await runGitQuery(repoRoot, ['rev-parse', '--git-dir'], env);
  if (gitDirRes.exitCode !== 0 || !gitDirRes.stdout.trim()) {
    return false;
  }
  const raw = gitDirRes.stdout.trim();
  const gitDir = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  try {
    return (
      fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
      fs.existsSync(path.join(gitDir, 'rebase-apply'))
    );
  } catch {
    return false;
  }
}

/**
 * Whether recording the worktree submodule HEAD as the conflict resolution is
 * safe: the worktree is clean, differs from the remote side, already contains
 * the remote submodule commit, and holds no unpushed submodule commits that a
 * superproject push would then point at.
 */
async function isWorktreeSubmoduleResolutionSafe(
  repoRoot: string,
  relPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const absSub = path.join(repoRoot, relPath);
  try {
    if (!fs.statSync(absSub).isDirectory()) {
      return { ok: false, reason: 'has no worktree directory' };
    }
  } catch {
    return { ok: false, reason: 'has no worktree directory' };
  }
  const headRes = await runGitQuery(absSub, ['rev-parse', 'HEAD'], env);
  if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
    return { ok: false, reason: 'has no HEAD commit' };
  }
  const workHead = headRes.stdout.trim();
  const statusRes = await runGitQuery(absSub, ['status', '--porcelain=v1', '-z'], env);
  if (statusRes.exitCode !== 0) {
    return { ok: false, reason: 'could not check for uncommitted changes' };
  }
  if (hasTrackedWorkingTreeChanges(statusRes.stdout)) {
    return { ok: false, reason: 'has uncommitted changes' };
  }
  const stage2 = await getStageSha(repoRoot, relPath, 2, env);
  if (!stage2) {
    return { ok: false, reason: 'has no remote (stage 2) entry' };
  }
  if (stage2.toLowerCase() === workHead.toLowerCase()) {
    return { ok: false, reason: 'already matches the remote pointer' };
  }
  const ancestorRes = await runGitQuery(absSub, ['merge-base', '--is-ancestor', stage2, workHead], env);
  if (ancestorRes.exitCode !== 0) {
    return { ok: false, reason: 'does not contain the remote submodule commit' };
  }
  const upstreamRes = await runGitQuery(
    absSub,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    env,
  );
  if (upstreamRes.exitCode === 0 && upstreamRes.stdout.trim()) {
    const aheadRes = await runGitQuery(
      absSub,
      ['rev-list', '--count', `${upstreamRes.stdout.trim()}..HEAD`],
      env,
    );
    const ahead = aheadRes.exitCode === 0 ? Number.parseInt(aheadRes.stdout.trim(), 10) : NaN;
    if (!Number.isFinite(ahead) || ahead > 0) {
      return { ok: false, reason: 'has unpushed submodule commits' };
    }
  }
  return { ok: true };
}

type UpstreamState =
  | 'UP_TO_DATE'
  | 'DETACHED'
  | 'NO_REMOTE'
  | 'UNTRACKED_BRANCH'
  | 'NEEDS_PUSH_EXISTING_UPSTREAM'
  | 'NEEDS_PUSH_SET_UPSTREAM';

interface PushPlan {
  readonly state: UpstreamState;
  readonly remoteName?: string;
  readonly branchName?: string;
}

/**
 * Discovers initialized submodules under `repoRoot` in bottom-up (post-order) dependency order.
 */
export async function discoverSubmodulesBottomUp(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<SubmoduleEntry[]> {
  if (!repoRoot || !isDirectorySafe(repoRoot)) {
    return [];
  }
  const normalizedRoot = path.resolve(repoRoot);
  const visitedRoots = new Set<string>([toRealOrNormalized(normalizedRoot)]);
  const entries: SubmoduleEntry[] = [];
  await collectSubmodulesRecursive(normalizedRoot, normalizedRoot, visitedRoots, entries, env);
  return entries;
}

/**
 * Reads the effective `push.recurseSubmodules` setting visible inside `repoRoot`,
 * or returns `null` when unset.
 */
export async function getEffectivePushRecurseSubmodules(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (!repoRoot || !isDirectorySafe(repoRoot)) {
    return null;
  }
  const res = await runGitQuery(repoRoot, ['config', '--get', 'push.recurseSubmodules'], env);
  if (res.exitCode !== 0) {
    return null;
  }
  const trimmed = res.stdout.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

/**
 * Returns true when `push.recurseSubmodules` already pushes submodules (`on-demand`, `only`, or `check`).
 */
export function isRecurseSubmodulesEnabled(configValue: string | null | undefined): boolean {
  if (!configValue) {
    return false;
  }
  const normalized = configValue.trim().toLowerCase();
  return normalized === 'on-demand' || normalized === 'only' || normalized === 'check';
}

/**
 * Configures `git config --global push.recurseSubmodules on-demand`.
 */
export async function enableGlobalRecurseSubmodules(
  workingDir?: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const effectiveDir = workingDir && isDirectorySafe(workingDir) ? workingDir : os.homedir();
  const res = await runGitQuery(
    effectiveDir,
    ['config', '--global', 'push.recurseSubmodules', 'on-demand'],
    env,
  );
  if (res.exitCode !== 0) {
    throw new Error(extractError(res, 'git config --global push.recurseSubmodules on-demand failed'));
  }
}

/**
 * Installs or updates the idempotent bottom-up `pre-push` hook in `repoRoot`.
 */
export async function installPrePushHook(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<HookInstallResult> {
  if (!repoRoot || !isDirectorySafe(repoRoot)) {
    throw new Error(`Repository directory does not exist: ${repoRoot}`);
  }
  const customHooksPathWarning = await checkCustomHooksPath(repoRoot, env);
  const hooksDir = await resolveDefaultHooksDir(repoRoot, env);
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookFile = path.join(hooksDir, 'pre-push');

  const existing = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '';
  const updatedContent = upsertManagedHookBlock(existing, buildHookSnippet());
  const updated = updatedContent !== existing;
  if (updated) {
    fs.writeFileSync(hookFile, updatedContent, 'utf8');
  }
  try {
    fs.chmodSync(hookFile, 0o755);
  } catch {
    // Best-effort permission update on non-POSIX filesystems.
  }
  return { hookFile, updated, customHooksPathWarning };
}

/**
 * Pushes initialized submodules with unpushed commits bottom-up.
 * In `'autoWhenNotConfigured'` mode, skips when `push.recurseSubmodules` is already enabled.
 */
export async function pushPendingSubmodules(
  repoRoot: string,
  options: PushSubmodulesOptions = {},
): Promise<PushResult> {
  if (!repoRoot || !isDirectorySafe(repoRoot)) {
    return emptyResult(false);
  }
  const mode = options.mode ?? 'autoWhenNotConfigured';
  if (mode === 'autoWhenNotConfigured') {
    const configured = await getEffectivePushRecurseSubmodules(repoRoot, options.env);
    if (isRecurseSubmodulesEnabled(configured)) {
      return emptyResult(true);
    }
  }

  const excluded = normalizeExcludedRoots(options.excludedRoots);
  const submodules = await discoverSubmodulesBottomUp(repoRoot, options.env);
  const pushedSubmodules: string[] = [];
  const skippedDetachedSubmodules: string[] = [];
  const failedSubmodules: Record<string, string> = {};

  for (const submodule of submodules) {
    if (options.isCancelled?.()) {
      throw new Error('Submodule push cancelled.');
    }
    if (excluded.has(toRealOrNormalized(submodule.root))) {
      continue;
    }

    const plan = await computePushPlan(submodule, options.env);
    if (plan.state === 'DETACHED') {
      skippedDetachedSubmodules.push(submodule.relativePath);
      continue;
    }
    if (plan.state !== 'NEEDS_PUSH_EXISTING_UPSTREAM' && plan.state !== 'NEEDS_PUSH_SET_UPSTREAM') {
      continue;
    }

    try {
      await fetchAndIntegrateRemote(submodule.root, {
        remoteName: plan.remoteName ?? null,
        branchName: plan.branchName ?? null,
        onProgress: options.onProgress,
        isCancelled: options.isCancelled,
        env: options.env,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      failedSubmodules[submodule.relativePath] = detail;
      break;
    }

    options.onProgress?.(`Pushing submodule ${submodule.relativePath}...`);
    const pushWatcher = startCancelWatcher(options.isCancelled);
    let pushRes;
    try {
      pushRes = await executeSubmodulePush(
        submodule.root,
        plan,
        {
          remoteName: plan.remoteName ?? null,
          branchName: plan.branchName ?? null,
          onProgress: options.onProgress,
          isCancelled: options.isCancelled,
          env: options.env,
        },
        pushWatcher.signal,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      failedSubmodules[submodule.relativePath] = detail;
      break;
    } finally {
      pushWatcher.stop();
    }
    if (pushRes.exitCode === 0) {
      pushedSubmodules.push(submodule.relativePath);
    } else {
      failedSubmodules[submodule.relativePath] = extractError(pushRes, 'git push failed');
      break;
    }
  }

  return {
    pushedSubmodules,
    skippedDetachedSubmodules,
    failedSubmodules,
    skippedBecauseConfigured: false,
  };
}

/**
 * Pushes ahead submodules bottom-up and then pushes `repoRoot` itself.
 */
export async function pushSubmodulesAndRepo(
  repoRoot: string,
  options: Omit<PushSubmodulesOptions, 'mode' | 'excludedRoots'> = {},
): Promise<PushResult> {
  const subResult = await pushPendingSubmodules(repoRoot, {
    ...options,
    mode: 'always',
  });
  if (hasFailures(subResult)) {
    return subResult;
  }
  if (options.isCancelled?.()) {
    throw new Error('Repository push cancelled.');
  }
  try {
    await fetchAndIntegrateRemote(repoRoot, {
      onProgress: options.onProgress,
      isCancelled: options.isCancelled,
      env: options.env,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      pushedSubmodules: subResult.pushedSubmodules,
      skippedDetachedSubmodules: subResult.skippedDetachedSubmodules,
      failedSubmodules: { ...subResult.failedSubmodules, '.': detail },
      skippedBecauseConfigured: subResult.skippedBecauseConfigured,
    };
  }
  options.onProgress?.(`Pushing repository ${path.basename(repoRoot)}...`);
  const parentWatcher = startCancelWatcher(options.isCancelled);
  let parentPush;
  try {
    parentPush = await executePushWithLockRecovery(
      repoRoot,
      ['push'],
      {
        onProgress: options.onProgress,
        isCancelled: options.isCancelled,
        env: options.env,
      },
      parentWatcher.signal,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      pushedSubmodules: subResult.pushedSubmodules,
      skippedDetachedSubmodules: subResult.skippedDetachedSubmodules,
      failedSubmodules: { ...subResult.failedSubmodules, '.': detail },
      skippedBecauseConfigured: subResult.skippedBecauseConfigured,
    };
  } finally {
    parentWatcher.stop();
  }
  if (parentPush.exitCode !== 0) {
    return {
      pushedSubmodules: subResult.pushedSubmodules,
      skippedDetachedSubmodules: subResult.skippedDetachedSubmodules,
      failedSubmodules: {
        ...subResult.failedSubmodules,
        '.': extractError(parentPush, 'git push failed'),
      },
      skippedBecauseConfigured: false,
    };
  }
  return subResult;
}

/**
 * Resolves the repository root to operate on, preferring an enclosing workspace superproject
 * that declares `.gitmodules` over a file inside one of its child submodules unless that submodule
 * itself declares nested `.gitmodules`.
 */
export function resolveTargetRepoRoot(
  candidatePaths: readonly string[],
  workspaceDirs: readonly string[],
): string | null {
  let selectedRoot: string | null = null;
  for (const candidate of candidatePaths) {
    const loc = findGitLocation(candidate);
    if (loc) {
      selectedRoot = loc.repoRoot;
      break;
    }
  }

  let workspaceSuperRoot: string | null = null;
  for (const dir of workspaceDirs) {
    const loc = findGitLocation(dir);
    if (!loc) {
      continue;
    }
    if (!workspaceSuperRoot) {
      workspaceSuperRoot = loc.repoRoot;
    }
    if (fs.existsSync(path.join(loc.repoRoot, '.gitmodules'))) {
      workspaceSuperRoot = loc.repoRoot;
      break;
    }
  }

  if (
    workspaceSuperRoot &&
    fs.existsSync(path.join(workspaceSuperRoot, '.gitmodules')) &&
    (!selectedRoot || !fs.existsSync(path.join(selectedRoot, '.gitmodules')))
  ) {
    return workspaceSuperRoot;
  }
  return selectedRoot ?? workspaceSuperRoot;
}

export function hasFailures(result: PushResult): boolean {
  return Object.keys(result.failedSubmodules).length > 0;
}

export function formatFailureSummary(result: PushResult): string {
  return Object.entries(result.failedSubmodules)
    .map(([repo, err]) => `${repo}: ${err}`)
    .join('; ');
}

export function upsertManagedHookBlock(existingContent: string, managedBlock: string): string {
  const base = existingContent ?? '';
  const beginIdx = base.indexOf(HOOK_BEGIN_MARKER);
  const endIdx = beginIdx >= 0 ? base.indexOf(HOOK_END_MARKER, beginIdx) : -1;
  if (beginIdx >= 0 && endIdx >= beginIdx) {
    const afterEnd = endIdx + HOOK_END_MARKER.length;
    return `${base.slice(0, beginIdx)}${managedBlock}${base.slice(afterEnd)}`;
  }
  if (!base.trim()) {
    return `#!/usr/bin/env sh\n${managedBlock}\n`;
  }
  const separator = base.endsWith('\n') ? '\n' : '\n\n';
  return `${base}${separator}${managedBlock}\n`;
}

export function buildHookSnippet(): string {
  return [
    HOOK_BEGIN_MARKER,
    'if [ "${GITHUB_SAN_SUBMODULE_HOOK_ACTIVE:-0}" != "1" ] && [ -f .gitmodules ]; then',
    '  GITHUB_SAN_SUBMODULE_HOOK_ACTIVE=1',
    '  export GITHUB_SAN_SUBMODULE_HOOK_ACTIVE',
    '  _github_san_push_submodules() {',
    '    _parent="$1"',
    '    [ -f "$_parent/.gitmodules" ] || return 0',
    '    _paths=$(git -C "$_parent" config --file .gitmodules --get-regexp \'^submodule\\..*\\.path$\' 2>/dev/null | sed \'s/^[^ ]* //\')',
    '    [ -n "$_paths" ] || return 0',
    '    _old_ifs=$IFS',
    "    IFS='\n'",
    '    for _rel in $_paths; do',
    '      [ -n "$_rel" ] || continue',
    '      _sub="$_parent/$_rel"',
    '      [ -e "$_sub/.git" ] || continue',
    '      ( _github_san_push_submodules "$_sub" ) || return 1',
    '      _branch=$(git -C "$_sub" symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
    '      [ -n "$_branch" ] || continue',
    '      if _upstream=$(git -C "$_sub" rev-parse --abbrev-ref --symbolic-full-name \'@{u}\' 2>/dev/null); then',
    '        _ahead=$(git -C "$_sub" rev-list --count "$_upstream..HEAD" 2>/dev/null || echo 0)',
    '        if [ "$_ahead" -gt 0 ]; then',
    '          git -C "$_sub" push >&2 || return 1',
    '        fi',
    '      else',
    '        _remote=$(git -C "$_sub" remote | grep -x origin || git -C "$_sub" remote | head -n 1)',
    '        if [ -n "$_remote" ] && git -C "$_sub" show-ref --verify --quiet "refs/remotes/$_remote/$_branch" 2>/dev/null; then',
    '          _ahead=$(git -C "$_sub" rev-list --count "refs/remotes/$_remote/$_branch..HEAD" 2>/dev/null || echo 0)',
    '          if [ "$_ahead" -gt 0 ]; then',
    '            git -C "$_sub" push -u "$_remote" "$_branch" >&2 || return 1',
    '          fi',
    '        fi',
    '      fi',
    '    done',
    '    IFS=$_old_ifs',
    '  }',
    '  ( _github_san_push_submodules "." ) || exit 1',
    'fi',
    HOOK_END_MARKER,
  ].join('\n');
}

async function collectSubmodulesRecursive(
  rootRepo: string,
  currentDir: string,
  visitedRoots: Set<string>,
  out: SubmoduleEntry[],
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const gitmodules = path.join(currentDir, '.gitmodules');
  if (!isFileSafe(gitmodules)) {
    return;
  }
  const pathsByName = await readGitmodulesPropertyMap(currentDir, 'path', env);
  if (pathsByName.size === 0) {
    return;
  }
  const branchByName = await readGitmodulesPropertyMap(currentDir, 'branch', env);
  for (const [name, rel] of pathsByName.entries()) {
    if (!rel.trim()) {
      continue;
    }
    const subRoot = path.resolve(currentDir, rel);
    if (!isDirectorySafe(subRoot) || !fs.existsSync(path.join(subRoot, '.git'))) {
      continue;
    }
    const canonicalSub = toRealOrNormalized(subRoot);
    if (visitedRoots.has(canonicalSub)) {
      continue;
    }
    visitedRoots.add(canonicalSub);
    await collectSubmodulesRecursive(rootRepo, subRoot, visitedRoots, out, env);
    out.push({
      relativePath: toUnixRelativePath(path.relative(rootRepo, subRoot)),
      root: subRoot,
      configuredBranch: branchByName.get(name),
    });
  }
}

async function readGitmodulesPropertyMap(
  dir: string,
  property: string,
  env?: NodeJS.ProcessEnv,
): Promise<Map<string, string>> {
  const res = await runGitQuery(
    dir,
    ['config', '--file', '.gitmodules', '--get-regexp', `^submodule\\..*\\.${property}$`],
    env,
  );
  const map = new Map<string, string>();
  if (res.exitCode !== 0 && !res.stdout.trim()) {
    return map;
  }
  const prefix = 'submodule.';
  const suffix = `.${property}`;
  for (const line of res.stdout.split(/\r?\n/)) {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx <= 0) {
      continue;
    }
    const fullKey = line.slice(0, spaceIdx);
    const value = line.slice(spaceIdx + 1).trim();
    if (fullKey.startsWith(prefix) && fullKey.endsWith(suffix)) {
      const name = fullKey.slice(prefix.length, fullKey.length - suffix.length);
      map.set(name, value);
    }
  }
  return map;
}

async function computePushPlan(
  submodule: SubmoduleEntry,
  env?: NodeJS.ProcessEnv,
): Promise<PushPlan> {
  const branchRes = await runGitQuery(submodule.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env);
  if (branchRes.exitCode !== 0) {
    return { state: 'DETACHED' };
  }
  const branch = branchRes.stdout.trim();
  if (!branch) {
    return { state: 'DETACHED' };
  }

  const upstreamRes = await runGitQuery(
    submodule.root,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    env,
  );
  if (upstreamRes.exitCode === 0 && upstreamRes.stdout.trim()) {
    const ahead = await countAheadCommits(submodule.root, upstreamRes.stdout.trim(), env);
    return {
      state: ahead > 0 ? 'NEEDS_PUSH_EXISTING_UPSTREAM' : 'UP_TO_DATE',
      branchName: branch,
    };
  }

  const remote = await resolvePreferredRemote(submodule.root, env);
  if (!remote) {
    return { state: 'NO_REMOTE', branchName: branch };
  }

  const remoteRef = `refs/remotes/${remote}/${branch}`;
  const refCheck = await runGitQuery(submodule.root, ['show-ref', '--verify', '--quiet', remoteRef], env);
  if (refCheck.exitCode === 0) {
    const ahead = await countAheadCommits(submodule.root, `${remote}/${branch}`, env);
    return {
      state: ahead > 0 ? 'NEEDS_PUSH_SET_UPSTREAM' : 'UP_TO_DATE',
      remoteName: remote,
      branchName: branch,
    };
  }

  if (branch === submodule.configuredBranch && (await hasValidHeadCommit(submodule.root, env))) {
    return {
      state: 'NEEDS_PUSH_SET_UPSTREAM',
      remoteName: remote,
      branchName: branch,
    };
  }
  return { state: 'UNTRACKED_BRANCH', remoteName: remote, branchName: branch };
}

function executeSubmodulePush(
  subRoot: string,
  plan: PushPlan,
  options: IntegrateRemoteOptions,
  signal?: AbortSignal,
): Promise<CommandResult> {
  if (plan.state === 'NEEDS_PUSH_SET_UPSTREAM' && plan.remoteName && plan.branchName) {
    return executePushWithLockRecovery(
      subRoot,
      ['push', '-u', plan.remoteName, plan.branchName],
      options,
      signal,
    );
  }
  return executePushWithLockRecovery(subRoot, ['push'], options, signal);
}

/** True when `git push` failed due to a concurrent remote ref-lock race. */
export function isRefLockRaceError(output: string): boolean {
  return /cannot lock ref/i.test(output);
}

async function isBranchAheadOfRemote(
  repoRoot: string,
  remoteName?: string | null,
  branchName?: string | null,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const upstreamRes = await runGitQuery(
    repoRoot,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    env,
  );
  if (upstreamRes.exitCode === 0 && upstreamRes.stdout.trim()) {
    return (await countAheadCommits(repoRoot, upstreamRes.stdout.trim(), env)) > 0;
  }
  if (remoteName && branchName) {
    const remoteRef = `refs/remotes/${remoteName}/${branchName}`;
    await runGitWithOptions(
      repoRoot,
      ['fetch', remoteName, `refs/heads/${branchName}:${remoteRef}`],
      { timeoutMs: GIT_FETCH_TIMEOUT_MS, env },
    );
    const refCheck = await runGitQuery(repoRoot, ['show-ref', '--verify', '--quiet', remoteRef], env);
    if (refCheck.exitCode === 0) {
      return (await countAheadCommits(repoRoot, `${remoteName}/${branchName}`, env)) > 0;
    }
  }
  return true;
}

/**
 * Runs `git push`, and if the remote rejects with a concurrent `cannot lock ref`
 * race, fetches/integrates the remote branch: if our HEAD is already on the
 * remote (another push landed it first), returns success instead of a spurious
 * failure; otherwise retries the push once.
 */
export async function executePushWithLockRecovery(
  repoRoot: string,
  pushArgs: readonly string[],
  options: IntegrateRemoteOptions = {},
  signal?: AbortSignal,
): Promise<CommandResult> {
  const first = await runGitPush(repoRoot, pushArgs, options.env, signal);
  if (first.exitCode === 0) {
    return first;
  }
  const detail = [first.stderr.trim(), first.stdout.trim()].filter(Boolean).join(' ');
  if (!isRefLockRaceError(detail) || options.isCancelled?.()) {
    return first;
  }
  await fetchAndIntegrateRemote(repoRoot, options);
  const stillAhead = await isBranchAheadOfRemote(
    repoRoot,
    options.remoteName,
    options.branchName,
    options.env,
  );
  if (!stillAhead) {
    return { exitCode: 0, stdout: first.stdout, stderr: '' };
  }
  return runGitPush(repoRoot, pushArgs, options.env, signal);
}

async function countAheadCommits(
  subRoot: string,
  upstreamRef: string,
  env?: NodeJS.ProcessEnv,
): Promise<number> {
  const res = await runGitQuery(subRoot, ['rev-list', '--count', `${upstreamRef}..HEAD`], env);
  if (res.exitCode !== 0) {
    return 0;
  }
  const parsed = Number.parseInt(res.stdout.trim(), 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

async function hasValidHeadCommit(subRoot: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const res = await runGitQuery(subRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], env);
  return res.exitCode === 0;
}

async function resolvePreferredRemote(
  subRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const res = await runGitQuery(subRoot, ['remote'], env);
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return null;
  }
  const remotes = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (remotes.includes('origin')) {
    return 'origin';
  }
  return remotes.length === 1 ? remotes[0] : null;
}

async function checkCustomHooksPath(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const res = await runGitQuery(repoRoot, ['config', '--get', 'core.hooksPath'], env);
  if (res.exitCode === 0 && res.stdout.trim()) {
    return `Git core.hooksPath is set to '${res.stdout.trim()}', which may override .git/hooks/pre-push.`;
  }
  return undefined;
}

async function resolveDefaultHooksDir(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const res = await runGitQuery(repoRoot, ['rev-parse', '--git-common-dir'], env);
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    throw new Error(extractError(res, `Not a Git repository: ${repoRoot}`));
  }
  const rawCommonDir = res.stdout.trim();
  const commonDir = path.isAbsolute(rawCommonDir)
    ? rawCommonDir
    : path.resolve(repoRoot, rawCommonDir);
  return path.join(commonDir, 'hooks');
}

function runGitQuery(
  repoRoot: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  return runGitWithOptions(repoRoot, args, { timeoutMs: GIT_QUERY_TIMEOUT_MS, env });
}

function runGitPush(
  repoRoot: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<CommandResult> {
  return runGitWithOptions(repoRoot, args, { timeoutMs: GIT_PUSH_TIMEOUT_MS, env, signal });
}

/**
 * Polls an `isCancelled` callback and aborts the signal when it fires, so
 * long network operations (fetch, push) actually stop on cancel instead of
 * running to their timeout. The timer is unref'd and must be released with
 * `stop()`; without a callback the signal never aborts.
 */
export function startCancelWatcher(isCancelled?: () => boolean): {
  readonly signal: AbortSignal;
  readonly stop: () => void;
} {
  const controller = new AbortController();
  if (!isCancelled) {
    return { signal: controller.signal, stop: () => {} };
  }
  const timer = setInterval(() => {
    try {
      if (isCancelled()) {
        controller.abort();
      }
    } catch {
      // A throwing callback must not take down the interval; the next poll retries.
    }
  }, 250);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return {
    signal: controller.signal,
    stop: () => clearInterval(timer),
  };
}

function emptyResult(skippedBecauseConfigured: boolean): PushResult {
  return {
    pushedSubmodules: [],
    skippedDetachedSubmodules: [],
    failedSubmodules: {},
    skippedBecauseConfigured,
  };
}

function normalizeExcludedRoots(excludedRoots?: ReadonlySet<string>): Set<string> {
  const normalized = new Set<string>();
  if (!excludedRoots) {
    return normalized;
  }
  for (const p of excludedRoots) {
    if (p) {
      normalized.add(toRealOrNormalized(p));
    }
  }
  return normalized;
}

function toRealOrNormalized(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isDirectorySafe(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFileSafe(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function toUnixRelativePath(rel: string): string {
  const unix = rel.split(path.sep).join('/');
  return unix === '.' ? '' : unix;
}

function extractError(result: CommandResult, fallback: string): string {
  const err = result.stderr.trim();
  if (err) {
    return err;
  }
  const out = result.stdout.trim();
  return out || fallback;
}
