import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import {
  combineExcludePatterns,
  deriveDirRows,
  deriveDirRowsForRegex,
  escapeGlobInsensitiveLiteral,
  escapeGlobLiteral,
  escapeRegexLiteral,
  literalChunks,
  locatorViewHtml,
  matchesLiteralQuery,
  parseRegexQuery,
  parseSequenceRegexQuery,
  regexProbePatterns,
  relativeToRoots,
  sequenceProbePatterns,
  shapeLocatorRows,
} from '../locatorWebview';

test('escapeGlobLiteral neutralizes glob metacharacters', () => {
  assert.equal(escapeGlobLiteral('plain-name.md'), 'plain-name.md');
  assert.equal(escapeGlobLiteral('a*b?c[d]e{f}g!h+i@j(k)l|m'), 'a\\*b\\?c\\[d\\]e\\{f\\}g\\!h\\+i\\@j\\(k\\)l\\|m');
  assert.equal(escapeGlobLiteral('back\\slash'), 'back\\\\slash');
  assert.equal(escapeGlobLiteral('with,comma'), 'with\\,comma');
});

test('escapeGlobInsensitiveLiteral expands ASCII letters to case classes', () => {
  assert.equal(escapeGlobInsensitiveLiteral('ahindra'), '[aA][hH][iI][nN][dD][rR][aA]');
  assert.equal(escapeGlobInsensitiveLiteral('AhIndra'), '[aA][hH][iI][nN][dD][rR][aA]');
  assert.equal(escapeGlobInsensitiveLiteral('aB*.md'), '[aA][bB]\\*.[mM][dD]');
  assert.equal(escapeGlobInsensitiveLiteral('plain'), '[pP][lL][aA][iI][nN]');
});

test('insensitive probes use character classes so case-sensitive globs recall any casing', () => {
  assert.deepEqual(regexProbePatterns('ahindra', true), [
    '**/*[aA][hH][iI][nN][dD][rR][aA]*',
    '**/[aA][hH][iI][nN][dD][rR][aA]*/**',
  ]);
  assert.deepEqual(sequenceProbePatterns('notes Atreya', true), [
    '**/*[nN][oO][tT][eE][sS]*[aA][tT][rR][eE][yY][aA]*',
    '**/*[nN][oO][tT][eE][sS]*/**/*[aA][tT][rR][eE][yY][aA]*',
    '**/*[nN][oO][tT][eE][sS]*/**/*[aA][tT][rR][eE][yY][aA]*/**',
    '**/*[nN][oO][tT][eE][sS]*',
    '**/*[nN][oO][tT][eE][sS]*/**',
    '**/*[aA][tT][rR][eE][yY][aA]*',
    '**/*[aA][tT][rR][eE][yY][aA]*/**',
  ]);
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

test('deriveDirRows honors the caseSensitive option (insensitive by default)', () => {
  const probed = ['/ws/a/Content/b/deep.md', '/ws/a/content/b/deep.md'];
  assert.deepEqual(
    deriveDirRows(probed, 'Content', ['/ws']).map((r) => r.fsPath),
    ['/ws/a/Content', '/ws/a/content'],
  );
  assert.deepEqual(deriveDirRows(probed, 'Content', ['/ws'], { caseSensitive: true }), [
    { fsPath: '/ws/a/Content', label: 'Content/', detail: 'a', kind: 'dir' },
  ]);
  assert.deepEqual(deriveDirRows(probed, 'content', ['/ws'], { caseSensitive: true }), [
    { fsPath: '/ws/a/content', label: 'content/', detail: 'a', kind: 'dir' },
  ]);
});

test('matchesLiteralQuery enforces case only when requested', () => {
  assert.equal(matchesLiteralQuery('/ws/a/Content/top.md', ['/ws'], 'Content', true), true);
  assert.equal(matchesLiteralQuery('/ws/a/content/top.md', ['/ws'], 'Content', true), false);
  assert.equal(matchesLiteralQuery('/ws/a/content/top.md', ['/ws'], 'Content', false), true);
  assert.equal(matchesLiteralQuery('/ws/a/content/top.md', ['/ws'], 'content/top', true), true);
  assert.equal(matchesLiteralQuery('/ws/a/content/top.md', ['/ws'], 'Content/top', true), false);
  assert.equal(matchesLiteralQuery('/elsewhere/Content/x.md', [], 'Content', true), true);
});

test('deriveDirRows deduplicates and falls back outside workspace roots', () => {
  const rows = deriveDirRows(['/elsewhere/docs/x.md', '/elsewhere/docs/y.md'], 'docs', []);
  assert.deepEqual(rows, [{ fsPath: '/elsewhere/docs', label: 'docs/', detail: '/elsewhere', kind: 'dir' }]);
});
test('parseRegexQuery only accepts slash-delimited patterns with valid flags', () => {
  assert.deepEqual(parseRegexQuery('/foo/'), { source: 'foo', flags: '' });
  assert.deepEqual(parseRegexQuery('/foo/i'), { source: 'foo', flags: 'i' });
  assert.deepEqual(parseRegexQuery('/a/b/c'), null);
  assert.deepEqual(parseRegexQuery('/tmp/x'), null);
  assert.deepEqual(parseRegexQuery('plain'), null);
  assert.deepEqual(parseRegexQuery('/unclosed'), null);
  assert.deepEqual(parseRegexQuery('//'), null);
  assert.deepEqual(parseRegexQuery('/a\\/b/'), { source: 'a\\/b', flags: '' });
});

test('literalChunks splits a regex source into indexable runs', () => {
  assert.deepEqual(literalChunks('.*vAtsya-varadaH'), ['vAtsya-varadaH']);
  assert.deepEqual(literalChunks('top\\.md'), ['top.md']);
  assert.deepEqual(literalChunks('a?b'), ['a', 'b']);
  assert.deepEqual(literalChunks('(a|bb)'), ['a', 'bb']);
  assert.deepEqual(literalChunks('content/top'), ['content/top']);
  assert.deepEqual(literalChunks('[^/]*'), ['/']);
  assert.deepEqual(literalChunks('.*'), []);
});

test('regexProbePatterns probes every usable chunk, falling back to a full listing', () => {
  assert.deepEqual(regexProbePatterns('.*kalpAntaram/.*dharmaH'), [
    '**/*kalpAntaram/*',
    '**/kalpAntaram/*/**',
    '**/*dharmaH*',
    '**/dharmaH*/**',
  ]);
  assert.deepEqual(regexProbePatterns('vAtsya'), ['**/*vAtsya*', '**/vAtsya*/**']);
  assert.deepEqual(regexProbePatterns('.*'), ['**/*']);
  assert.deepEqual(regexProbePatterns('(a|bb)'), ['**/*bb*', '**/bb*/**']);
});

test('relativeToRoots resolves the longest workspace root', () => {
  assert.equal(relativeToRoots('/ws/AgamaH/content/top.md', ['/ws', '/ws/AgamaH']), 'content/top.md');
  assert.equal(relativeToRoots('/elsewhere/note.md', ['/ws']), null);
});

test('deriveDirRowsForRegex matches directory relative paths, shallow-first', () => {
  const re = new RegExp('AgamaH/content');
  const rows = deriveDirRowsForRegex(
    ['/ws/AgamaH/content/top.md', '/ws/AgamaH/content/sub/deep.md', '/ws/other/readme.md'],
    re,
    ['/ws'],
  );
  assert.deepEqual(rows, [
    { fsPath: '/ws/AgamaH/content', label: 'content/', detail: 'AgamaH', kind: 'dir' },
    { fsPath: '/ws/AgamaH/content/sub', label: 'sub/', detail: 'AgamaH/content', kind: 'dir' },
  ]);
});

test('combineExcludePatterns merges enabled entries and yields to core defaults when empty', () => {
  assert.equal(
    combineExcludePatterns([{ '**/.git': true, '**/node_modules': false, '**/dist': 0 }, { '**/build': true }]),
    '{**/.git,**/build}',
  );
  assert.equal(combineExcludePatterns([{ '**/node_modules': true }]), '**/node_modules');
  assert.equal(combineExcludePatterns([]), undefined);
  assert.equal(combineExcludePatterns([{}, { '**/a': false }]), undefined);
  assert.equal(
    combineExcludePatterns([{ '**/x': true }, undefined, null, { '**/x': true, '**/y': true }]),
    '{**/x,**/y}',
  );
});
test('deriveDirRows matches multi-segment queries against relative dir paths', () => {
  const probed = [
    '/ws/vishvAsa/mAdhvam/content/_index.md',
    '/ws/vishvAsa/mAdhvam/content/nibandhaH/x.md',
    '/ws/vishvAsa/mAdhvam/other/y.md',
    '/ws/vishvAsa/unrelated/content/z.md',
  ];
  const rows = deriveDirRows(probed, 'mAdhvam/content/', ['/ws']);
  assert.deepEqual(rows, [
    { fsPath: '/ws/vishvAsa/mAdhvam/content', label: 'content/', detail: 'vishvAsa/mAdhvam', kind: 'dir' },
    {
      fsPath: '/ws/vishvAsa/mAdhvam/content/nibandhaH',
      label: 'nibandhaH/',
      detail: 'vishvAsa/mAdhvam/content',
      kind: 'dir',
    },
  ]);
});

test('deriveDirRows keeps single-word queries on precise basename matching', () => {
  const rows = deriveDirRows(['/ws/a/content/b/deep.md'], 'content', ['/ws']);
  assert.deepEqual(rows, [{ fsPath: '/ws/a/content', label: 'content/', detail: 'a', kind: 'dir' }]);
});
test('deriveDirRowsForRegex ignores the global flag across repeated tests', () => {
  const re = new RegExp('content', 'g');
  const rows = deriveDirRowsForRegex(['/ws/a/content/x.md', '/ws/b/content/y.md'], re, ['/ws']);
  assert.deepEqual(
    rows.map((r) => r.fsPath),
    ['/ws/a/content', '/ws/b/content'],
  );
});

test('locatorViewHtml renders an inline filter box with regex and match-case toggles', () => {
  const html = locatorViewHtml('nonce123', 'csp-src');
  assert.match(html, /<input id="q"/);
  assert.match(html, /file or folder/);
  assert.match(html, /data-kind/);
  assert.match(html, /id="rx"/);
  assert.match(html, /id="cs"[^>]*>Aa<\/button>/);
  assert.match(html, /Match case \(Alt\+C\)/);
  assert.match(html, /caseSensitive:CS/);
});

test('locatorViewHtml pins the locate bar while scrolling matches and resets scroll on new results', () => {
  const html = locatorViewHtml('nonce123', 'csp-src');
  assert.match(html, /html, body \{ height: 100% !important; max-height: 100% !important; margin: 0; padding: 0; overflow: hidden !important; \}/);
  assert.match(html, /body \{ display: flex; flex-direction: column;/);
  assert.match(html, /#bar \{ flex: 0 0 auto;/);
  assert.match(html, /#rows \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/);

  const start = html.indexOf('<script nonce="nonce123">') + '<script nonce="nonce123">'.length;
  const end = html.lastIndexOf('</script>');
  const script = html.slice(start, end);
  const els: Record<string, any> = {};
  const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const makeEl = (): any => ({
    innerHTML: '',
    value: '',
    scrollTop: 0,
    listeners: {} as Record<string, Array<(ev?: unknown) => void>>,
    classList: { toggle: () => undefined },
    addEventListener(event: string, fn: (ev?: unknown) => void) {
      (this.listeners[event] = this.listeners[event] || []).push(fn);
    },
    focus: () => undefined,
    select: () => undefined,
  });
  const runner = new Function(
    'document',
    'window',
    'acquireVsCodeApi',
    script,
  );
  runner(
    { getElementById: (id: string) => (els[id] = els[id] || makeEl()) },
    { addEventListener: (event: string, fn: (ev?: unknown) => void) => (winListeners[event] = winListeners[event] || []).push(fn) },
    () => ({ postMessage: () => undefined }),
  );
  els.rows.scrollTop = 240;
  for (const fn of winListeners.message ?? []) {
    fn({ data: { cmd: 'data', rows: [{ fsPath: '/ws/a.md', label: 'a.md', detail: '.', kind: 'file' }] } });
  }
  assert.equal(els.rows.scrollTop, 0);
  assert.match(els.rows.innerHTML, /a\.md/);
});

test('locatorViewHtml sticky bar and arrow-key navigation with non-overlapping full-path footer', () => {
  const html = locatorViewHtml('nonce123', 'csp-src');
  assert.match(html, /#bar \{ flex: 0 0 auto; position: sticky; top: 0;/);
  assert.match(html, /overflow: hidden !important;/);
  assert.match(html, /#tip \{ display: none; flex: 0 0 auto;/);
  assert.doesNotMatch(html, /#tip \{[^}]*position:\s*fixed/);

  const start = html.indexOf('<script nonce="nonce123">') + '<script nonce="nonce123">'.length;
  const end = html.lastIndexOf('</script>');
  const script = html.slice(start, end);

  const posted: unknown[] = [];
  const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const rowEls: any[] = [];
  const makeRowEl = (idx: number): any => {
    const classes = new Set<string>(['row']);
    return {
      idx,
      scrolled: false,
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) {
            classes.add(cls);
          } else {
            classes.delete(cls);
          }
        },
        contains: (cls: string) => classes.has(cls),
      },
      getAttribute: (n: string) => (n === 'data-idx' ? String(idx) : null),
      scrollIntoView: function () {
        this.scrolled = true;
      },
    };
  };
  const makeEl = (id?: string): any => ({
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    scrollTop: 0,
    style: {} as Record<string, string>,
    attrs: {} as Record<string, string>,
    listeners: {} as Record<string, Array<(ev?: unknown) => void>>,
    classList: { toggle: () => undefined },
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    querySelectorAll(sel: string) {
      return sel === '.row[data-idx]' ? rowEls : [];
    },
    addEventListener(event: string, fn: (ev?: unknown) => void) {
      (this.listeners[event] = this.listeners[event] || []).push(fn);
    },
    focus: () => undefined,
    select: () => undefined,
  });
  const els: Record<string, any> = {
    q: makeEl('q'),
    rx: makeEl('rx'),
    cs: makeEl('cs'),
    rows: makeEl('rows'),
    tip: makeEl('tip'),
  };

  const runner = new Function('document', 'window', 'acquireVsCodeApi', script);
  runner(
    {
      getElementById: (id: string) => {
        if (id.startsWith('row_')) {
          const i = Number(id.slice(4));
          return rowEls[i] ?? null;
        }
        return (els[id] = els[id] || makeEl(id));
      },
    },
    {
      addEventListener: (event: string, fn: (ev?: unknown) => void) =>
        (winListeners[event] = winListeners[event] || []).push(fn),
    },
    () => ({ postMessage: (msg: unknown) => posted.push(msg) }),
  );

  const sampleRows = [
    { fsPath: '/ws/vishvAsa/rAmAnujIyam/content/a.md', label: 'a.md', detail: 'rAmAnujIyam/content', kind: 'file' },
    { fsPath: '/ws/vishvAsa/rAmAnujIyam/content/sub', label: 'sub/', detail: 'rAmAnujIyam/content', kind: 'dir' },
  ];
  rowEls.push(makeRowEl(0), makeRowEl(1));
  for (const fn of winListeners.message ?? []) {
    fn({ data: { cmd: 'data', rows: sampleRows } });
  }
  assert.equal(els.tip.style.display, 'none');

  // Down arrow selects first item and shows full path in #tip.
  for (const fn of els.q.listeners.keydown ?? []) {
    fn({ key: 'ArrowDown', preventDefault: () => undefined });
  }
  assert.equal(rowEls[0].classList.contains('selected'), true);
  assert.equal(rowEls[1].classList.contains('selected'), false);
  assert.equal(rowEls[0].scrolled, true);
  assert.equal(els.tip.style.display, 'block');
  assert.equal(els.tip.textContent, '/ws/vishvAsa/rAmAnujIyam/content/a.md');

  // Second Down arrow moves to second item (dir) and updates tooltip.
  for (const fn of els.q.listeners.keydown ?? []) {
    fn({ key: 'ArrowDown', preventDefault: () => undefined });
  }
  assert.equal(rowEls[0].classList.contains('selected'), false);
  assert.equal(rowEls[1].classList.contains('selected'), true);
  assert.equal(els.tip.textContent, 'Folder: /ws/vishvAsa/rAmAnujIyam/content/sub');

  // Enter opens the selected second item (not the first).
  for (const fn of els.q.listeners.keydown ?? []) {
    fn({ key: 'Enter', preventDefault: () => undefined });
  }
  assert.deepEqual(posted[posted.length - 1], {
    cmd: 'open',
    fsPath: '/ws/vishvAsa/rAmAnujIyam/content/sub',
    kind: 'dir',
    first: false,
  });

  // Up arrow twice returns to 0, then clears selection and hides tooltip.
  for (const fn of els.q.listeners.keydown ?? []) {
    fn({ key: 'ArrowUp', preventDefault: () => undefined });
  }
  assert.equal(rowEls[0].classList.contains('selected'), true);
  for (const fn of els.q.listeners.keydown ?? []) {
    fn({ key: 'ArrowUp', preventDefault: () => undefined });
  }
  assert.equal(rowEls[0].classList.contains('selected'), false);
  assert.equal(els.tip.style.display, 'none');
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

test('parseSequenceRegexQuery converts space-separated strings into ordered sequence regexes', () => {
  assert.equal(parseSequenceRegexQuery('notes'), null);
  assert.equal(parseSequenceRegexQuery('   notes   '), null);
  assert.deepEqual(parseSequenceRegexQuery('notes Atreya'), { source: 'notes.*Atreya', flags: '' });
  assert.deepEqual(parseSequenceRegexQuery('  notes   Atreya  01.md '), {
    source: 'notes.*Atreya.*01\\.md',
    flags: '',
  });
  const parsed = parseSequenceRegexQuery('notes Atreya')!;
  const re = new RegExp(parsed.source, parsed.flags);
  assert.ok(re.test('vishvAsa/notes/content/Atreya/01.md'));
  assert.ok(re.test('notes_Atreya.md'));
  assert.ok(!re.test('Atreya/notes/01.md'));
  assert.deepEqual(
    deriveDirRowsForRegex(
      ['/ws/vishvAsa/notes/content/Atreya/01.md', '/ws/Atreya/notes/02.md'],
      re,
      ['/ws'],
    ),
    [{ fsPath: '/ws/vishvAsa/notes/content/Atreya', label: 'Atreya/', detail: 'vishvAsa/notes/content', kind: 'dir' }],
  );
});

test('sequenceProbePatterns includes ordered same-segment, cross-segment, and per-token globs', () => {
  assert.deepEqual(sequenceProbePatterns('notes Atreya'), [
    '**/*notes*Atreya*',
    '**/*notes*/**/*Atreya*',
    '**/*notes*/**/*Atreya*/**',
    '**/*notes*',
    '**/*notes*/**',
    '**/*Atreya*',
    '**/*Atreya*/**',
  ]);
  assert.equal(escapeRegexLiteral('a.b+c'), 'a\\.b\\+c');
});
