import { execFile, ExecFileException } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface GitLocation {
  readonly repoRoot: string;
  readonly gitDir: string;
}

export interface LineRange {
  readonly oneBasedStart: number;
  readonly oneBasedEnd: number;
}

interface RemoteInfo {
  readonly name: string;
  readonly githubBaseUrl: string;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunGitOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Aborts the spawned process when triggered (wires progress cancellation through). */
  readonly signal?: AbortSignal;
}

const REMOTE_SECTION_PATTERN = /^\[remote\s+"([^"]+)"\s*]$/;
const SCP_REMOTE_PATTERN = /^(?:[^@]+@)?([^:/]+):(.+)$/;
const GIT_TIMEOUT_MS = 10_000;

/**
 * Walks up from `target` to find the enclosing Git working tree root and resolved `.git` directory,
 * supporting normal repositories, Git submodules, and Git worktrees.
 */
export function findGitLocation(target: string): GitLocation | null {
  if (!target) {
    return null;
  }
  const normalized = path.resolve(target);
  let current = isDirectorySafe(normalized) ? normalized : path.dirname(normalized);

  while (true) {
    const dotGit = path.join(current, '.git');
    if (isDirectorySafe(dotGit)) {
      return { repoRoot: current, gitDir: dotGit };
    }
    if (isFileSafe(dotGit)) {
      const resolvedGitDir = resolveGitDirFile(current, dotGit);
      if (
        resolvedGitDir &&
        isDirectorySafe(resolvedGitDir) &&
        gitDirOwnsWorktree(resolvedGitDir, current)
      ) {
        return { repoRoot: current, gitDir: resolvedGitDir };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

/**
 * Maps a local file/folder path to the root-relative Hugo URL form used by
 * `js_include` directives (see the website skill's include resolution rules):
 * the path is made relative to the `vishvAsa` org directory when present
 * (otherwise to the parent of `repoRoot`), prefixed with `/`, and `content/`
 * markdown files lose their `.md` suffix (`_index.md` collapses to its
 * directory), while `static/` paths keep their file name exactly.
 */
export function toHugoIncludePath(fsPath: string, options: { repoRoot?: string | null } = {}): string {
  const normalized = path.resolve(fsPath);
  const segments = normalized.split(path.sep).filter(Boolean);

  let body: string[];
  const orgIndex = segments.indexOf('vishvAsa');
  if (orgIndex >= 0 && orgIndex < segments.length - 1) {
    body = segments.slice(orgIndex + 1);
  } else if (options.repoRoot) {
    const repoRoot = path.resolve(options.repoRoot);
    const rel = path.relative(repoRoot, normalized);
    const relSegments = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) ? rel.split(path.sep).filter(Boolean) : [];
    body = [path.basename(repoRoot), ...relSegments];
  } else {
    body = segments;
  }

  const treeIndex = body.findIndex((segment) => segment === 'content' || segment === 'static');
  const tree = treeIndex >= 0 ? body[treeIndex] : null;
  if (tree === 'content' && body.length > 0) {
    const last = body[body.length - 1];
    if (last === '_index.md' && body.length > 1) {
      body = body.slice(0, -1);
    } else if (last.toLowerCase().endsWith('.md')) {
      body = [...body.slice(0, -1), last.slice(0, -3)];
    }
  }

  return `/${body.join('/')}`;
}

const KNOWN_HUGO_ORG_DIRS = new Set([
  'vishvAsa',
  'sanskrit-coders',
  'sanskrit',
  'jyotisham',
  'subhashita',
  'xetram',
  'hindutva',
  'become-hindu',
]);

function readHugoBaseUrlFromConfig(configPath: string): string | null {
  try {
    const content = fs.readFileSync(configPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) {
        continue;
      }
      const match = /^baseURL\s*=\s*(['"])([^'"]+)\1/i.exec(line);
      if (match) {
        return match[2].trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}

function findHugoSiteRootAndBaseUrl(fsPath: string): { siteRoot: string; baseUrl: string } | null {
  let cur = isDirectorySafe(fsPath) ? fsPath : path.dirname(fsPath);
  while (true) {
    for (const cfgName of ['config.toml', 'hugo.toml']) {
      const cfgPath = path.join(cur, cfgName);
      if (isFileSafe(cfgPath)) {
        const baseUrl = readHugoBaseUrlFromConfig(cfgPath);
        if (baseUrl) {
          return { siteRoot: cur, baseUrl };
        }
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return null;
}

function inferFallbackHugoSite(
  normalized: string,
  repoRoot?: string | null,
): { baseUrl: string; relSegments: string[] } {
  const segments = normalized.split(path.sep).filter(Boolean);
  const orgIdx = segments.findIndex((s) => KNOWN_HUGO_ORG_DIRS.has(s));
  if (orgIdx >= 0 && orgIdx < segments.length - 1) {
    const org = segments[orgIdx];
    const repo = segments[orgIdx + 1];
    const relSegments = segments.slice(orgIdx + 2);
    if (org === 'vishvAsa' && repo === 'rahaShTippanyaH') {
      return { baseUrl: 'https://agnirahas.bitbucket.io/', relSegments };
    }
    if (repo.toLowerCase() === `${org.toLowerCase()}.github.io`) {
      return { baseUrl: `https://${org}.github.io/`, relSegments };
    }
    return { baseUrl: `https://${org}.github.io/${repo}/`, relSegments };
  }
  if (repoRoot) {
    const absRoot = path.resolve(repoRoot);
    const rootBase = path.basename(absRoot);
    const rel = path.relative(absRoot, normalized);
    const relSegments =
      rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) ? rel.split(path.sep).filter(Boolean) : [];
    if (rootBase === 'content' || rootBase === 'static') {
      const siteDir = path.dirname(absRoot);
      const repo = path.basename(siteDir);
      const orgDir = path.basename(path.dirname(siteDir));
      const baseUrl =
        orgDir && orgDir !== '.' ? `https://${orgDir}.github.io/${repo}/` : `https://vishvAsa.github.io/${repo}/`;
      return { baseUrl, relSegments: [rootBase, ...relSegments] };
    }
    const org = path.basename(path.dirname(absRoot));
    const baseUrl =
      org && org !== '.' && KNOWN_HUGO_ORG_DIRS.has(org)
        ? `https://${org}.github.io/${rootBase}/`
        : `https://vishvAsa.github.io/${rootBase}/`;
    return { baseUrl, relSegments };
  }
  const treeIdx = segments.findIndex((s) => s === 'content' || s === 'static');
  if (treeIdx > 0) {
    const repo = segments[treeIdx - 1];
    return { baseUrl: `https://vishvAsa.github.io/${repo}/`, relSegments: segments.slice(treeIdx) };
  }
  return { baseUrl: 'https://vishvAsa.github.io/', relSegments: segments };
}

/**
 * Maps a local file/folder path to its deployed live Hugo URL (using the
 * enclosing site's `config.toml` `baseURL` when present, or org/repo fallback):
 * `content/.../foo.md` -> `<baseURL>.../foo/`, `content/.../_index.md` or
 * `index.md` or folder -> `<baseURL>.../`, `static/.../file` -> `<baseURL>.../file`.
 */
export function toHugoLiveUrl(fsPath: string, options: { repoRoot?: string | null } = {}): string {
  const normalized = path.resolve(fsPath);
  const discovered = findHugoSiteRootAndBaseUrl(normalized);
  let baseUrl: string;
  let relSegments: string[];
  if (discovered) {
    baseUrl = discovered.baseUrl;
    const rel = path.relative(discovered.siteRoot, normalized);
    relSegments =
      rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) ? rel.split(path.sep).filter(Boolean) : [];
  } else {
    const fallback = inferFallbackHugoSite(normalized, options.repoRoot);
    baseUrl = fallback.baseUrl;
    relSegments = fallback.relSegments;
  }

  const normBase = baseUrl.replace(/\/+$/, '') + '/';
  if (relSegments.length === 0) {
    return normBase;
  }

  const isDirOnDisk = isDirectorySafe(normalized);
  const isFileOnDisk = isFileSafe(normalized);
  const tree = relSegments[0] === 'content' || relSegments[0] === 'static' ? relSegments[0] : null;
  let outSegments = tree ? relSegments.slice(1) : relSegments;
  if (outSegments.length === 0) {
    return normBase;
  }

  if (tree === 'content' || (!discovered && tree === null)) {
    const last = outSegments[outSegments.length - 1];
    const lower = last.toLowerCase();
    if (lower === '_index.md' || lower === 'index.md') {
      outSegments = outSegments.slice(0, -1);
      return outSegments.length === 0 ? normBase : `${normBase}${encodePathSegments(outSegments.join('/'))}/`;
    }
    if (lower.endsWith('.md') && !isDirOnDisk && (tree === 'content' || lower !== 'readme.md')) {
      outSegments = [...outSegments.slice(0, -1), last.slice(0, -3)];
      return `${normBase}${encodePathSegments(outSegments.join('/'))}/`;
    }
    const looksLikeDir = isDirOnDisk || (!isFileOnDisk && !path.extname(last));
    return `${normBase}${encodePathSegments(outSegments.join('/'))}${looksLikeDir ? '/' : ''}`;
  }

  const last = outSegments[outSegments.length - 1];
  const looksLikeDir = isDirOnDisk || (!isFileOnDisk && !path.extname(last));
  return `${normBase}${encodePathSegments(outSegments.join('/'))}${looksLikeDir ? '/' : ''}`;
}

/**
 * Parses common Git remote URL forms into `https://github.com/<owner>/<repo>`,
 * or returns `null` when the remote is not a GitHub repository URL.
 */
export function parseGithubBaseUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  let host = '';
  let pathPart = '';
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    const match = SCP_REMOTE_PATTERN.exec(trimmed);
    if (!match) {
      return null;
    }
    host = match[1];
    pathPart = match[2];
  }

  if (host.toLowerCase() !== 'github.com' || !pathPart) {
    return null;
  }

  let cleaned = trimSlashes(pathPart);
  if (cleaned.endsWith('.git')) {
    cleaned = cleaned.slice(0, -4);
  }
  cleaned = trimSlashes(cleaned);

  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return `https://github.com/${parts[0]}/${parts[1]}`;
}

/**
 * Resolves `target` to its canonical GitHub web URL using Git metadata in the enclosing repo/submodule.
 */
export async function resolveGithubUrl(
  target: string,
  lineRange: LineRange | null = null,
): Promise<string> {
  const normalized = path.resolve(target);
  const location = findGitLocation(normalized);
  if (!location) {
    throw new Error(`Not inside a Git repository: ${normalized}`);
  }

  const { repoRoot, gitDir } = location;
  const remoteUrls = await readRemotesViaGit(repoRoot, gitDir);
  const remote = await selectGithubRemote(repoRoot, remoteUrls);
  if (!remote) {
    throw new Error(`No GitHub remote found for repository: ${repoRoot}`);
  }

  const ref = await resolveRemoteRef(repoRoot, remote.name);
  const relativePath = toUnixRelativePath(path.relative(repoRoot, normalized));
  const isDirectory = isDirectorySafe(normalized);

  if (!relativePath) {
    return `${remote.githubBaseUrl}/tree/${encodePathSegments(ref)}`;
  }

  const kind = isDirectory ? 'tree' : 'blob';
  let url = `${remote.githubBaseUrl}/${kind}/${encodePathSegments(ref)}/${encodePathSegments(relativePath)}`;

  if (!isDirectory && lineRange && lineRange.oneBasedStart >= 1) {
    url += `#L${lineRange.oneBasedStart}`;
    if (lineRange.oneBasedEnd > lineRange.oneBasedStart) {
      url += `-L${lineRange.oneBasedEnd}`;
    }
  }
  return url;
}

/**
 * Reads `[remote "<name>"]` URL entries from `<gitDir>/config` or worktree `commondir`.
 */
export function readRemoteUrlsFromConfig(gitDir: string): Map<string, string> {
  const remotes = new Map<string, string>();
  const configPath = resolveConfigPath(gitDir);
  if (!configPath || !isFileSafe(configPath)) {
    return remotes;
  }

  try {
    const content = fs.readFileSync(configPath, 'utf8');
    let currentRemote: string | null = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) {
        continue;
      }
      if (line.startsWith('[')) {
        const match = REMOTE_SECTION_PATTERN.exec(line);
        currentRemote = match ? match[1] : null;
        continue;
      }
      if (currentRemote !== null) {
        const eq = line.indexOf('=');
        if (eq > 0) {
          const key = line.slice(0, eq).trim().toLowerCase();
          if (key === 'url' && !remotes.has(currentRemote)) {
            remotes.set(currentRemote, line.slice(eq + 1).trim());
          }
        }
      }
    }
  } catch {
    // Return any remotes collected before error.
  }
  return remotes;
}

/**
 * URL-encodes each path segment individually while keeping `/` separators unescaped.
 */
export function encodePathSegments(relPath: string): string {
  if (!relPath) {
    return '';
  }
  return relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function resolveGitDirFile(repoRoot: string, dotGitFile: string): string | null {
  try {
    const content = fs.readFileSync(dotGitFile, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.toLowerCase().startsWith('gitdir:')) {
        const target = line.slice('gitdir:'.length).trim();
        if (target) {
          return path.resolve(repoRoot, target);
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * True when `gitDir`'s config claims `currentDir` as its worktree, or when it
 * carries no worktree claim at all (main repositories, linked worktrees).
 * A `core.worktree` pointing elsewhere means the `.git` pointer file is stale
 * — e.g. build output shadowing another repository's gitdir — so the
 * directory is not a repository root and lookup continues upward.
 */
function gitDirOwnsWorktree(gitDir: string, currentDir: string): boolean {
  const claimed = readCoreWorktree(gitDir);
  if (claimed === null) {
    return true;
  }
  return samePath(claimed, currentDir);
}

function readCoreWorktree(gitDir: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
  } catch {
    return null;
  }
  let inCore = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^\[.*\]$/.test(line)) {
      inCore = line.toLowerCase() === '[core]';
      continue;
    }
    if (!inCore) {
      continue;
    }
    const match = /^worktree\s*=\s*(.+?)\s*$/.exec(line);
    if (match) {
      let value = match[1].trim();
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1).replace(/\\(\\|")/g, '$1');
      }
      return value ? path.resolve(gitDir, value) : null;
    }
  }
  return null;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => path.resolve(p).replace(/[\\/]+$/, '');
  if (norm(a) === norm(b)) {
    return true;
  }
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

function resolveConfigPath(gitDir: string): string | null {
  const directConfig = path.join(gitDir, 'config');
  if (isFileSafe(directConfig)) {
    return directConfig;
  }
  const commonDirFile = path.join(gitDir, 'commondir');
  if (isFileSafe(commonDirFile)) {
    try {
      const rel = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (rel) {
        const commonConfig = path.join(path.resolve(gitDir, rel), 'config');
        if (isFileSafe(commonConfig)) {
          return commonConfig;
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function readRemotesViaGit(repoRoot: string, gitDir: string): Promise<Map<string, string>> {
  const result = await runGit(repoRoot, 'remote', '-v');
  const remotes = new Map<string, string>();
  if (result.exitCode === 0) {
    for (const line of result.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const tokens = trimmed.split(/\s+/);
      if (tokens.length >= 2 && !remotes.has(tokens[0])) {
        remotes.set(tokens[0], tokens[1]);
      }
    }
  }
  if (remotes.size === 0) {
    for (const [name, url] of readRemoteUrlsFromConfig(gitDir)) {
      remotes.set(name, url);
    }
  }
  return remotes;
}

async function selectGithubRemote(
  repoRoot: string,
  remoteUrls: Map<string, string>,
): Promise<RemoteInfo | null> {
  const currentBranch = await getCurrentBranch(repoRoot);
  if (currentBranch) {
    const trackedRemoteRes = await runGit(
      repoRoot,
      'config',
      '--get',
      `branch.${currentBranch}.remote`,
    );
    if (trackedRemoteRes.exitCode === 0) {
      const trackedName = trackedRemoteRes.stdout.trim();
      const trackedBase = parseGithubBaseUrl(remoteUrls.get(trackedName));
      if (trackedBase) {
        return { name: trackedName, githubBaseUrl: trackedBase };
      }
    }
  }

  const originBase = parseGithubBaseUrl(remoteUrls.get('origin'));
  if (originBase) {
    return { name: 'origin', githubBaseUrl: originBase };
  }

  for (const [name, url] of remoteUrls.entries()) {
    const base = parseGithubBaseUrl(url);
    if (base) {
      return { name, githubBaseUrl: base };
    }
  }
  return null;
}

async function resolveRemoteRef(repoRoot: string, remoteName: string): Promise<string> {
  const upstreamRes = await runGit(
    repoRoot,
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{u}',
  );
  if (upstreamRes.exitCode === 0) {
    const upstream = upstreamRes.stdout.trim();
    const prefix = `${remoteName}/`;
    if (upstream.startsWith(prefix) && upstream.length > prefix.length) {
      return upstream.slice(prefix.length);
    }
  }

  const branch = await getCurrentBranch(repoRoot);
  if (branch) {
    const remoteBranchRes = await runGit(
      repoRoot,
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/${remoteName}/${branch}`,
    );
    if (remoteBranchRes.exitCode === 0) {
      return branch;
    }
  }

  const headShaRes = await runGit(repoRoot, 'rev-parse', 'HEAD');
  if (headShaRes.exitCode === 0 && headShaRes.stdout.trim()) {
    return headShaRes.stdout.trim();
  }
  throw new Error(`Cannot resolve branch or commit for repository: ${repoRoot}`);
}

async function getCurrentBranch(repoRoot: string): Promise<string | null> {
  const res = await runGit(repoRoot, 'symbolic-ref', '-q', '--short', 'HEAD');
  if (res.exitCode === 0 && res.stdout.trim()) {
    return res.stdout.trim();
  }
  return null;
}

export function runGit(repoRoot: string, ...args: string[]): Promise<CommandResult> {
  return runGitWithOptions(repoRoot, args);
}

export function runGitWithOptions(
  repoRoot: string,
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  // Never let git hang on an interactive credential prompt until the timeout:
  // callers may override via options.env. VS Code's own GIT_ASKPASS (when
  // inherited) still pops the GUI prompt; without any askpass helper git now
  // fails fast instead of stalling.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env };
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repoRoot, ...args],
      { timeout: timeoutMs, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, signal: options.signal },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const execErr = err as ExecFileException;
        if (typeof execErr.code === 'number') {
          resolve({ exitCode: execErr.code, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        if (options.signal?.aborted) {
          reject(new Error(`Cancelled running git -C ${repoRoot} ${args.join(' ')}`));
          return;
        }
        if (execErr.killed) {
          reject(new Error(`Timed out running git -C ${repoRoot} ${args.join(' ')}`));
          return;
        }
        reject(err);
      },
    );
  });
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

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}
