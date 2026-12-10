import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runGit } from './gitHubUrlResolver';

export interface FileCommit {
  readonly hash: string;
  readonly shortHash: string;
  readonly author: string;
  readonly date: string;
  readonly subject: string;
}

/** Minimal commit identity used when opening diffs (satisfied by FileCommit). */
export interface CommitRef {
  readonly hash: string;
  readonly shortHash: string;
  readonly subject: string;
}

const FIELD_SEP = '\x1f';
const RECORD_SEP = '\x1e';

/**
 * Parses `git log --format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e` output into commits.
 */
export function parseFileLog(raw: string): FileCommit[] {
  const commits: FileCommit[] = [];
  for (const record of raw.split(RECORD_SEP)) {
    const trimmed = record.trim();
    if (!trimmed) {
      continue;
    }
    const fields = trimmed.split(FIELD_SEP);
    if (fields.length < 5) {
      continue;
    }
    const [hash, shortHash, author, date, ...subjectParts] = fields;
    if (!hash || !/^[0-9a-f]{4,}$/i.test(hash.trim())) {
      continue;
    }
    commits.push({
      hash: hash.trim(),
      shortHash: (shortHash || hash.slice(0, 7)).trim(),
      author: (author || '').trim(),
      date: (date || '').trim(),
      subject: subjectParts.join(FIELD_SEP).trim() || '(no message)',
    });
  }
  return commits;
}

/**
 * Lists commits touching `relPath` (repo-relative, forward slashes) newest-first,
 * following renames. Returns `[]` when the file has no history.
 */
export async function listFileCommits(
  repoRoot: string,
  relPath: string,
  limit = 200,
): Promise<FileCommit[]> {
  const result = await runGit(
    repoRoot,
    'log',
    '--follow',
    '--no-decorate',
    `--max-count=${Math.max(1, limit)}`,
    '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e',
    '--date=short',
    '--',
    relPath,
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `git log failed for ${relPath}`);
  }
  return parseFileLog(result.stdout);
}

/**
 * Reads file content at `hash` (`git show <hash>:<relPath>`).
 * Returns `{ found: false }` when the file did not exist at that commit
 * (e.g. parent of the commit that created it, or pre-rename path).
 */
export async function getFileContentAtCommit(
  repoRoot: string,
  hash: string,
  relPath: string,
): Promise<{ readonly found: boolean; readonly content: string }> {
  const result = await runGit(repoRoot, 'show', `${hash}:${relPath}`);
  if (result.exitCode !== 0) {
    return { found: false, content: '' };
  }
  return { found: true, content: result.stdout };
}

export type ChangeStatus =
  | 'Added'
  | 'Modified'
  | 'Deleted'
  | 'Renamed'
  | 'Copied'
  | 'Typechange'
  | 'Unmerged'
  | 'Unknown';

export interface CommitFile {
  /** Path at this commit (new path for renames/copies). */
  readonly path: string;
  /** Pre-image path for renames/copies (used to read parent content). */
  readonly oldPath?: string;
  readonly status: ChangeStatus;
  readonly statusLetter: string;
}

const STATUS_LABELS: Record<string, ChangeStatus> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Typechange',
  U: 'Unmerged',
};

const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Parses `git diff --name-status -M <parent> <hash>` output. With `-z` each
 * change record is `STATUS[SCORE]` NUL `PATH` NUL (renames/copies append the
 * new path as a second NUL-terminated token); without `-z` each record is
 * `STATUS[SCORE]\tPATH` newline-terminated (renames/copies likewise append
 * the new path on the next line).
 */
export function parseCommitFiles(raw: string): CommitFile[] {
  const files: CommitFile[] = [];
  const push = (letter: string, filePath: string, oldPath?: string): void => {
    files.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      status: STATUS_LABELS[letter] ?? 'Unknown',
      statusLetter: letter,
    });
  };
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    for (const record of tokens[i].split('\n')) {
      if (!record) {
        continue;
      }
      const tab = record.indexOf('\t');
      if (tab > 0) {
        // Non-z form: `STATUS\tPATH`, rename new-path follows on next line.
        const letter = record[0];
        const relPath = record.slice(tab + 1);
        if (!relPath) {
          continue;
        }
        if (letter === 'R' || letter === 'C') {
          const lines = tokens[i].split('\n');
          const at = lines.indexOf(record);
          const newPath = at >= 0 ? (lines[at + 1] ?? '') : '';
          push(letter, newPath || relPath, newPath ? relPath : undefined);
        } else {
          push(letter, relPath);
        }
        continue;
      }
      const match = /^([AMDRCTUX])(\d*)$/.exec(record);
      if (!match) {
        continue;
      }
      const letter = match[1];
      if (letter === 'R' || letter === 'C') {
        const oldPath = tokens[i + 1] ?? '';
        const newPath = tokens[i + 2] ?? '';
        if (!oldPath || !newPath || isStatusToken(newPath)) {
          continue;
        }
        push(letter, newPath, oldPath);
        i += 2;
      } else {
        const relPath = tokens[i + 1] ?? '';
        if (!relPath || isStatusToken(relPath)) {
          continue;
        }
        push(letter, relPath);
        i += 1;
      }
    }
  }
  return files;
}

function isStatusToken(token: string): boolean {
  return /^[AMDRCTUX]\d{0,3}$/.test(token);
}

/** Resolves `${hash}^`, falling back to the empty tree for root commits. */
export async function resolveParentRef(repoRoot: string, hash: string): Promise<string> {
  const parentRes = await runGit(repoRoot, 'rev-parse', '--verify', '--quiet', `${hash}^`);
  if (parentRes.exitCode === 0 && parentRes.stdout.trim()) {
    return `${hash}^`;
  }
  return EMPTY_TREE_HASH;
}

/**
 * Lists files changed by `hash` (against its first parent, or the empty tree
 * for root commits), with rename detection. Returns `[]` for empty commits.
 */
export async function listCommitFiles(repoRoot: string, hash: string): Promise<CommitFile[]> {
  const parentRef = await resolveParentRef(repoRoot, hash);
  const result = await runGit(
    repoRoot,
    'diff',
    '--name-status',
    '-z',
    '-M',
    parentRef,
    hash,
    '--',
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `git diff failed for ${hash}`);
  }
  return parseCommitFiles(result.stdout);
}

export interface MaterializedDiff {
  readonly leftFile: string;
  readonly rightFile: string;
  readonly title: string;
}

export interface SyncCommits {
  readonly hasUpstream: boolean;
  readonly ahead: FileCommit[];
  readonly behind: FileCommit[];
}

/**
 * Lists outgoing (`upstream..HEAD`, to push) and incoming (`HEAD..upstream`,
 * to pull) commits, newest first, capped at `limit` each, optionally narrowed
 * to `paths`. Returns empty lists when the repo tracks no upstream.
 */
export async function listSyncCommits(
  repoRoot: string,
  limit = 50,
  paths: string[] = [],
): Promise<SyncCommits> {
  const upRes = await runGit(repoRoot, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  const upstream = upRes.exitCode === 0 ? upRes.stdout.trim() : '';
  if (!upstream) {
    return { hasUpstream: false, ahead: [], behind: [] };
  }
  const fmt = [
    'log',
    '--no-decorate',
    `--max-count=${Math.max(1, limit)}`,
    '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e',
    '--date=short',
  ];
  const pathArgs = paths.length > 0 ? ['--', ...paths] : [];
  const [outgoing, incoming] = await Promise.all([
    runGit(repoRoot, ...fmt, `${upstream}..HEAD`, ...pathArgs),
    runGit(repoRoot, ...fmt, `HEAD..${upstream}`, ...pathArgs),
  ]);
  return {
    hasUpstream: true,
    ahead: outgoing.exitCode === 0 ? parseFileLog(outgoing.stdout) : [],
    behind: incoming.exitCode === 0 ? parseFileLog(incoming.stdout) : [],
  };
}

/**
 * Picks which commit file to open: the file the user invoked history on when
 * it took part in the commit (matched by new or pre-rename path), otherwise
 * the first changed file. Returns null for empty commits.
 */
export function pickPreferredFile(
  files: CommitFile[],
  targetRelPath?: string | null,
): CommitFile | null {
  if (files.length === 0) {
    return null;
  }
  if (targetRelPath) {
    const match = files.find((f) => f.path === targetRelPath || f.oldPath === targetRelPath);
    if (match) {
      return match;
    }
  }
  return files[0];
}

function truncateSubject(subject: string, max = 60): string {
  return subject.length > max ? `${subject.slice(0, max - 1)}…` : subject;
}

/**
 * Writes parent (`leftFile`) and commit (`rightFile`) revisions of one file to
 * temp files for side-by-side diffing, and registers them for hunk navigation.
 * Missing sides (added/deleted files, renames resolved via `parentRelPath`)
 * become empty files.
 */
export async function materializeCommitFileDiff(
  repoRoot: string,
  relPath: string,
  parentRelPath: string,
  displayBase: string,
  commit: CommitRef,
): Promise<MaterializedDiff> {
  const [right, left] = await Promise.all([
    getFileContentAtCommit(repoRoot, commit.hash, relPath),
    getFileContentAtCommit(repoRoot, `${commit.hash}^`, parentRelPath),
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-history-'));
  const safeBase = displayBase.replace(/[^\w.\-]+/g, '_');
  const leftFile = path.join(tmpDir, `${commit.shortHash}^_${safeBase}`);
  const rightFile = path.join(tmpDir, `${commit.shortHash}_${safeBase}`);
  fs.writeFileSync(leftFile, left.found ? left.content : '', 'utf8');
  fs.writeFileSync(rightFile, right.found ? right.content : '', 'utf8');
  return {
    leftFile,
    rightFile,
    title: `${safeBase} (${commit.shortHash} ${truncateSubject(commit.subject)})`,
  };
}

/**
 * Counts `@@` hunk headers in `git diff -U0` for one file, so hunk navigation
 * can land on the first/last hunk deterministically. Returns 0 on any failure
 * (e.g. binary files, which have no hunks).
 */
export async function countDiffHunks(
  repoRoot: string,
  hash: string,
  relPath: string,
): Promise<number> {
  const parentRef = await resolveParentRef(repoRoot, hash);
  const result = await runGit(repoRoot, 'diff', '-U0', '--no-color', parentRef, hash, '--', relPath);
  if (result.exitCode !== 0) {
    return 0;
  }
  let count = 0;
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('@@')) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns the full patch `git show <hash> -- <relPath>` renders for one commit
 * (commit message + diff), or throws when git fails.
 */
export async function getCommitPatch(
  repoRoot: string,
  hash: string,
  relPath: string,
): Promise<string> {
  const result = await runGit(
    repoRoot,
    'show',
    '--format=medium',
    '--no-ext-diff',
    hash,
    '--',
    relPath,
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `git show failed for ${hash}`);
  }
  return result.stdout;
}
