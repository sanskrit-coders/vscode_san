import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  buildAutoCommitMessage,
  commitAndPushRepo,
  inspectRepoCommitState,
  parsePorcelainZPaths,
  parsePorcelainZStatus,
  syncRepoWithAutoCommit,
} from '../commitPushSupport';
import { runGitWithOptions } from '../gitHubUrlResolver';

async function gitSuccess(
  dir: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
): Promise<string> {
  const res = await runGitWithOptions(dir, args, { timeoutMs: 30_000, env });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${dir}: ${res.stderr} / ${res.stdout}`);
  }
  return res.stdout.trim();
}

function makeTestEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: path.join(homeDir, '.gitconfig'),
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

async function setupWorkAndBare(): Promise<{
  root: string;
  bare: string;
  work: string;
  env: NodeJS.ProcessEnv;
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-commit-push-'));
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const env = makeTestEnv(homeDir);
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');

  fs.mkdirSync(bare, { recursive: true });
  await gitSuccess(bare, env, 'init', '--bare', '-b', 'main');
  await gitSuccess(root, env, 'clone', bare, work);
  await gitSuccess(work, env, 'checkout', '-B', 'main');
  fs.writeFileSync(path.join(work, 'README.md'), 'init\n', 'utf8');
  await gitSuccess(work, env, 'add', 'README.md');
  await gitSuccess(work, env, 'commit', '-m', 'init');
  await gitSuccess(work, env, 'push', '-u', 'origin', 'main');

  return { root, bare, work, env };
}

test('parsePorcelainZStatus detects staged, unstaged, untracked, and renames', () => {
  assert.deepEqual(parsePorcelainZStatus(''), {
    hasStaged: false,
    hasUnstagedOrUntracked: false,
  });
  assert.deepEqual(parsePorcelainZStatus('?? new.md\0'), {
    hasStaged: false,
    hasUnstagedOrUntracked: true,
  });
  assert.deepEqual(parsePorcelainZStatus('M  staged.md\0'), {
    hasStaged: true,
    hasUnstagedOrUntracked: false,
  });
  assert.deepEqual(parsePorcelainZStatus('R  new.md\0old.md\0 M dirty.md\0'), {
    hasStaged: true,
    hasUnstagedOrUntracked: true,
  });
});

test('commitAndPushRepo stages all changes, commits, and pushes when nothing is staged', async () => {
  const { root, bare, work, env } = await setupWorkAndBare();
  try {
    fs.writeFileSync(path.join(work, 'README.md'), 'updated\n', 'utf8');
    fs.writeFileSync(path.join(work, 'new_file.md'), 'new\n', 'utf8');

    const result = await commitAndPushRepo(work, 'update and add', { env });
    assert.deepEqual(result, {
      committed: true,
      stagedAll: true,
      pushedRepo: true,
      pushedSubmodules: [],
      nothingToDo: false,
    });

    const localHead = await gitSuccess(work, env, 'rev-parse', 'HEAD');
    const remoteHead = await gitSuccess(bare, env, 'rev-parse', 'refs/heads/main');
    assert.equal(localHead, remoteHead);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('commitAndPushRepo commits only staged changes when index already has staged entries', async () => {
  const { root, bare, work, env } = await setupWorkAndBare();
  try {
    fs.writeFileSync(path.join(work, 'staged.md'), 'staged\n', 'utf8');
    fs.writeFileSync(path.join(work, 'unstaged.md'), 'unstaged\n', 'utf8');
    await gitSuccess(work, env, 'add', 'staged.md');

    const result = await commitAndPushRepo(work, 'only staged', { env });
    assert.equal(result.committed, true);
    assert.equal(result.stagedAll, false);
    assert.equal(result.pushedRepo, true);

    const status = await gitSuccess(work, env, 'status', '--porcelain');
    assert.equal(status, '?? unstaged.md');

    const remoteFiles = await gitSuccess(bare, env, 'ls-tree', '--name-only', 'refs/heads/main');
    assert.ok(remoteFiles.includes('staged.md'));
    assert.ok(!remoteFiles.includes('unstaged.md'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('commitAndPushRepo pushes ahead commits when clean and reports nothingToDo when up to date', async () => {
  const { root, bare, work, env } = await setupWorkAndBare();
  try {
    const cleanState = await inspectRepoCommitState(work, env);
    assert.equal(cleanState.hasChanges, false);
    assert.equal(cleanState.aheadCount, 0);

    const idle = await commitAndPushRepo(work, undefined, { env });
    assert.equal(idle.nothingToDo, true);

    fs.writeFileSync(path.join(work, 'README.md'), 'ahead\n', 'utf8');
    await gitSuccess(work, env, 'add', 'README.md');
    await gitSuccess(work, env, 'commit', '-m', 'local only');

    const aheadResult = await commitAndPushRepo(work, undefined, { env });
    assert.equal(aheadResult.committed, false);
    assert.equal(aheadResult.pushedRepo, true);
    assert.equal(aheadResult.nothingToDo, false);

    const localHead = await gitSuccess(work, env, 'rev-parse', 'HEAD');
    const remoteHead = await gitSuccess(bare, env, 'rev-parse', 'refs/heads/main');
    assert.equal(localHead, remoteHead);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildAutoCommitMessage summarizes staged or dirty paths concisely', () => {
  assert.equal(buildAutoCommitMessage('/ws/rAmAnujIyam/content', ''), '');
  assert.equal(
    buildAutoCommitMessage('/ws/rAmAnujIyam/content', ' M tattvam/foo.md\0'),
    'Update tattvam/foo.md',
  );
  assert.equal(
    buildAutoCommitMessage('/ws/rAmAnujIyam/content', 'M  staged.md\0 M unstaged.md\0'),
    'Update staged.md',
  );
  assert.equal(
    buildAutoCommitMessage(
      '/ws/rAmAnujIyam/content',
      ' M a.md\0 M b.md\0?? c.md\0 M d.md\0',
    ),
    'Update 4 files in rAmAnujIyam/content (a.md, b.md, c.md, +1 more)',
  );
  assert.deepEqual(
    parsePorcelainZPaths('R  new.md\0old.md\0 M dirty.md\0'),
    { stagedPaths: ['new.md'], allPaths: ['new.md', 'dirty.md'] },
  );
});

test('handleCommitAndPush uses auto-generated commit message without showInputBox popup', () => {
  const extSrc = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'extension.ts'), 'utf8');
  const start = extSrc.indexOf('async function handleCommitAndPush(');
  const end = extSrc.indexOf('async function handlePushWithSubmodules(', start);
  assert.ok(start >= 0 && end > start);
  const fnBody = extSrc.slice(start, end);
  assert.ok(!fnBody.includes('showInputBox'), 'handleCommitAndPush should autoset commit message instead of popping showInputBox');
  assert.ok(fnBody.includes('suggestedCommitMessage'));
});

test('syncRepoWithAutoCommit commits uncommitted local changes, rebases over new remote commits, and pushes', async () => {
  const { root, bare, work, env } = await setupWorkAndBare();
  try {
    // Push a remote commit from a second clone so `work` is behind.
    const other = path.join(root, 'other');
    await gitSuccess(root, env, 'clone', bare, other);
    await gitSuccess(other, env, 'checkout', 'main');
    fs.writeFileSync(path.join(other, 'remote.md'), 'from remote\n', 'utf8');
    await gitSuccess(other, env, 'add', 'remote.md');
    await gitSuccess(other, env, 'commit', '-m', 'remote addition');
    await gitSuccess(other, env, 'push', 'origin', 'main');

    // Make both staged and unstaged uncommitted changes in `work`.
    fs.writeFileSync(path.join(work, 'staged_local.md'), 'staged\n', 'utf8');
    await gitSuccess(work, env, 'add', 'staged_local.md');
    fs.writeFileSync(path.join(work, 'unstaged_local.md'), 'unstaged\n', 'utf8');

    const syncRes = await syncRepoWithAutoCommit(work, { env });
    assert.equal(syncRes.committed, true);
    assert.equal(syncRes.integrated, true);
    assert.equal(syncRes.pushed, true);

    const localHead = await gitSuccess(work, env, 'rev-parse', 'HEAD');
    const remoteHead = await gitSuccess(bare, env, 'rev-parse', 'refs/heads/main');
    assert.equal(localHead, remoteHead);
    assert.equal(fs.readFileSync(path.join(work, 'remote.md'), 'utf8'), 'from remote\n');
    assert.equal(fs.readFileSync(path.join(work, 'staged_local.md'), 'utf8'), 'staged\n');
    assert.equal(fs.readFileSync(path.join(work, 'unstaged_local.md'), 'utf8'), 'unstaged\n');
    assert.equal(await gitSuccess(work, env, 'status', '--porcelain'), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
