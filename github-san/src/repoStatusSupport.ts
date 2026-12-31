import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { findGitLocation, runGitWithOptions } from './gitHubUrlResolver';

export interface ChangedPath {
  /** Repo-relative path (forward slashes); for renames this is the new path. */
  readonly path: string;
  /** Index status letter. */
  readonly x: string;
  /** Worktree status letter. */
  readonly y: string;
  /** Pre-image path for renames/copies. */
  readonly origPath?: string;
}

export interface RepoSyncState {
  readonly branch: string | null;
  readonly detached: boolean;
  readonly initialCommit: boolean;
  readonly hasUpstream: boolean;
  readonly ahead: number;
  readonly behind: number;
  readonly staged: number;
  readonly unstaged: number;
  readonly untracked: number;
  readonly files: ChangedPath[];
}

export const REPO_WALK_EXCLUDES = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  // Hugo publish directories (generated site output, never sources or repos).
  'build_github',
  'build_bitbucket',
  'agnirahas.bitbucket.org',
  'public',
  'target',
  '.vscode',
  '.idea',
  '__pycache__',
]);

const STATUS_TIMEOUT_MS = 15_000;

/**
 * Parses `git status --porcelain=v1 -b -uall -z` output. With `-z`, records
 * are NUL-separated; renames/copies carry the new path in the status record
 * and the old path in the following record.
 */
export function parseStatusPorcelainZB(raw: string): RepoSyncState {
  const tokens = raw.split('\0');
  const empty: RepoSyncState = {
    branch: null,
    detached: false,
    initialCommit: false,
    hasUpstream: false,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    files: [],
  };
  if (tokens.length === 0 || !tokens[0].startsWith('## ')) {
    return { ...empty, files: parseFileTokens(tokens) };
  }
  const header = tokens[0].slice(3);
  let branch: string | null = null;
  let detached = false;
  let initialCommit = false;
  let hasUpstream = false;
  let ahead = 0;
  let behind = 0;

  if (header.startsWith('HEAD (no branch')) {
    detached = true;
  } else {
    let ref = header;
    if (ref.startsWith('No commits yet on ')) {
      initialCommit = true;
      ref = ref.slice('No commits yet on '.length);
    }
    const dotDotDot = ref.indexOf('...');
    let upstreamPart = '';
    if (dotDotDot >= 0) {
      branch = ref.slice(0, dotDotDot) || null;
      upstreamPart = ref.slice(dotDotDot + 3);
    } else {
      const bracket = ref.indexOf(' [');
      branch = (bracket >= 0 ? ref.slice(0, bracket) : ref) || null;
    }
    if (upstreamPart) {
      const bracket = upstreamPart.indexOf(' [');
      const upstream = bracket >= 0 ? upstreamPart.slice(0, bracket) : upstreamPart;
      const flags = bracket >= 0 ? upstreamPart.slice(bracket) : '';
      if (upstream && !flags.includes('gone')) {
        hasUpstream = true;
        const aheadMatch = /ahead (\d+)/.exec(flags);
        const behindMatch = /behind (\d+)/.exec(flags);
        ahead = aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0;
        behind = behindMatch ? Number.parseInt(behindMatch[1], 10) : 0;
      }
    }
  }

  const files = parseFileTokens(tokens.slice(1));
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const f of files) {
    if (f.x === '?' && f.y === '?') {
      untracked += 1;
      continue;
    }
    if (f.x !== ' ') {
      staged += 1;
    }
    if (f.y !== ' ') {
      unstaged += 1;
    }
  }
  return { branch, detached, initialCommit, hasUpstream, ahead, behind, staged, unstaged, untracked, files };
}

function parseFileTokens(tokens: string[]): ChangedPath[] {
  const files: ChangedPath[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
    const x = token[0];
    const y = token[1];
    if (token[2] !== ' ') {
      continue;
    }
    const relPath = token.slice(3);
    if (!relPath) {
      continue;
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i + 1] ?? '';
      i += origPath ? 1 : 0;
      files.push(origPath ? { path: relPath, x, y, origPath } : { path: relPath, x, y });
      continue;
    }
    files.push({ path: relPath, x, y });
  }
  return files;
}

export type ScopeMatch = 'none' | 'full' | 'partial';

/**
 * Matches a repository against a scope directory: `full` when the repo is the
 * scope or below it, `partial` when the scope is a subdirectory inside the
 * repo (only changes under that subdirectory apply), `none` otherwise.
 */
export function matchScope(repoRoot: string, scope: string | null): ScopeMatch {
  if (!scope) {
    return 'full';
  }
  if (repoRoot === scope) {
    return 'full';
  }
  if (repoRoot.startsWith(scope + path.sep)) {
    return 'full';
  }
  if (scope.startsWith(repoRoot + path.sep)) {
    return 'partial';
  }
  return 'none';
}

/** Scope expressed as a repo-relative forward-slashed path (for `partial` matches). */
export function scopeSubdir(repoRoot: string, scope: string): string {
  return path.relative(repoRoot, scope).split(path.sep).join('/');
}

/** True when a changed path (new or pre-rename side) touches `subRel`. */
export function fileUnderSubdir(file: ChangedPath, subRel: string): boolean {
  if (!subRel || subRel === '.') {
    return true;
  }
  return (
    file.path === subRel ||
    file.path.startsWith(`${subRel}/`) ||
    file.origPath === subRel ||
    (file.origPath !== undefined && file.origPath.startsWith(`${subRel}/`))
  );
}

/**
 * Builds a commit message suggestion like `Update 3 files in content, vedAH_yajuH`,
 * truncated after three repositories. Returns '' when there is nothing to commit.
 */
export function buildCommitSummary(repos: Array<{ label: string; files: number }>): string {
  const dirty = repos.filter((r) => r.files > 0);
  const total = dirty.reduce((n, r) => n + r.files, 0);
  if (total === 0) {
    return '';
  }
  const names = dirty.map((r) => r.label);
  const shown = names.slice(0, 3).join(', ');
  const more = names.length > 3 ? ` (+${names.length - 3} more)` : '';
  return `Update ${total} file${total === 1 ? '' : 's'} in ${shown}${more}`;
}

/**
 * Runs one `git status` and returns branch/sync/file state for `repoRoot`.
 */
export async function getRepoStatus(repoRoot: string): Promise<RepoSyncState> {
  const res = await runGitWithOptions(
    repoRoot,
    ['status', '--porcelain=v1', '-b', '-uall', '-z'],
    { timeoutMs: STATUS_TIMEOUT_MS },
  );
  if (res.exitCode !== 0) {
    const detail = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join(' ');
    throw new Error(detail || `git status failed in ${repoRoot}`);
  }
  return parseStatusPorcelainZB(res.stdout);
}

/**
 * Finds Git working-tree roots under `root` (inclusive) up to `maxDepth`
 * levels, descending into repositories (to catch submodules) but never into
 * `.git`, dependency, or build directories, and never following symlinks.
 */
export function discoverRepos(root: string, maxDepth = 6, exclude: Set<string> = REPO_WALK_EXCLUDES): string[] {
  const repos: string[] = [];
  const seen = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: path.resolve(root), depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.name === '.git')) {
      const loc = findGitLocation(dir);
      const repoRoot = loc ? loc.repoRoot : dir;
      if (!seen.has(repoRoot)) {
        seen.add(repoRoot);
        repos.push(repoRoot);
      }
    }
    if (depth >= maxDepth) {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      if (entry.name === '.git' || exclude.has(entry.name)) {
        continue;
      }
      stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return repos.sort();
}

const RUST_CORE_TIMEOUT_MS = 60_000;

export function resolveRustCoreBinary(explicitBin?: string): string | null {
  if (explicitBin) {
    return fs.existsSync(explicitBin) ? explicitBin : null;
  }
  const exe = process.platform === 'win32' ? 'github-san-core.exe' : 'github-san-core';
  const extRoot = path.resolve(__dirname, '..');
  for (const cand of [
    path.join(extRoot, 'bin', exe),
    path.join(extRoot, 'core', 'target', 'release', exe),
  ]) {
    try {
      if (fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function execRustCoreJson<T>(binPath: string, args: string[], stdinText?: string): Promise<T> {
  return new Promise((resolve, reject) => {
    if (stdinText !== undefined) {
      const child = spawn(binPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Timed out running ${path.basename(binPath)} ${args[0] ?? ''}`));
      }, RUST_CORE_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(stderr.trim() || `github-san-core exited with code ${code}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch (err) {
          reject(err);
        }
      });
      child.stdin.end(stdinText, 'utf8');
      return;
    }

    execFile(
      binPath,
      args,
      { timeout: RUST_CORE_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

export async function discoverReposFast(
  roots: readonly string[],
  maxDepth = 6,
  exclude: Set<string> = REPO_WALK_EXCLUDES,
  explicitBin?: string,
): Promise<string[]> {
  if (roots.length === 0) {
    return [];
  }
  const bin = resolveRustCoreBinary(explicitBin);
  if (bin) {
    try {
      const res = await execRustCoreJson<{ repos: string[] }>(bin, [
        'discover',
        '--max-depth',
        String(maxDepth),
        '--exclude',
        Array.from(exclude).join(','),
        ...roots,
      ]);
      if (Array.isArray(res.repos)) {
        return res.repos;
      }
    } catch {
      // Fall back to JS implementation on helper failure.
    }
  }
  const found: string[] = [];
  for (const root of roots) {
    found.push(...discoverRepos(root, maxDepth, exclude));
  }
  return [...new Set(found)].sort();
}

export async function getRepoStatusesFast(
  repos: readonly string[],
  explicitBin?: string,
): Promise<Map<string, RepoSyncState>> {
  if (repos.length === 0) {
    return new Map();
  }
  const bin = resolveRustCoreBinary(explicitBin);
  if (bin) {
    try {
      const res = await execRustCoreJson<{ statuses: Record<string, RepoSyncState> }>(
        bin,
        ['status'],
        repos.join('\n'),
      );
      if (res && res.statuses && typeof res.statuses === 'object') {
        return new Map(Object.entries(res.statuses));
      }
    } catch {
      // Fall back to JS implementation on helper failure.
    }
  }
  const results = await mapLimit(repos, 8, async (repoRoot) => {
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
  return next;
}

export async function rescanReposFast(
  roots: readonly string[],
  maxDepth = 6,
  maxRepos = 300,
  exclude: Set<string> = REPO_WALK_EXCLUDES,
  explicitBin?: string,
): Promise<{ repos: string[]; statuses: Map<string, RepoSyncState> }> {
  const capped = Math.max(1, maxRepos);
  if (roots.length === 0) {
    return { repos: [], statuses: new Map() };
  }
  const bin = resolveRustCoreBinary(explicitBin);
  if (bin) {
    try {
      const res = await execRustCoreJson<{ repos: string[]; statuses: Record<string, RepoSyncState> }>(bin, [
        'rescan',
        '--max-depth',
        String(maxDepth),
        '--max-repos',
        String(capped),
        '--exclude',
        Array.from(exclude).join(','),
        ...roots,
      ]);
      if (Array.isArray(res.repos) && res.statuses && typeof res.statuses === 'object') {
        return {
          repos: res.repos,
          statuses: new Map(Object.entries(res.statuses)),
        };
      }
    } catch {
      // Fall back to JS implementation on helper failure.
    }
  }
  const found: string[] = [];
  for (const root of roots) {
    found.push(...discoverRepos(root, maxDepth, exclude));
  }
  const repos = [...new Set(found)].sort().slice(0, capped);
  const statuses = await getRepoStatusesFast(repos, '');
  return { repos, statuses };
}

export interface FileTreeDir {
  readonly dirs: Map<string, FileTreeDir>;
  readonly files: ChangedPath[];
}

/** Nests repo-relative file paths into a directory tree. */
export function buildFileTree(files: ChangedPath[]): FileTreeDir {
  const root: FileTreeDir = { dirs: new Map(), files: [] };
  for (const file of files) {
    const segments = file.path.split('/');
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      let child = node.dirs.get(segments[i]);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(segments[i], child);
      }
      node = child;
    }
    node.files.push(file);
  }
  return root;
}

export interface RepoDirNode {
  readonly name: string;
  readonly fullPath: string;
  repoRoot: string | null;
  readonly children: RepoDirNode[];
  repoCount: number;
}

/** Nests repository roots under `workspaceRoot` into a directory tree. */
export function buildRepoTree(workspaceRoot: string, repoRoots: string[]): RepoDirNode {
  const root: RepoDirNode = { name: path.basename(workspaceRoot) || workspaceRoot, fullPath: workspaceRoot, repoRoot: null, children: [], repoCount: 0 };
  const byPath = new Map<string, RepoDirNode>([[workspaceRoot, root]]);
  const ensureDir = (dirPath: string): RepoDirNode => {
    const existing = byPath.get(dirPath);
    if (existing) {
      return existing;
    }
    const parent = ensureDir(path.dirname(dirPath));
    const node: RepoDirNode = { name: path.basename(dirPath), fullPath: dirPath, repoRoot: null, children: [], repoCount: 0 };
    parent.children.push(node);
    byPath.set(dirPath, node);
    return node;
  };
  for (const repoRoot of [...repoRoots].sort()) {
    if (repoRoot === workspaceRoot) {
      root.repoRoot = repoRoot;
      continue;
    }
    if (!repoRoot.startsWith(workspaceRoot + path.sep)) {
      continue;
    }
    const node = ensureDir(repoRoot);
    node.repoRoot = repoRoot;
  }
  const countRepos = (node: RepoDirNode): number => {
    let total = node.repoRoot ? 1 : 0;
    for (const child of node.children) {
      total += countRepos(child);
    }
    (node as { repoCount: number }).repoCount = total;
    return total;
  };
  countRepos(root);
  const sortTree = (node: RepoDirNode): void => {
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of node.children) {
      sortTree(child);
    }
  };
  sortTree(root);
  return root;
}

/** Runs `fn` over items with at most `limit` concurrent executions. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}
