import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  buildCommitSummary,
  buildFileTree,
  buildRepoTree,
  discoverRepos,
  discoverReposFast,
  fileUnderSubdir,
  getRepoStatus,
  getRepoStatusesFast,
  mapLimit,
  matchScope,
  parseStatusPorcelainZB,
  REPO_WALK_EXCLUDES,
  rescanReposFast,
  resolveRustCoreBinary,
  scopeSubdir,
} from '../repoStatusSupport';

function joinNul(...parts: string[]): string {
  return `${parts.join('\0')}\0`;
}

test('parseStatusPorcelainZB parses branch, sync counts, and file statuses', () => {
  const raw = joinNul(
    '## main...origin/main [ahead 2, behind 1]',
    'M  staged.md',
    ' M unstaged.md',
    'A  added.md',
    'D  deleted.md',
    '?? untracked.md',
    'R  new.md',
    'old.md',
  );
  const parsed = parseStatusPorcelainZB(raw);
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.detached, false);
  assert.equal(parsed.hasUpstream, true);
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);
  assert.equal(parsed.staged, 4);
  assert.equal(parsed.unstaged, 1);
  assert.equal(parsed.untracked, 1);
  assert.equal(parsed.files.length, 6);
  const renamed = parsed.files.find((f) => f.path === 'new.md');
  assert.equal(renamed?.origPath, 'old.md');
  assert.equal(renamed?.x, 'R');
});

test('parseStatusPorcelainZB handles upstream-less, gone, detached, and initial states', () => {
  const plain = parseStatusPorcelainZB(joinNul('## main', '?? a.md'));
  assert.equal(plain.branch, 'main');
  assert.equal(plain.hasUpstream, false);
  assert.equal(plain.ahead, 0);

  const gone = parseStatusPorcelainZB(joinNul('## main...origin/main [gone]', ' M a.md'));
  assert.equal(gone.hasUpstream, false);
  assert.equal(gone.unstaged, 1);

  const detached = parseStatusPorcelainZB(joinNul('## HEAD (no branch)', 'M  a.md'));
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, null);
  assert.equal(detached.staged, 1);

  const initial = parseStatusPorcelainZB(joinNul('## No commits yet on main', 'A  a.md'));
  assert.equal(initial.initialCommit, true);
  assert.equal(initial.branch, 'main');
  assert.equal(initial.staged, 1);

  const aheadOnly = parseStatusPorcelainZB(joinNul('## main...origin/main [ahead 3]', ' M a.md'));
  assert.equal(aheadOnly.ahead, 3);
  assert.equal(aheadOnly.behind, 0);
  assert.equal(aheadOnly.hasUpstream, true);
});

test('getRepoStatus reports real repository state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-status-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'keep.md'), 'b\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'keep.md'), 'b2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'new.md'), 'n\n', 'utf8');

  const state = await getRepoStatus(dir);
  assert.equal(state.branch, 'main');
  assert.equal(state.hasUpstream, false);
  assert.equal(state.unstaged, 1);
  assert.equal(state.untracked, 1);
  assert.deepEqual(
    state.files.map((f) => f.path).sort(),
    ['keep.md', 'new.md'],
  );
});

test('discoverRepos finds nested repos without descending into noise', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-discover-test-'));
  const repoA = path.join(root, 'a');
  const nested = path.join(root, 'group', 'sub', 'nested');
  const plain = path.join(root, 'docs');
  const ignored = path.join(root, 'node_modules', 'dep');
  for (const dir of [repoA, nested, plain, ignored]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(repoA, '.git'));
  fs.mkdirSync(path.join(nested, '.git'));
  fs.mkdirSync(path.join(ignored, '.git'));

  // Hugo-style build output shadowing another repo's gitdir must neither be
  // listed nor descended into.
  const buildGithub = path.join(root, 'build_github');
  fs.mkdirSync(buildGithub, { recursive: true });
  fs.writeFileSync(path.join(buildGithub, '.git'), 'gitdir: ../.git/modules/shadow\n', 'utf8');

  // A stale pointer under an ordinary (non-excluded) name must also be
  // skipped: its gitdir claims a different worktree.
  const elsewhere = path.join(root, 'elsewhere');
  const shadowGitDir = path.join(root, '.git', 'modules', 'shadow');
  fs.mkdirSync(shadowGitDir, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(
    path.join(shadowGitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tworktree = ${elsewhere}\n`,
    'utf8',
  );
  const stale = path.join(root, 'stale_checkout');
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, '.git'), 'gitdir: ../.git/modules/shadow\n', 'utf8');

  const found = discoverRepos(root, 6);
  assert.ok(found.includes(repoA), 'top-level repo found');
  assert.ok(found.includes(nested), 'nested repo found');
  assert.ok(!found.includes(ignored), 'node_modules must not be descended into');
  assert.ok(!found.includes(plain), 'plain dirs are not repos');
  assert.ok(!found.includes(buildGithub), 'hugo publish output must not be listed as a repo');
  assert.ok(!found.includes(stale), 'stale gitdir pointers must not be listed as repos');
});

test('buildFileTree nests files by directory', () => {
  const tree = buildFileTree([
    { path: 'a.md', x: 'M', y: ' ' },
    { path: 'sub/b.md', x: ' ', y: 'M' },
    { path: 'sub/deep/c.md', x: '?', y: '?' },
  ]);
  assert.equal(tree.files.length, 1);
  assert.equal(tree.files[0].path, 'a.md');
  const sub = tree.dirs.get('sub');
  assert.ok(sub);
  assert.equal(sub.files.length, 1);
  assert.equal(sub.files[0].path, 'sub/b.md');
  assert.equal(sub.dirs.get('deep')?.files[0].path, 'sub/deep/c.md');
});

test('buildRepoTree nests repositories under their directories', () => {
  const ws = path.join(os.tmpdir(), 'ws');
  const tree = buildRepoTree(ws, [
    path.join(ws, 'a'),
    path.join(ws, 'group', 'sub', 'nested'),
  ]);
  assert.equal(tree.repoCount, 2);
  const group = tree.children.find((c) => c.name === 'group');
  assert.ok(group);
  assert.equal(group.repoCount, 1);
  assert.equal(group.children[0].children[0].repoRoot, path.join(ws, 'group', 'sub', 'nested'));
  assert.equal(tree.children.find((c) => c.name === 'a')?.repoRoot, path.join(ws, 'a'));
});

test('matchScope distinguishes full, partial, and non-matches', () => {
  const sep = path.sep;
  const repo = ['ws', 'proj'].join(sep);
  assert.equal(matchScope(repo, null), 'full');
  assert.equal(matchScope(repo, repo), 'full');
  assert.equal(matchScope([repo, 'sub'].join(sep), repo), 'full');
  assert.equal(matchScope(repo, ['ws'].join(sep)), 'full');
  assert.equal(matchScope(repo, [repo, 'docs'].join(sep)), 'partial');
  assert.equal(matchScope(repo, ['ws', 'other'].join(sep)), 'none');
});

test('scopeSubdir and fileUnderSubdir narrow partial scopes', () => {
  const sep = path.sep;
  const repo = ['ws', 'proj'].join(sep);
  const scope = [repo, 'docs', 'api'].join(sep);
  assert.equal(scopeSubdir(repo, scope), 'docs/api');
  assert.ok(fileUnderSubdir({ path: 'docs/api/a.md', x: ' ', y: 'M' }, 'docs/api'));
  assert.ok(!fileUnderSubdir({ path: 'docs/other.md', x: ' ', y: 'M' }, 'docs/api'));
  assert.ok(fileUnderSubdir({ path: 'new.md', x: 'R', y: ' ', origPath: 'docs/api/old.md' }, 'docs/api'));
  assert.ok(fileUnderSubdir({ path: 'anything.md', x: 'M', y: ' ' }, ''));
});

test('buildCommitSummary describes dirty repos, truncated after three', () => {
  assert.equal(buildCommitSummary([]), '');
  assert.equal(buildCommitSummary([{ label: 'a', files: 0 }]), '');
  assert.equal(buildCommitSummary([{ label: 'a', files: 1 }]), 'Update 1 file in a');
  assert.equal(
    buildCommitSummary([
      { label: 'a', files: 2 },
      { label: 'b', files: 1 },
    ]),
    'Update 3 files in a, b',
  );
  assert.equal(
    buildCommitSummary([
      { label: 'a', files: 1 },
      { label: 'b', files: 1 },
      { label: 'c', files: 1 },
      { label: 'd', files: 1 },
    ]),
    'Update 4 files in a, b, c (+1 more)',
  );
});

test('mapLimit preserves order with bounded concurrency', async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.ok(peak <= 2, `peak concurrency ${peak} exceeded the limit`);
});

test('discoverRepos excludes build_github, build_bitbucket, and agnirahas.bitbucket.org', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-discover-excl-'));
  try {
    for (const dirName of ['realRepo', 'build_github', 'build_bitbucket', 'agnirahas.bitbucket.org']) {
      const d = path.join(root, dirName);
      fs.mkdirSync(path.join(d, '.git'), { recursive: true });
    }
    const found = discoverRepos(root);
    assert.deepEqual(found, [path.join(root, 'realRepo')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discoverReposFast, getRepoStatusesFast, and rescanReposFast match JS parity with and without Rust core', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-rust-core-'));
  try {
    const bare = path.join(root, 'remote.git');
    const repo1 = path.join(root, 'repo1');
    const sub = path.join(root, 'nested', 'sub');
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(path.dirname(sub), { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['clone', bare, repo1]);
    execFileSync('git', ['-C', repo1, 'config', 'user.email', 't@example.com']);
    execFileSync('git', ['-C', repo1, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo1, 'a.md'), 'hi\n', 'utf8');
    execFileSync('git', ['-C', repo1, 'add', 'a.md']);
    execFileSync('git', ['-C', repo1, 'commit', '-m', 'init']);
    execFileSync('git', ['-C', repo1, 'push', '-u', 'origin', 'main']);
    fs.writeFileSync(path.join(repo1, 'a.md'), 'dirty\n', 'utf8');
    fs.writeFileSync(path.join(repo1, 'new.md'), 'untracked\n', 'utf8');

    execFileSync('git', ['init', '-b', 'main', sub]);
    execFileSync('git', ['-C', sub, 'config', 'user.email', 't@example.com']);
    execFileSync('git', ['-C', sub, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(sub, 's.md'), 's\n', 'utf8');
    execFileSync('git', ['-C', sub, 'add', 's.md']);

    const jsRepos = discoverRepos(root);
    const fallbackRescan = await rescanReposFast([root], 6, 300, REPO_WALK_EXCLUDES, '/nonexistent/bin');
    assert.deepEqual(fallbackRescan.repos, jsRepos);
    assert.equal(fallbackRescan.statuses.get(repo1)?.unstaged, 1);
    assert.equal(fallbackRescan.statuses.get(repo1)?.untracked, 1);
    assert.equal(fallbackRescan.statuses.get(sub)?.staged, 1);

    const rustBin = resolveRustCoreBinary();
    assert.ok(rustBin, 'expected built github-san-core binary to exist');
    const rustRepos = await discoverReposFast([root], 6, REPO_WALK_EXCLUDES, rustBin);
    assert.deepEqual(rustRepos, jsRepos);
    const rustStatuses = await getRepoStatusesFast(rustRepos, rustBin);
    assert.deepEqual(rustStatuses.get(repo1), await getRepoStatus(repo1));
    assert.deepEqual(rustStatuses.get(sub), await getRepoStatus(sub));
    const rustRescan = await rescanReposFast([root], 6, 300, REPO_WALK_EXCLUDES, rustBin);
    assert.deepEqual(rustRescan.repos, jsRepos);
    assert.deepEqual(rustRescan.statuses.get(repo1), await getRepoStatus(repo1));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
