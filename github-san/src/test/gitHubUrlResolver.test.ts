import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  encodePathSegments,
  findGitLocation,
  parseGithubBaseUrl,
  readRemoteUrlsFromConfig,
  resolveGithubUrl,
  toHugoIncludePath,
  toHugoLiveUrl,
} from '../gitHubUrlResolver';

test('parseGithubBaseUrl handles standard and SCP remotes', () => {
  assert.equal(
    parseGithubBaseUrl('https://github.com/vishvAsa/vedAH_yajuH.git'),
    'https://github.com/vishvAsa/vedAH_yajuH',
  );
  assert.equal(
    parseGithubBaseUrl('git@github.com:vishvAsa/vedAH_yajuH.git'),
    'https://github.com/vishvAsa/vedAH_yajuH',
  );
  assert.equal(
    parseGithubBaseUrl('ssh://git@github.com/sanskrit-coders/vscode_san.git'),
    'https://github.com/sanskrit-coders/vscode_san',
  );
  assert.equal(
    parseGithubBaseUrl('git://github.com/vishvAsa/sanskrit/'),
    'https://github.com/vishvAsa/sanskrit',
  );
  assert.equal(parseGithubBaseUrl('https://gitlab.com/org/repo.git'), null);
  assert.equal(parseGithubBaseUrl('https://github.com/onlyowner'), null);
  assert.equal(parseGithubBaseUrl(''), null);
});

test('encodePathSegments encodes Devanagari and spaces while keeping slashes', () => {
  assert.equal(
    encodePathSegments('content/वैखानसः/my file.md'),
    'content/%E0%A4%B5%E0%A5%88%E0%A4%96%E0%A4%BE%E0%A4%A8%E0%A4%B8%E0%A4%83/my%20file.md',
  );
});

test('resolveGithubUrl resolves files, directories, and line anchors inside repo and submodule', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-ghsan-repo-'));
  try {
    const superDir = path.join(tempRoot, 'super');
    fs.mkdirSync(superDir);
    initCommitRepo(superDir, 'master', 'git@github.com:vishvAsa/super_repo.git', {
      'README.md': 'root\n',
    });

    // Separate repo inside superDir acting like an embedded submodule checkout via .git pointer file.
    const bareSubGit = path.join(superDir, '.git', 'modules', 'content');
    fs.mkdirSync(path.dirname(bareSubGit), { recursive: true });
    const subCheckout = path.join(tempRoot, 'sub_src');
    fs.mkdirSync(subCheckout);
    initCommitRepo(subCheckout, 'content', 'https://github.com/vishvAsa/vedAH_yajuH.git', {
      'taittirIyam/आह्निकम्.md': 'line1\nline2\n',
    });

    // Wire superDir/content/.git -> ../.git/modules/content by moving .git directory.
    const subTargetDir = path.join(superDir, 'content');
    fs.mkdirSync(subTargetDir);
    fs.cpSync(path.join(subCheckout, 'taittirIyam'), path.join(subTargetDir, 'taittirIyam'), {
      recursive: true,
    });
    fs.renameSync(path.join(subCheckout, '.git'), bareSubGit);
    fs.writeFileSync(path.join(subTargetDir, '.git'), 'gitdir: ../.git/modules/content\n', 'utf8');

    const loc = findGitLocation(path.join(subTargetDir, 'taittirIyam', 'आह्निकम्.md'));
    assert.ok(loc);
    assert.equal(loc.repoRoot, subTargetDir);
    assert.equal(loc.gitDir, bareSubGit);

    // Submodule file defaults to HEAD SHA when no remote tracking ref exists locally.
    const sha = runGitSync(subTargetDir, 'rev-parse', 'HEAD');
    const singleLineUrl = await resolveGithubUrl(
      path.join(subTargetDir, 'taittirIyam', 'आह्निकम्.md'),
      { oneBasedStart: 2, oneBasedEnd: 2 },
    );
    assert.equal(
      singleLineUrl,
      `https://github.com/vishvAsa/vedAH_yajuH/blob/${sha}/taittirIyam/${encodeURIComponent('आह्निकम्.md')}#L2`,
    );

    const rangeUrl = await resolveGithubUrl(
      path.join(subTargetDir, 'taittirIyam', 'आह्निकम्.md'),
      { oneBasedStart: 1, oneBasedEnd: 2 },
    );
    assert.equal(
      rangeUrl,
      `https://github.com/vishvAsa/vedAH_yajuH/blob/${sha}/taittirIyam/${encodeURIComponent('आह्निकम्.md')}#L1-L2`,
    );

    // Simulated remote tracking ref resolves clean branch name.
    runGitSync(subTargetDir, 'update-ref', 'refs/remotes/origin/content', sha);
    runGitSync(subTargetDir, 'config', 'branch.content.remote', 'origin');
    runGitSync(subTargetDir, 'config', 'branch.content.merge', 'refs/heads/content');

    const branchFileUrl = await resolveGithubUrl(
      path.join(subTargetDir, 'taittirIyam', 'आह्निकम्.md'),
      null,
    );
    assert.equal(
      branchFileUrl,
      `https://github.com/vishvAsa/vedAH_yajuH/blob/content/taittirIyam/${encodeURIComponent('आह्निकम्.md')}`,
    );

    const rootDirUrl = await resolveGithubUrl(subTargetDir, null);
    assert.equal(rootDirUrl, 'https://github.com/vishvAsa/vedAH_yajuH/tree/content');

    const nestedDirUrl = await resolveGithubUrl(path.join(subTargetDir, 'taittirIyam'), null);
    assert.equal(nestedDirUrl, 'https://github.com/vishvAsa/vedAH_yajuH/tree/content/taittirIyam');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('toHugoIncludePath renders Hugo urls without content/static prefixes or root org-site repo prefix', () => {
  const base = '/virtual/vishvAsa/rAmAnujIyam';
  assert.equal(
    toHugoIncludePath(`${base}/content/tattvam/venkaTa-nAtha-shAkhA/vishvAsaH/prameyAH/jIvAnAM_sheShatvam.md`),
    '/rAmAnujIyam/tattvam/venkaTa-nAtha-shAkhA/vishvAsaH/prameyAH/jIvAnAM_sheShatvam',
  );
  assert.equal(
    toHugoIncludePath(`${base}/static/tattvam/venkaTa-nAtha-shAkhA/vishvAsaH/prameyAH/jIvAnAM_sheShatvam.md`),
    '/rAmAnujIyam/tattvam/venkaTa-nAtha-shAkhA/vishvAsaH/prameyAH/jIvAnAM_sheShatvam.md',
  );
  assert.equal(toHugoIncludePath(`${base}/content/tattvam/_index.md`), '/rAmAnujIyam/tattvam');
  assert.equal(toHugoIncludePath(`${base}/content/tattvam`), '/rAmAnujIyam/tattvam');
  assert.equal(toHugoIncludePath(`${base}/content/img/logo.png`), '/rAmAnujIyam/img/logo.png');
  assert.equal(toHugoIncludePath(`${base}/config.toml`), '/rAmAnujIyam/config.toml');
  assert.equal(
    toHugoIncludePath('/somewhere/myrepo/content/a/b.md', { repoRoot: '/somewhere/myrepo' }),
    '/myrepo/a/b',
  );
  // Root org-site repos (e.g. vishvAsa.github.io, rahaShTippanyaH) omit both repo and content/static prefixes.
  assert.equal(
    toHugoIncludePath('/virtual/vishvAsa/vishvAsa.github.io/content/conversations/YT/ten-vaDa-kalais/2026-05-26_ahobila-AchAryas-tenkalai-lies.md'),
    '/conversations/YT/ten-vaDa-kalais/2026-05-26_ahobila-AchAryas-tenkalai-lies',
  );
  assert.equal(
    toHugoIncludePath('/virtual/vishvAsa/vishvAsa.github.io/static/images/logo.png'),
    '/images/logo.png',
  );
  assert.equal(
    toHugoIncludePath('/virtual/vishvAsa/vishvAsa.github.io/content/_index.md'),
    '/',
  );
  assert.equal(
    toHugoIncludePath('/virtual/vishvAsa/rahaShTippanyaH/content/vyApAraH/meSha/index.md'),
    '/vyApAraH/meSha',
  );
});

test('toHugoLiveUrl resolves live site URLs from config.toml baseURL and fallback rules', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-ghsan-livehugo-'));
  try {
    const siteRoot = path.join(tempRoot, 'rAmAnujIyam');
    const contentPage = path.join(siteRoot, 'content', 'tattvam', 'venkaTa-nAtha-shAkhA', 'vishvAsaH', 'prameyAH', 'jIvAnAM_sheShatvam.md');
    const sectionIndex = path.join(siteRoot, 'content', 'tattvam', '_index.md');
    const staticMd = path.join(siteRoot, 'static', 'tattvam', 'raw.md');
    const contentImg = path.join(siteRoot, 'content', 'img', 'logo.png');
    fs.mkdirSync(path.dirname(contentPage), { recursive: true });
    fs.mkdirSync(path.dirname(staticMd), { recursive: true });
    fs.mkdirSync(path.dirname(contentImg), { recursive: true });
    fs.writeFileSync(path.join(siteRoot, 'config.toml'), 'baseURL = "https://vishvAsa.github.io/rAmAnujIyam/"\ndisablePathToLower = true\n', 'utf8');
    fs.writeFileSync(contentPage, '', 'utf8');
    fs.writeFileSync(sectionIndex, '', 'utf8');
    fs.writeFileSync(staticMd, '', 'utf8');
    fs.writeFileSync(contentImg, '', 'utf8');

    assert.equal(
      toHugoLiveUrl(contentPage),
      'https://vishvAsa.github.io/rAmAnujIyam/tattvam/venkaTa-nAtha-shAkhA/vishvAsaH/prameyAH/jIvAnAM_sheShatvam/',
    );
    assert.equal(toHugoLiveUrl(sectionIndex), 'https://vishvAsa.github.io/rAmAnujIyam/tattvam/');
    assert.equal(toHugoLiveUrl(path.join(siteRoot, 'content', 'tattvam')), 'https://vishvAsa.github.io/rAmAnujIyam/tattvam/');
    assert.equal(toHugoLiveUrl(path.join(siteRoot, 'content')), 'https://vishvAsa.github.io/rAmAnujIyam/');
    assert.equal(toHugoLiveUrl(staticMd), 'https://vishvAsa.github.io/rAmAnujIyam/tattvam/raw.md');
    assert.equal(toHugoLiveUrl(contentImg), 'https://vishvAsa.github.io/rAmAnujIyam/img/logo.png');

    // Non-GitHub baseURL (e.g. rahaShTippanyaH on Bitbucket) and nested hugo-source dir (jyotishar).
    const jyotishRoot = path.join(tempRoot, 'jyotishar', 'hugo-source');
    const jyotishPage = path.join(jyotishRoot, 'content', 'lookup.md');
    fs.mkdirSync(path.dirname(jyotishPage), { recursive: true });
    fs.writeFileSync(path.join(jyotishRoot, 'config.toml'), 'baseURL = "https://jyotisham.github.io/jyotishar/"\n', 'utf8');
    fs.writeFileSync(jyotishPage, '', 'utf8');
    assert.equal(toHugoLiveUrl(jyotishPage), 'https://jyotisham.github.io/jyotishar/lookup/');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  // Fallback without config.toml on disk.
  assert.equal(
    toHugoLiveUrl('/virtual/vishvAsa/rahaShTippanyaH/content/vyApAraH/meSha/index.md'),
    'https://agnirahas.bitbucket.io/vyApAraH/meSha/',
  );
  assert.equal(
    toHugoLiveUrl('/virtual/vishvAsa/vishvAsa.github.io/content/conversations/YT/ten-vaDa-kalais/2026-05-26_ahobila-AchAryas-tenkalai-lies.md'),
    'https://vishvAsa.github.io/conversations/YT/ten-vaDa-kalais/2026-05-26_ahobila-AchAryas-tenkalai-lies/',
  );
  assert.equal(
    toHugoLiveUrl('/virtual/vishvAsa/vishvAsa.github.io/content/about.md'),
    'https://vishvAsa.github.io/about/',
  );
  assert.equal(
    toHugoLiveUrl('/virtual/vishvAsa/vedAH_yajuH/static/taittirIyam/01.md'),
    'https://vishvAsa.github.io/vedAH_yajuH/taittirIyam/01.md',
  );
  assert.equal(
    toHugoLiveUrl('/tmp/standalone/rAmAnujIyam/tattvam/foo.md', { repoRoot: '/tmp/standalone/rAmAnujIyam' }),
    'https://vishvAsa.github.io/rAmAnujIyam/tattvam/foo/',
  );
});

test('readRemoteUrlsFromConfig resolves worktree commondir configs', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-ghsan-wt-'));
  try {
    const commonDir = path.join(tempRoot, 'main.git');
    const wtGitDir = path.join(commonDir, 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(
      path.join(commonDir, 'config'),
      '[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@github.com:sanskrit-coders/vscode_san.git\n',
      'utf8',
    );

    const remotes = readRemoteUrlsFromConfig(wtGitDir);
    assert.equal(remotes.get('upstream'), 'git@github.com:sanskrit-coders/vscode_san.git');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('findGitLocation skips stale gitdir pointers whose worktree lies elsewhere', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-ghsan-stray-'));
  try {
    // Genuine superproject root with a real .git directory.
    const superDir = path.join(tempRoot, 'super');
    fs.mkdirSync(path.join(superDir, '.git'), { recursive: true });
    // Genuine nested repo whose gitdir claims it as worktree (submodule-style).
    const realDir = path.join(superDir, 'real');
    const realGitDir = path.join(superDir, '.git', 'modules', 'real');
    fs.mkdirSync(realGitDir, { recursive: true });
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, '.git'), 'gitdir: ../.git/modules/real\n', 'utf8');
    fs.writeFileSync(
      path.join(realGitDir, 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tworktree = ${realDir}\n`,
      'utf8',
    );
    // Stale pointer (build-output style): points at real's gitdir, which does
    // not claim it as worktree.
    const strayDir = path.join(superDir, 'build_github');
    fs.mkdirSync(strayDir, { recursive: true });
    fs.writeFileSync(path.join(strayDir, '.git'), 'gitdir: ../.git/modules/real\n', 'utf8');
    fs.writeFileSync(path.join(strayDir, 'index.html'), '<html></html>', 'utf8');

    const genuine = findGitLocation(path.join(realDir, 'a.md'));
    assert.ok(genuine);
    assert.equal(genuine.repoRoot, realDir);

    const stray = findGitLocation(path.join(strayDir, 'index.html'));
    assert.ok(stray);
    assert.notEqual(stray.repoRoot, strayDir);
    assert.equal(stray.repoRoot, superDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('findGitLocation keeps dirs whose gitdir carries no worktree claim', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-ghsan-wtclaim-'));
  try {
    // Linked-worktree style: gitdir with commondir but no core.worktree.
    const mainGitDir = path.join(tempRoot, 'main.git');
    const wtGitDir = path.join(mainGitDir, 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(wtGitDir, 'config'), '[core]\n\tbare = false\n', 'utf8');
    const wtDir = path.join(tempRoot, 'wt1');
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    const loc = findGitLocation(path.join(wtDir, 'a.md'));
    assert.ok(loc);
    assert.equal(loc.repoRoot, wtDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('resolveGithubUrl rejects non-git directories cleanly', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-ghsan-nongit-'));
  try {
    const file = path.join(tempRoot, 'note.md');
    fs.writeFileSync(file, 'om', 'utf8');
    assert.equal(findGitLocation(file), null);
    await assert.rejects(() => resolveGithubUrl(file), /Not inside a Git repository/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function initCommitRepo(
  dir: string,
  branch: string,
  remoteUrl: string,
  files: Record<string, string>,
): void {
  runGitSync(dir, 'init', '-b', branch);
  runGitSync(dir, 'config', 'user.email', 'test@example.com');
  runGitSync(dir, 'config', 'user.name', 'Test User');
  runGitSync(dir, 'remote', 'add', 'origin', remoteUrl);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  runGitSync(dir, 'add', '.');
  runGitSync(dir, 'commit', '-m', 'init');
}

function runGitSync(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}
