import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  countDiffHunks,
  getCommitPatch,
  getFileContentAtCommit,
  listCommitFiles,
  listFileCommits,
  listSyncCommits,
  materializeCommitFileDiff,
  parseCommitFiles,
  parseFileLog,
  pickPreferredFile,
  resolveParentRef,
} from '../gitHistorySupport';
import type { CommitFile } from '../gitHistorySupport';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepoWithHistory(): { dir: string; hashes: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-history-test-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  const hashes: string[] = [];
  fs.writeFileSync(path.join(dir, 'note.md'), 'line one\n', 'utf8');
  git(dir, 'add', 'note.md');
  git(dir, 'commit', '-m', 'first commit');
  hashes.push(git(dir, 'rev-parse', 'HEAD').trim());
  fs.writeFileSync(path.join(dir, 'note.md'), 'line one\nline two\n', 'utf8');
  git(dir, 'add', 'note.md');
  git(dir, 'commit', '-m', 'second commit');
  hashes.push(git(dir, 'rev-parse', 'HEAD').trim());
  return { dir, hashes };
}

test('parseFileLog parses unit/record separated log output', () => {
  const raw =
    `abc123def456${'\x1f'}abc123d${'\x1f'}A U Thor${'\x1f'}2026-01-02${'\x1f'}second commit${'\x1e'}` +
    `000111222333${'\x1f'}0001112${'\x1f'}B Writer${'\x1f'}2026-01-01${'\x1f'}first commit${'\x1e'}`;
  const parsed = parseFileLog(raw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].hash, 'abc123def456');
  assert.equal(parsed[0].shortHash, 'abc123d');
  assert.equal(parsed[0].subject, 'second commit');
  assert.equal(parsed[1].author, 'B Writer');
});

test('listFileCommits follows file history newest-first', async () => {
  const { dir, hashes } = initRepoWithHistory();
  const commits = await listFileCommits(dir, 'note.md', 50);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].hash, hashes[1]);
  assert.equal(commits[0].subject, 'second commit');
  assert.equal(commits[1].hash, hashes[0]);
});

test('getFileContentAtCommit returns revision content and misses parent of creation', async () => {
  const { dir, hashes } = initRepoWithHistory();
  const atSecond = await getFileContentAtCommit(dir, hashes[1], 'note.md');
  assert.equal(atSecond.found, true);
  assert.match(atSecond.content, /line two/);
  const atFirst = await getFileContentAtCommit(dir, hashes[0], 'note.md');
  assert.equal(atFirst.found, true);
  assert.doesNotMatch(atFirst.content, /line two/);
  const beforeFirst = await getFileContentAtCommit(dir, `${hashes[0]}^`, 'note.md');
  assert.equal(beforeFirst.found, false);
});

test('getCommitPatch contains the diff for the commit', async () => {
  const { dir, hashes } = initRepoWithHistory();
  const patch = await getCommitPatch(dir, hashes[1], 'note.md');
  assert.match(patch, /second commit/);
  assert.match(patch, /line two/);
});

test('parseCommitFiles parses -z added/modified/deleted/renamed records', () => {
  const raw =
    `M\0note.md\0` + `A\0new.md\0` + `D\0gone.md\0` + `R100\0old-name.md\0renamed.md\0`;
  const parsed = parseCommitFiles(raw);
  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed[0], { path: 'note.md', status: 'Modified', statusLetter: 'M' });
  assert.deepEqual(parsed[1], { path: 'new.md', status: 'Added', statusLetter: 'A' });
  assert.deepEqual(parsed[2], { path: 'gone.md', status: 'Deleted', statusLetter: 'D' });
  assert.deepEqual(parsed[3], {
    path: 'renamed.md',
    oldPath: 'old-name.md',
    status: 'Renamed',
    statusLetter: 'R',
  });
});

test('parseCommitFiles parses plain (non-z) name-status records', () => {
  const raw = `M${'\t'}note.md\nR100${'\t'}old-name.md\nrenamed.md\n`;
  const parsed = parseCommitFiles(raw);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { path: 'note.md', status: 'Modified', statusLetter: 'M' });
  assert.deepEqual(parsed[1], {
    path: 'renamed.md',
    oldPath: 'old-name.md',
    status: 'Renamed',
    statusLetter: 'R',
  });
});

test('listCommitFiles lists every file changed by a commit', async () => {
  const { dir, hashes } = initRepoWithHistory();
  const second = await listCommitFiles(dir, hashes[1]);
  assert.equal(second.length, 1);
  assert.equal(second[0].path, 'note.md');
  assert.equal(second[0].status, 'Modified');

  // Root commit diffs against the empty tree: the file shows as Added.
  const first = await listCommitFiles(dir, hashes[0]);
  assert.equal(first.length, 1);
  assert.equal(first[0].path, 'note.md');
  assert.equal(first[0].status, 'Added');

  // A multi-file commit with a rename reports old and new paths.
  execFileSync('git', ['mv', 'note.md', 'renamed.md'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'extra.md'), 'extra\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'rename plus new file'], { cwd: dir });
  const third = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const files = await listCommitFiles(dir, third);
  const byPath = new Map(files.map((f) => [f.path, f]));
  assert.equal(byPath.get('renamed.md')?.status, 'Renamed');
  assert.equal(byPath.get('renamed.md')?.oldPath, 'note.md');
  assert.equal(byPath.get('extra.md')?.status, 'Added');
});

test('resolveParentRef falls back to the empty tree for root commits', async () => {
  const { dir, hashes } = initRepoWithHistory();
  assert.equal(await resolveParentRef(dir, hashes[1]), `${hashes[1]}^`);
  assert.equal(
    await resolveParentRef(dir, hashes[0]),
    '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  );
});

test('countDiffHunks counts hunk headers for one file', async () => {
  const { dir, hashes } = initRepoWithHistory();
  assert.equal(await countDiffHunks(dir, hashes[1], 'note.md'), 1);
  assert.equal(await countDiffHunks(dir, hashes[0], 'note.md'), 1);
  assert.equal(await countDiffHunks(dir, hashes[1], 'missing.md'), 0);
});

test('pickPreferredFile prefers the invoked file, else the first file', () => {
  const files: CommitFile[] = [
    { path: 'a.md', status: 'Modified', statusLetter: 'M' },
    { path: 'renamed.md', oldPath: 'old.md', status: 'Renamed', statusLetter: 'R' },
    { path: 'z.md', status: 'Added', statusLetter: 'A' },
  ];
  assert.equal(pickPreferredFile(files, 'renamed.md')?.path, 'renamed.md');
  assert.equal(pickPreferredFile(files, 'old.md')?.path, 'renamed.md');
  assert.equal(pickPreferredFile(files, 'a.md')?.path, 'a.md');
  assert.equal(pickPreferredFile(files, 'unrelated.md')?.path, 'a.md');
  assert.equal(pickPreferredFile(files, null)?.path, 'a.md');
  assert.equal(pickPreferredFile(files)?.path, 'a.md');
  assert.equal(pickPreferredFile([], 'a.md'), null);
});

test('listSyncCommits separates outgoing and incoming commits', async () => {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-remote-test-'));
  execFileSync('git', ['init', '--bare', '-q'], { cwd: remote });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-work-test-'));
  execFileSync('git', ['clone', '-q', remote, '.'], { cwd: work });
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: work });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: work });
  execFileSync('git', ['checkout', '-qb', 'main'], { cwd: work });
  fs.writeFileSync(path.join(work, 'base.md'), 'base\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: work });
  execFileSync('git', ['commit', '-qm', 'base commit'], { cwd: work });
  execFileSync('git', ['push', '-q', '-u', 'origin', 'main'], { cwd: work });
  execFileSync('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

  // Outgoing: local-only commit.
  fs.writeFileSync(path.join(work, 'mine.md'), 'mine\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: work });
  execFileSync('git', ['commit', '-qm', 'my outgoing change'], { cwd: work });

  // Incoming: commit pushed from a second clone.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-other-test-'));
  execFileSync('git', ['clone', '-q', remote, '.'], { cwd: other });
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: other });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: other });
  fs.writeFileSync(path.join(other, 'theirs.md'), 'theirs\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: other });
  execFileSync('git', ['commit', '-qm', 'their incoming change'], { cwd: other });
  execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: other });

  execFileSync('git', ['fetch', '-q', 'origin'], { cwd: work });
  const sync = await listSyncCommits(work);
  assert.equal(sync.hasUpstream, true);
  assert.equal(sync.ahead.length, 1);
  assert.equal(sync.ahead[0].subject, 'my outgoing change');
  assert.equal(sync.behind.length, 1);
  assert.equal(sync.behind[0].subject, 'their incoming change');

  // Path filtering narrows both sides to touching commits.
  fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(work, 'docs', 'api.md'), 'api\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: work });
  execFileSync('git', ['commit', '-qm', 'docs tweak'], { cwd: work });
  const scoped = await listSyncCommits(work, 50, ['docs']);
  assert.equal(scoped.ahead.length, 1);
  assert.equal(scoped.ahead[0].subject, 'docs tweak');
  assert.equal(scoped.behind.length, 0);
});

test('listSyncCommits reports no upstream for unpushed repos', async () => {
  const { dir } = initRepoWithHistory();
  const sync = await listSyncCommits(dir);
  assert.equal(sync.hasUpstream, false);
  assert.deepEqual(sync.ahead, []);
  assert.deepEqual(sync.behind, []);
});

test('materializeCommitFileDiff writes parent and commit revisions to temp files', async () => {
  const { dir, hashes } = initRepoWithHistory();
  const commit = { hash: hashes[1], shortHash: hashes[1].slice(0, 7), subject: 'second commit' };
  const out = await materializeCommitFileDiff(dir, 'note.md', 'note.md', 'note.md', commit);
  assert.match(fs.readFileSync(out.leftFile, 'utf8'), /line one/);
  assert.doesNotMatch(fs.readFileSync(out.leftFile, 'utf8'), /line two/);
  assert.match(fs.readFileSync(out.rightFile, 'utf8'), /line two/);
  assert.match(out.title, new RegExp(commit.shortHash));
  assert.match(out.title, /note\.md/);
});
