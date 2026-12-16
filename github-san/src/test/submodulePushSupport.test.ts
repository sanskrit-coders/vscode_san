import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { runGitWithOptions } from '../gitHubUrlResolver';
import {
  discoverSubmodulesBottomUp,
  enableGlobalRecurseSubmodules,
  executePushWithLockRecovery,
  fetchAndIntegrateRemote,
  getEffectivePushRecurseSubmodules,
  hasFailures,
  hasTrackedWorkingTreeChanges,
  installPrePushHook,
  isRefLockRaceError,
  pushPendingSubmodules,
  pushSubmodulesAndRepo,
  recordSubmodulePointers,
  resolveTargetRepoRoot,
} from '../submodulePushSupport';

interface NestedFixture {
  readonly root: string;
  readonly superBare: string;
  readonly outerBare: string;
  readonly innerBare: string;
  readonly vendorBare: string;
  readonly superWork: string;
  readonly env: NodeJS.ProcessEnv;
}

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

async function initBareRepo(bareDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  fs.mkdirSync(bareDir, { recursive: true });
  await gitSuccess(bareDir, env, 'init', '--bare', '-b', 'main');
  return bareDir;
}

async function seedBareRepo(
  bareDir: string,
  seedWork: string,
  fileName: string,
  content: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await gitSuccess(path.dirname(bareDir), env, 'clone', bareDir, seedWork);
  await gitSuccess(seedWork, env, 'checkout', '-B', 'main');
  fs.writeFileSync(path.join(seedWork, fileName), content, 'utf8');
  await gitSuccess(seedWork, env, 'add', fileName);
  await gitSuccess(seedWork, env, 'commit', '-m', `init ${fileName}`);
  await gitSuccess(seedWork, env, 'push', '-u', 'origin', 'main');
}

async function createNestedFixture(): Promise<NestedFixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-githubsan-subpush-'));
  const globalCfg = path.join(root, 'gitconfig-global');
  fs.writeFileSync(globalCfg, '', 'utf8');
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  const innerBare = await initBareRepo(path.join(root, 'inner.git'), env);
  const outerBare = await initBareRepo(path.join(root, 'outer.git'), env);
  const vendorBare = await initBareRepo(path.join(root, 'vendor.git'), env);
  const superBare = await initBareRepo(path.join(root, 'super.git'), env);

  await seedBareRepo(innerBare, path.join(root, 'seed-inner'), 'inner.txt', 'inner v1\n', env);
  await seedBareRepo(vendorBare, path.join(root, 'seed-vendor'), 'vendor.txt', 'vendor v1\n', env);

  const seedOuter = path.join(root, 'seed-outer');
  await gitSuccess(root, env, 'clone', outerBare, seedOuter);
  await gitSuccess(seedOuter, env, 'checkout', '-B', 'main');
  fs.writeFileSync(path.join(seedOuter, 'outer.txt'), 'outer v1\n', 'utf8');
  await gitSuccess(seedOuter, env, 'add', 'outer.txt');
  await gitSuccess(seedOuter, env, 'commit', '-m', 'init outer');
  await gitSuccess(seedOuter, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', innerBare, 'inner');
  await gitSuccess(seedOuter, env, 'commit', '-m', 'add inner submodule');
  await gitSuccess(seedOuter, env, 'push', '-u', 'origin', 'main');

  const seedSuper = path.join(root, 'seed-super');
  await gitSuccess(root, env, 'clone', superBare, seedSuper);
  await gitSuccess(seedSuper, env, 'checkout', '-B', 'main');
  fs.writeFileSync(path.join(seedSuper, 'README.md'), 'super v1\n', 'utf8');
  await gitSuccess(seedSuper, env, 'add', 'README.md');
  await gitSuccess(seedSuper, env, 'commit', '-m', 'init super');
  await gitSuccess(seedSuper, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', outerBare, 'outer');
  await gitSuccess(seedSuper, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', vendorBare, 'vendor');
  await gitSuccess(seedSuper, env, 'commit', '-m', 'add outer and vendor submodules');
  await gitSuccess(seedSuper, env, 'push', '-u', 'origin', 'main');

  const superWork = path.join(root, 'work-super');
  await gitSuccess(
    root,
    env,
    '-c',
    'protocol.file.allow=always',
    'clone',
    '--recurse-submodules',
    superBare,
    superWork,
  );
  await gitSuccess(path.join(superWork, 'outer'), env, 'checkout', '-B', 'main', '--track', 'origin/main');
  await gitSuccess(path.join(superWork, 'outer/inner'), env, 'checkout', '-B', 'main', '--track', 'origin/main');

  return { root, superBare, outerBare, innerBare, vendorBare, superWork, env };
}

test('discoverSubmodulesBottomUp and pushPendingSubmodules auto-push bottom-up when unset', async () => {
  const f = await createNestedFixture();
  try {
    const discovered = await discoverSubmodulesBottomUp(f.superWork, f.env);
    assert.deepEqual(
      discovered.map((d) => d.relativePath),
      ['outer/inner', 'outer', 'vendor'],
    );

    const innerWork = path.join(f.superWork, 'outer/inner');
    fs.writeFileSync(path.join(innerWork, 'inner.txt'), 'inner v2\n', 'utf8');
    await gitSuccess(innerWork, f.env, 'commit', '-am', 'inner v2');

    const outerWork = path.join(f.superWork, 'outer');
    fs.writeFileSync(path.join(outerWork, 'wip-dirty.txt'), 'dirty wip\n', 'utf8');
    await gitSuccess(outerWork, f.env, 'add', 'inner');
    await gitSuccess(outerWork, f.env, 'commit', '-m', 'outer bumps inner');

    const result = await pushPendingSubmodules(f.superWork, {
      mode: 'autoWhenNotConfigured',
      env: f.env,
    });

    assert.equal(hasFailures(result), false);
    assert.equal(result.skippedBecauseConfigured, false);
    assert.deepEqual(result.pushedSubmodules, ['outer/inner', 'outer']);
    assert.deepEqual(result.skippedDetachedSubmodules, ['vendor']);
    assert.equal(
      await gitSuccess(innerWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.innerBare, f.env, 'rev-parse', 'main'),
    );
    assert.equal(
      await gitSuccess(outerWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.outerBare, f.env, 'rev-parse', 'main'),
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('autoWhenNotConfigured skips when push.recurseSubmodules is enabled and explicit push still pushes both', async () => {
  const f = await createNestedFixture();
  try {
    await enableGlobalRecurseSubmodules(f.superWork, f.env);
    assert.equal(await getEffectivePushRecurseSubmodules(f.superWork, f.env), 'on-demand');

    const outerWork = path.join(f.superWork, 'outer');
    fs.writeFileSync(path.join(outerWork, 'outer.txt'), 'outer v2\n', 'utf8');
    await gitSuccess(outerWork, f.env, 'commit', '-am', 'outer v2');

    const autoSkipped = await pushPendingSubmodules(f.superWork, {
      mode: 'autoWhenNotConfigured',
      env: f.env,
    });
    assert.equal(autoSkipped.skippedBecauseConfigured, true);
    assert.deepEqual(autoSkipped.pushedSubmodules, []);

    fs.writeFileSync(path.join(f.superWork, 'README.md'), 'super v2\n', 'utf8');
    await gitSuccess(f.superWork, f.env, 'commit', '-am', 'super v2');

    const explicit = await pushSubmodulesAndRepo(f.superWork, { env: f.env });
    assert.equal(hasFailures(explicit), false);
    assert.deepEqual(explicit.pushedSubmodules, ['outer']);
    assert.equal(
      await gitSuccess(outerWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.outerBare, f.env, 'rev-parse', 'main'),
    );
    assert.equal(
      await gitSuccess(f.superWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.superBare, f.env, 'rev-parse', 'main'),
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('installPrePushHook is idempotent and pushes nested submodules before native git push', async () => {
  const f = await createNestedFixture();
  try {
    const first = await installPrePushHook(f.superWork, f.env);
    assert.equal(first.updated, true);
    const firstContent = fs.readFileSync(first.hookFile, 'utf8');

    const second = await installPrePushHook(f.superWork, f.env);
    assert.equal(second.updated, false);
    assert.equal(fs.readFileSync(second.hookFile, 'utf8'), firstContent);

    const innerWork = path.join(f.superWork, 'outer/inner');
    fs.writeFileSync(path.join(innerWork, 'inner.txt'), 'inner via hook\n', 'utf8');
    await gitSuccess(innerWork, f.env, 'commit', '-am', 'inner via hook');

    const outerWork = path.join(f.superWork, 'outer');
    await gitSuccess(outerWork, f.env, 'add', 'inner');
    await gitSuccess(outerWork, f.env, 'commit', '-m', 'outer via hook');

    fs.writeFileSync(path.join(f.superWork, 'README.md'), 'super via hook\n', 'utf8');
    await gitSuccess(f.superWork, f.env, 'commit', '-am', 'super via hook');

    await gitSuccess(f.superWork, f.env, 'push');

    assert.equal(
      await gitSuccess(innerWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.innerBare, f.env, 'rev-parse', 'main'),
    );
    assert.equal(
      await gitSuccess(outerWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.outerBare, f.env, 'rev-parse', 'main'),
    );
    assert.equal(
      await gitSuccess(f.superWork, f.env, 'rev-parse', 'HEAD'),
      await gitSuccess(f.superBare, f.env, 'rev-parse', 'main'),
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('resolveTargetRepoRoot prefers workspace superproject when file is inside child submodule without .gitmodules', async () => {
  const f = await createNestedFixture();
  try {
    const vendorFile = path.join(f.superWork, 'vendor/vendor.txt');
    const innerFile = path.join(f.superWork, 'outer/inner/inner.txt');
    const outerWithNested = path.join(f.superWork, 'outer/outer.txt');

    assert.equal(
      resolveTargetRepoRoot([vendorFile], [f.superWork]),
      path.resolve(f.superWork),
    );
    assert.equal(
      resolveTargetRepoRoot([innerFile], [f.superWork]),
      path.resolve(f.superWork),
    );
    // outer itself declares .gitmodules (inner), so selecting outer targets outer directly
    assert.equal(
      resolveTargetRepoRoot([outerWithNested], [f.superWork]),
      path.resolve(path.join(f.superWork, 'outer')),
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

async function makeIsolatedGitEnv(root: string): Promise<NodeJS.ProcessEnv> {
  const globalCfg = path.join(root, 'gitconfig-global');
  fs.writeFileSync(globalCfg, '', 'utf8');
  return {
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

async function initPushablePair(
  root: string,
  env: NodeJS.ProcessEnv,
  fileName: string,
): Promise<{ bare: string; work: string }> {
  const bare = path.join(root, 'remote.git');
  fs.mkdirSync(bare, { recursive: true });
  await gitSuccess(bare, env, 'init', '--bare', '-b', 'main');
  const work = path.join(root, 'work');
  await gitSuccess(root, env, 'clone', bare, work);
  await gitSuccess(work, env, 'checkout', '-B', 'main');
  fs.writeFileSync(path.join(work, fileName), 'base\n', 'utf8');
  await gitSuccess(work, env, 'add', fileName);
  await gitSuccess(work, env, 'commit', '-m', 'base commit');
  await gitSuccess(work, env, 'push', '-u', 'origin', 'main');
  return { bare, work };
}

async function pushRemoteChange(
  root: string,
  env: NodeJS.ProcessEnv,
  bare: string,
  fileName: string,
  content: string,
  message: string,
): Promise<void> {
  const other = path.join(root, 'other');
  if (fs.existsSync(other)) {
    fs.rmSync(other, { recursive: true, force: true });
  }
  await gitSuccess(root, env, 'clone', bare, other);
  await gitSuccess(other, env, 'checkout', '-B', 'main');
  fs.writeFileSync(path.join(other, fileName), content, 'utf8');
  await gitSuccess(other, env, 'commit', '-am', message);
  await gitSuccess(other, env, 'push', 'origin', 'main');
}

test('fetchAndIntegrateRemote rebases a clean diverged branch so push succeeds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-integrate-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const { bare, work } = await initPushablePair(root, env, 'note.md');

    // Remote side adds a separate file so the rebase applies cleanly.
    const other = path.join(root, 'other');
    await gitSuccess(root, env, 'clone', bare, other);
    await gitSuccess(other, env, 'checkout', '-B', 'main');
    fs.writeFileSync(path.join(other, 'remote.md'), 'remote side\n', 'utf8');
    await gitSuccess(other, env, 'add', 'remote.md');
    await gitSuccess(other, env, 'commit', '-m', 'remote change');
    await gitSuccess(other, env, 'push', 'origin', 'main');

    fs.writeFileSync(path.join(work, 'note.md'), 'local side\n', 'utf8');
    await gitSuccess(work, env, 'commit', '-am', 'local change');

    const result = await fetchAndIntegrateRemote(work, { env });
    assert.deepEqual(result, { integrated: true, remoteName: 'origin' });

    const log = await gitSuccess(work, env, 'log', '--format=%s');
    assert.deepEqual(log.split('\n'), ['local change', 'remote change', 'base commit']);

    const pushCheck = await runGitWithOptions(work, ['push', '--dry-run'], { timeoutMs: 15_000, env });
    assert.equal(pushCheck.exitCode, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fetchAndIntegrateRemote fetches only the tracked branch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-integrate-scoped-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const { bare, work } = await initPushablePair(root, env, 'note.md');
    // Advance an unrelated remote branch while main stays in sync.
    const other = path.join(root, 'other');
    await gitSuccess(root, env, 'clone', bare, other);
    await gitSuccess(other, env, 'checkout', '-B', 'side');
    fs.writeFileSync(path.join(other, 'side.md'), 'side work\n', 'utf8');
    await gitSuccess(other, env, 'add', 'side.md');
    await gitSuccess(other, env, 'commit', '-m', 'side change');
    await gitSuccess(other, env, 'push', '-u', 'origin', 'side');
    await gitSuccess(work, env, 'fetch', 'origin', 'side');

    const staleSide = await gitSuccess(work, env, 'rev-parse', 'origin/side');
    await gitSuccess(other, env, 'checkout', '-q', 'side');
    fs.writeFileSync(path.join(other, 'side.md'), 'side work v2\n', 'utf8');
    await gitSuccess(other, env, 'commit', '-am', 'side change 2');
    await gitSuccess(other, env, 'push', 'origin', 'side');

    // Main is up to date, so this is a no-op — and it must not refresh the
    // unrelated tracking ref either (scoped fetch, not fetch-all).
    assert.deepEqual(await fetchAndIntegrateRemote(work, { env }), {
      integrated: false,
      remoteName: 'origin',
    });
    assert.equal(await gitSuccess(work, env, 'rev-parse', 'origin/side'), staleSide);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fetchAndIntegrateRemote aborts conflicts cleanly without losing work', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-integrate-conflict-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const { bare, work } = await initPushablePair(root, env, 'note.md');
    await pushRemoteChange(root, env, bare, 'note.md', 'remote version\n', 'remote change');

    fs.writeFileSync(path.join(work, 'note.md'), 'local version\n', 'utf8');
    await gitSuccess(work, env, 'commit', '-am', 'local change');

    await assert.rejects(() => fetchAndIntegrateRemote(work, { env }), /Sync\/Pull/);

    assert.equal(await gitSuccess(work, env, 'log', '--format=%s', '-n', '1'), 'local change');
    assert.equal(fs.readFileSync(path.join(work, 'note.md'), 'utf8'), 'local version\n');
    assert.equal(fs.existsSync(path.join(work, '.git', 'rebase-merge')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fetchAndIntegrateRemote refuses dirty trees instead of rebasing them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-integrate-dirty-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const { bare, work } = await initPushablePair(root, env, 'note.md');
    await pushRemoteChange(root, env, bare, 'note.md', 'remote side\n', 'remote change');

    fs.writeFileSync(path.join(work, 'note.md'), 'uncommitted edit\n', 'utf8');

    await assert.rejects(() => fetchAndIntegrateRemote(work, { env }), /uncommitted/);
    assert.equal(fs.existsSync(path.join(work, '.git', 'rebase-merge')), false);
    assert.equal(fs.readFileSync(path.join(work, 'note.md'), 'utf8'), 'uncommitted edit\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fetchAndIntegrateRemote is a no-op when up to date or remote-less', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-integrate-noop-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const { work } = await initPushablePair(root, env, 'note.md');
    assert.deepEqual(await fetchAndIntegrateRemote(work, { env }), {
      integrated: false,
      remoteName: 'origin',
    });

    const localOnly = path.join(root, 'local-only');
    fs.mkdirSync(localOnly, { recursive: true });
    await gitSuccess(localOnly, env, 'init', '-b', 'main');
    fs.writeFileSync(path.join(localOnly, 'a.md'), 'a\n', 'utf8');
    await gitSuccess(localOnly, env, 'add', 'a.md');
    await gitSuccess(localOnly, env, 'commit', '-m', 'solo');
    const noRemote = await fetchAndIntegrateRemote(localOnly, { env });
    assert.equal(noRemote.integrated, false);
    assert.equal(noRemote.remoteName, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hasTrackedWorkingTreeChanges ignores untracked files and renames cleanly', () => {
  assert.equal(hasTrackedWorkingTreeChanges(''), false);
  assert.equal(hasTrackedWorkingTreeChanges('?? new.md\0'), false);
  assert.equal(hasTrackedWorkingTreeChanges('M  staged.md\0'), true);
  assert.equal(hasTrackedWorkingTreeChanges(' M unstaged.md\0'), true);
  assert.equal(hasTrackedWorkingTreeChanges('R  new.md\0old.md\0'), true);
});

test('recordSubmodulePointers commits moved gitlinks and ignores clean trees', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-record-sub-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const subBare = path.join(root, 'sub.git');
    const superBare = path.join(root, 'super.git');
    await initBareRepo(subBare, env);
    await initBareRepo(superBare, env);
    await seedBareRepo(subBare, path.join(root, 'seed-sub'), 's.md', 's v1\n', env);
    const superWork = path.join(root, 'super-work');
    await gitSuccess(root, env, 'clone', superBare, superWork);
    await gitSuccess(superWork, env, 'checkout', '-B', 'main');
    fs.writeFileSync(path.join(superWork, 'top.md'), 'top\n', 'utf8');
    await gitSuccess(superWork, env, 'add', 'top.md');
    await gitSuccess(superWork, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', subBare, 'sub');
    await gitSuccess(superWork, env, 'commit', '-m', 'add submodule');
    await gitSuccess(superWork, env, 'push', '-u', 'origin', 'main');

    const recordedClean = await recordSubmodulePointers(superWork, { env });
    assert.deepEqual(recordedClean, []);

    const subWork = path.join(superWork, 'sub');
    await gitSuccess(subWork, env, 'checkout', '-B', 'main', '--track', 'origin/main');
    fs.writeFileSync(path.join(subWork, 's.md'), 's v2\n', 'utf8');
    await gitSuccess(subWork, env, 'commit', '-am', 'sub v2');

    const recorded = await recordSubmodulePointers(superWork, { env });
    assert.deepEqual(recorded, ['sub']);
    const lastMsg = await gitSuccess(superWork, env, 'log', '--format=%s', '-n', '1');
    assert.match(lastMsg, /Update submodule\(s\): sub/);
    const statusAfter = await gitSuccess(superWork, env, 'status', '--porcelain=v1', '-z');
    assert.equal(statusAfter, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pushSubmodulesAndRepo integrates diverged super and submodule before pushing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-e2e-diverged-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const subBare = path.join(root, 'sub.git');
    const superBare = path.join(root, 'super.git');
    await initBareRepo(subBare, env);
    await initBareRepo(superBare, env);
    await seedBareRepo(subBare, path.join(root, 'seed-sub'), 's.md', 's one\ns two\ns three\n', env);

    const work = path.join(root, 'work');
    await gitSuccess(root, env, 'clone', superBare, work);
    await gitSuccess(work, env, 'checkout', '-B', 'main');
    fs.writeFileSync(path.join(work, 'top.md'), 'top one\ntop two\ntop three\n', 'utf8');
    await gitSuccess(work, env, 'add', 'top.md');
    await gitSuccess(work, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', subBare, 'sub');
    await gitSuccess(work, env, 'commit', '-m', 'init with submodule');
    await gitSuccess(work, env, 'push', '-u', 'origin', 'main');

    // Remote moves ahead on both levels while the worktree gains local commits.
    const other = path.join(root, 'other');
    await gitSuccess(root, env, 'clone', superBare, other);
    await gitSuccess(other, env, 'checkout', '-B', 'main');
    await gitSuccess(other, env, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
    await gitSuccess(path.join(other, 'sub'), env, 'checkout', '-B', 'main');
    fs.writeFileSync(path.join(other, 'sub', 's.md'), 's REMOTE\ns two\ns three\n', 'utf8');
    await gitSuccess(path.join(other, 'sub'), env, 'commit', '-am', 'remote sub change');
    await gitSuccess(path.join(other, 'sub'), env, 'push', 'origin', 'main');
    fs.writeFileSync(path.join(other, 'top.md'), 'top REMOTE\ntop two\ntop three\n', 'utf8');
    await gitSuccess(other, env, 'commit', '-am', 'remote super change');
    await gitSuccess(other, env, 'push', 'origin', 'main');

    const subWork = path.join(work, 'sub');
    await gitSuccess(subWork, env, 'checkout', '-B', 'main', '--track', 'origin/main');
    fs.writeFileSync(path.join(subWork, 's.md'), 's one\ns two\ns LOCAL\n', 'utf8');
    await gitSuccess(subWork, env, 'commit', '-am', 'local sub change');
    fs.writeFileSync(path.join(work, 'top.md'), 'top one\ntop two\ntop LOCAL\n', 'utf8');
    await gitSuccess(work, env, 'add', 'top.md', 'sub');
    await gitSuccess(work, env, 'commit', '-m', 'local super change');

    const result = await pushSubmodulesAndRepo(work, { env });
    assert.equal(hasFailures(result), false, JSON.stringify(result.failedSubmodules));

    assert.equal(
      await gitSuccess(subWork, env, 'rev-parse', 'HEAD'),
      await gitSuccess(subBare, env, 'rev-parse', 'main'),
    );
    assert.equal(
      await gitSuccess(work, env, 'rev-parse', 'HEAD'),
      await gitSuccess(superBare, env, 'rev-parse', 'main'),
    );
    const log = await gitSuccess(work, env, 'log', '--format=%s');
    assert.match(log, /local super change/);
    assert.match(log, /remote super change/);
    const superGitlink = (await gitSuccess(work, env, 'ls-tree', 'HEAD', '--', 'sub')).split(/\s+/)[2];
    assert.equal(superGitlink, await gitSuccess(subWork, env, 'rev-parse', 'HEAD'));
    assert.equal(
      fs.readFileSync(path.join(work, 'top.md'), 'utf8'),
      'top REMOTE\ntop two\ntop LOCAL\n',
    );
    assert.equal(
      fs.readFileSync(path.join(subWork, 's.md'), 'utf8'),
      's REMOTE\ns two\ns LOCAL\n',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('executePushWithLockRecovery treats already-landed HEAD on cannot-lock-ref as success and retries real races', async () => {
  assert.equal(isRefLockRaceError("error: cannot lock ref 'refs/heads/content': is at abc but expected def"), true);
  assert.equal(isRefLockRaceError('Permission denied (publickey).'), false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-lock-race-'));
  try {
    const env = await makeIsolatedGitEnv(root);
    const { bare, work } = await initPushablePair(root, env, 'note.md');

    // Case 1: another push already landed our exact HEAD, so the remote
    // rejects with `cannot lock ref ... is at <HEAD> but expected <OLD>`.
    const oldHead = await gitSuccess(work, env, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(work, 'note.md'), 'local commit\n', 'utf8');
    await gitSuccess(work, env, 'commit', '-am', 'local commit');
    const localHead = await gitSuccess(work, env, 'rev-parse', 'HEAD');

    const shimDir = path.join(root, 'shim-bin');
    fs.mkdirSync(shimDir, { recursive: true });
    const realGit = '/usr/bin/git';
    const raceFlag = path.join(root, 'race-fired');
    const gitShim = path.join(shimDir, 'git');
    fs.writeFileSync(
      gitShim,
      [
        '#!/usr/bin/env sh',
        `if [ "$3" = "push" ] && [ ! -f "${raceFlag}" ]; then`,
        `  touch "${raceFlag}"`,
        `  "${realGit}" -C "$2" push origin main >/dev/null 2>&1`,
        `  "${realGit}" -C "$2" update-ref refs/remotes/origin/main "${oldHead}"`,
        `  echo "To ${bare}" >&2`,
        `  echo " ! [remote rejected] main -> main (cannot lock ref 'refs/heads/main': is at ${localHead} but expected ${oldHead})" >&2`,
        '  exit 1',
        'fi',
        `exec "${realGit}" "$@"`,
      ].join('\n'),
      'utf8',
    );
    fs.chmodSync(gitShim, 0o755);

    const shimEnv = { ...env, PATH: `${shimDir}:${env.PATH ?? process.env.PATH ?? ''}` };
    const res1 = await executePushWithLockRecovery(work, ['push'], { env: shimEnv });
    assert.equal(res1.exitCode, 0, res1.stderr);
    assert.equal(
      await gitSuccess(work, env, 'rev-parse', 'HEAD'),
      await gitSuccess(bare, env, 'rev-parse', 'main'),
    );
    assert.equal(await gitSuccess(work, env, 'rev-list', '--count', '@{u}..HEAD'), '0');

    // Case 2: a concurrent push moved remote ahead with a different commit
    // during the push window (`cannot lock ref`), so recovery rebases and
    // retries once cleanly.
    const otherHead = await (async () => {
      const other = path.join(root, 'other-race');
      await gitSuccess(root, env, 'clone', bare, other);
      await gitSuccess(other, env, 'checkout', '-B', 'main');
      fs.writeFileSync(path.join(other, 'note.md'), 'remote line\nlocal commit\n', 'utf8');
      await gitSuccess(other, env, 'commit', '-am', 'other commit');
      return gitSuccess(other, env, 'rev-parse', 'HEAD');
    })();
    fs.writeFileSync(path.join(work, 'note.md'), 'local commit\nlocal line 2\n', 'utf8');
    await gitSuccess(work, env, 'commit', '-am', 'local commit 2');
    const localHead2 = await gitSuccess(work, env, 'rev-parse', 'HEAD');

    const raceFlag2 = path.join(root, 'race-fired-2');
    fs.writeFileSync(
      gitShim,
      [
        '#!/usr/bin/env sh',
        `if [ "$3" = "push" ] && [ ! -f "${raceFlag2}" ]; then`,
        `  touch "${raceFlag2}"`,
        `  "${realGit}" -C "${path.join(root, 'other-race')}" push origin main >/dev/null 2>&1`,
        `  echo "To ${bare}" >&2`,
        `  echo " ! [remote rejected] main -> main (cannot lock ref 'refs/heads/main': is at ${otherHead} but expected ${localHead})" >&2`,
        '  exit 1',
        'fi',
        `exec "${realGit}" "$@"`,
      ].join('\n'),
      'utf8',
    );
    fs.chmodSync(gitShim, 0o755);

    const res2 = await executePushWithLockRecovery(work, ['push'], { env: shimEnv });
    assert.equal(res2.exitCode, 0, res2.stderr);
    assert.notEqual(await gitSuccess(work, env, 'rev-parse', 'HEAD'), localHead2);
    assert.equal(
      await gitSuccess(work, env, 'rev-parse', 'HEAD'),
      await gitSuccess(bare, env, 'rev-parse', 'main'),
    );
    const log = await gitSuccess(work, env, 'log', '--format=%s');
    assert.match(log, /local commit 2/);
    assert.match(log, /other commit/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
