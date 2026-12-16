import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import {
  didCursorWrapOrStay,
  findAdjacentItem,
  firstDifferingLine,
  isFirstLineChanged,
  orderRepoFilesLikeTree,
} from '../diffNavSupport';

test('orderRepoFilesLikeTree matches Changes webview depth-first sorted order across repos', () => {
  const ordered = orderRepoFilesLikeTree([
    {
      repoRoot: '/ws/r1',
      files: [
        { path: 'z.md' },
        { path: 'b/two.md' },
        { path: 'b/one.md' },
        { path: 'a.md' },
      ],
    },
    {
      repoRoot: '/ws/r2',
      files: [{ path: 'README.md' }],
    },
  ]);
  assert.deepEqual(ordered, [
    { repoRoot: '/ws/r1', relPath: 'a.md' },
    { repoRoot: '/ws/r1', relPath: 'b/one.md' },
    { repoRoot: '/ws/r1', relPath: 'b/two.md' },
    { repoRoot: '/ws/r1', relPath: 'z.md' },
    { repoRoot: '/ws/r2', relPath: 'README.md' },
  ]);
});

test('findAdjacentItem returns next/prev item and null at boundaries', () => {
  const items = ['a', 'b', 'c'];
  assert.equal(findAdjacentItem(items, 0, 1), 'b');
  assert.equal(findAdjacentItem(items, 1, 1), 'c');
  assert.equal(findAdjacentItem(items, 2, 1), null);
  assert.equal(findAdjacentItem(items, 2, -1), 'b');
  assert.equal(findAdjacentItem(items, 0, -1), null);
  assert.equal(findAdjacentItem(items, -1, 1), null);
});

test('isFirstLineChanged detects line-0 changes and added/deleted files', () => {
  assert.equal(isFirstLineChanged('', ''), false);
  assert.equal(isFirstLineChanged('', 'new\n'), true);
  assert.equal(isFirstLineChanged('old\n', ''), true);
  assert.equal(isFirstLineChanged('a\nb\n', 'x\nb\n'), true);
  assert.equal(isFirstLineChanged('a\r\nb\r\n', 'a\nb\n'), false);
  assert.equal(isFirstLineChanged('same\nold', 'same\nnew'), false);
});

test('firstDifferingLine finds the 0-based index of the first difference', () => {
  assert.equal(firstDifferingLine('a\nb\nc', 'a\nb\nc'), null);
  assert.equal(firstDifferingLine('a\nb\nc', 'a\nx\nc'), 1);
  assert.equal(firstDifferingLine('a\nb', 'a\nb\nc'), 2);
  assert.equal(firstDifferingLine('x\nb', 'y\nb'), 0);
});

test('didCursorWrapOrStay detects wrapping and same-line single-hunk boundaries', () => {
  const uri = 'file:///ws/a.md';
  assert.equal(didCursorWrapOrStay(uri, 10, uri, 40, 1), false);
  assert.equal(didCursorWrapOrStay(uri, 40, uri, 10, 1), true);
  assert.equal(didCursorWrapOrStay(uri, 10, uri, 10, 1), true);
  assert.equal(didCursorWrapOrStay(uri, 40, uri, 10, -1), false);
  assert.equal(didCursorWrapOrStay(uri, 10, uri, 40, -1), true);
  assert.equal(didCursorWrapOrStay(uri, 10, uri, 10, -1), true);
  assert.equal(didCursorWrapOrStay(uri, 40, 'file:///ws/b.md', 5, 1), false);
  assert.equal(didCursorWrapOrStay(undefined, undefined, uri, 5, 1), false);
});

test('alt+d is bound to githubSan.nextChange inside diff editors', () => {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    contributes?: { keybindings?: Array<{ command?: string; key?: string; when?: string }> };
  };
  const binding = (pkg.contributes?.keybindings ?? []).find(
    (b) => b.key?.toLowerCase() === 'alt+d',
  );
  assert.ok(binding, 'expected an alt+d keybinding');
  assert.equal(binding?.command, 'githubSan.nextChange');
  assert.match(binding?.when ?? '', /isInDiffEditor/);
});
