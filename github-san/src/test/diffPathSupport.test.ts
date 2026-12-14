import assert from 'node:assert/strict';
import * as path from 'node:path';
import test from 'node:test';
import {
  buildGitRevUriParts,
  GIT_REV_SCHEME,
  parseGitRevQuery,
  resolveDiffSourcePath,
} from '../diffPathSupport';

test('buildGitRevUriParts preserves the real source path and round-trips query params', () => {
  const parts = buildGitRevUriParts('/ws/repo', 'content/a/b.md', 'HEAD');
  assert.equal(parts.scheme, GIT_REV_SCHEME);
  assert.equal(parts.path, path.join('/ws/repo', 'content', 'a', 'b.md'));
  assert.deepEqual(parseGitRevQuery(parts.query), {
    repoRoot: '/ws/repo',
    relPath: 'content/a/b.md',
    rev: 'HEAD',
  });
  assert.equal(parseGitRevQuery(''), null);
  assert.equal(parseGitRevQuery('not-json'), null);
});

test('resolveDiffSourcePath maps registered temp diff paths back to the real file path', () => {
  const tmpLeft = path.resolve('/tmp/github-san-history-abc/1234_b.md');
  const realFile = path.join('/ws/repo', 'content', 'a', 'b.md');
  const map = new Map<string, string>([[tmpLeft, realFile]]);

  assert.equal(resolveDiffSourcePath(tmpLeft, map), realFile);
  assert.equal(resolveDiffSourcePath('/ws/repo/other.md', map), '/ws/repo/other.md');
});
