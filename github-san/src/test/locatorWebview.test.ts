import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { deriveDirRows, escapeGlobLiteral, locatorViewHtml, shapeLocatorRows } from '../locatorWebview';

test('escapeGlobLiteral neutralizes glob metacharacters', () => {
  assert.equal(escapeGlobLiteral('plain-name.md'), 'plain-name.md');
  assert.equal(escapeGlobLiteral('a*b?c[d]e{f}g!h+i@j(k)l|m'), 'a\\*b\\?c\\[d\\]e\\{f\\}g\\!h\\+i\\@j\\(k\\)l\\|m');
  assert.equal(escapeGlobLiteral('back\\slash'), 'back\\\\slash');
  assert.equal(escapeGlobLiteral('with,comma'), 'with\\,comma');
});

test('shapeLocatorRows prefers the longest workspace root and splits label/detail', () => {
  const rows = shapeLocatorRows(
    ['/ws/AgamaH/content/top.md', '/ws/AgamaH/README.md', '/elsewhere/note.md'],
    ['/ws', '/ws/AgamaH'],
  );
  assert.deepEqual(rows, [
    { fsPath: '/ws/AgamaH/content/top.md', label: 'top.md', detail: 'content', kind: 'file' },
    { fsPath: '/ws/AgamaH/README.md', label: 'README.md', detail: '.', kind: 'file' },
    { fsPath: '/elsewhere/note.md', label: 'note.md', detail: '/elsewhere', kind: 'file' },
  ]);
});

test('deriveDirRows keeps ancestor directories named like the query, shallow-first', () => {
  const rows = deriveDirRows(
    [
      '/ws/AgamaH/content/top.md',
      '/ws/AgamaH/content/sub/deep.md',
      '/ws/AgamaH/content/sub/note.md',
      '/ws/AgamaH/other/content.md',
    ],
    'content',
    ['/ws'],
  );
  assert.deepEqual(rows, [
    { fsPath: '/ws/AgamaH/content', label: 'content/', detail: 'AgamaH', kind: 'dir' },
  ]);
});

test('deriveDirRows includes nested matching directories and ignores file-name-only matches', () => {
  const rows = deriveDirRows(
    ['/ws/a/content/b/content/deep.md', '/ws/a/content/b/plain.md', '/ws/other/readme-content.md'],
    'CONTENT',
    ['/ws'],
  );
  assert.deepEqual(rows, [
    { fsPath: '/ws/a/content', label: 'content/', detail: 'a', kind: 'dir' },
    { fsPath: '/ws/a/content/b/content', label: 'content/', detail: 'a/content/b', kind: 'dir' },
  ]);
});

test('deriveDirRows deduplicates and falls back outside workspace roots', () => {
  const rows = deriveDirRows(['/elsewhere/docs/x.md', '/elsewhere/docs/y.md'], 'docs', []);
  assert.deepEqual(rows, [{ fsPath: '/elsewhere/docs', label: 'docs/', detail: '/elsewhere', kind: 'dir' }]);
});
test('locatorViewHtml renders an inline filter box for files and folders', () => {
  const html = locatorViewHtml('nonce123', 'csp-src');
  assert.match(html, /<input id="q"/);
  assert.match(html, /file or folder/);
  assert.match(html, /data-kind/);
});

function loadPackageJson(): any {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

test('locator view is a webview in the explorer container with a view activation event', () => {
  const pkg = loadPackageJson();
  const explorerViews: Array<{ id?: string; type?: string }> = pkg.contributes?.views?.explorer ?? [];
  const view = explorerViews.find((v) => v.id === 'githubSan.locatorView');
  assert.ok(view, 'expected a githubSan.locatorView view in the explorer container');
  assert.equal(view?.type, 'webview', 'expected the locator view to be a webview');
  const activationEvents: string[] = pkg.activationEvents ?? [];
  assert.ok(
    activationEvents.includes('onView:githubSan.locatorView'),
    'expected an onView activation event for the locator view',
  );
});
