import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { changesViewHtml, repoViewHtml } from '../repoWebview';

function extractScript(html: string): string {
  const start = html.indexOf('<script nonce="NONCE">') + '<script nonce="NONCE">'.length;
  const end = html.lastIndexOf('</script>');
  assert.ok(start > 0 && end > start, 'expected an inline client script');
  return html.slice(start, end);
}

interface FakeEl {
  innerHTML: string;
  textContent: string;
  value: string;
  style: Record<string, string>;
  dataset: Record<string, string>;
  listeners: Record<string, Array<(ev?: unknown) => void>>;
  addEventListener: (event: string, fn: (ev?: unknown) => void) => void;
  querySelectorAll: (sel: string) => FakeEl[];
  closest: (sel: string) => FakeEl | null;
  getAttribute: (name: string) => string | null;
  focus: () => void;
  select: () => void;
  __focused?: boolean;
  __selected?: boolean;
}

function makeEl(overrides: Partial<FakeEl> = {}): FakeEl {
  const el: FakeEl = {
    innerHTML: '',
    textContent: '',
    value: '',
    style: {},
    dataset: {},
    listeners: {},
    addEventListener(event, fn) {
      (el.listeners[event] = el.listeners[event] || []).push(fn);
    },
    querySelectorAll: () => [],
    closest: () => null,
    getAttribute: () => null,
    focus() {
      el.__focused = true;
    },
    select() {
      el.__selected = true;
    },
    ...overrides,
  };
  return el;
}

interface Harness {
  els: Record<string, FakeEl>;
  posted: unknown[];
  winListeners: Record<string, Array<(ev?: unknown) => void>>;
  fireDocument: (event: string, ev?: unknown) => void;
  fireWindow: (event: string, ev?: unknown) => void;
}

function runClient(html: string): Harness {
  const els: Record<string, FakeEl> = {};
  const posted: unknown[] = [];
  const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: (id: string): FakeEl => (els[id] = els[id] || makeEl()),
      addEventListener: (event: string, fn: (ev?: unknown) => void) => {
        (docListeners[event] = docListeners[event] || []).push(fn);
      },
      createElement: () => makeEl(),
      querySelectorAll: () => [] as FakeEl[],
    },
    window: {
      addEventListener: (event: string, fn: (ev?: unknown) => void) => {
        (winListeners[event] = winListeners[event] || []).push(fn);
      },
      innerWidth: 1024,
      innerHeight: 768,
    },
    acquireVsCodeApi: () => ({
      postMessage: (msg: unknown): void => {
        posted.push(msg);
      },
      getState: () => undefined,
      setState: () => undefined,
    }),
  };
  const runner = new Function(...Object.keys(sandbox), extractScript(html));
  runner(...Object.values(sandbox));
  return {
    els,
    posted,
    winListeners,
    fireDocument: (event, ev) => {
      for (const fn of docListeners[event] ?? []) {
        fn(ev);
      }
    },
    fireWindow: (event, ev) => {
      for (const fn of winListeners[event] ?? []) {
        fn(ev);
      }
    },
  };
}

const REPO_ROWS = [
  { kind: 'ws', fsPath: '/ws', parent: null, label: 'ws', depth: 0, repoCount: 2, summary: '2 repo(s)', tooltip: '/ws', dot: '', inScope: false, hasChildren: true },
  { kind: 'repo', fsPath: '/ws/a', parent: '/ws', label: 'a', depth: 1, repoCount: 1, summary: 'main ~1', tooltip: '/ws/a', dot: 'dirty', inScope: true, hasChildren: false },
  { kind: 'dir', fsPath: '/ws/g', parent: '/ws', label: 'g', depth: 1, repoCount: 1, summary: '1 repo(s)', tooltip: '/ws/g', dot: '', inScope: false, hasChildren: true },
  { kind: 'repo', fsPath: '/ws/g/b', parent: '/ws/g', label: 'b', depth: 2, repoCount: 1, summary: 'clean', tooltip: '/ws/g/b', dot: 'clean', inScope: false, hasChildren: false },
];

test('repositories webview renders, scopes, filters, and runs commands', () => {
  const h = runClient(repoViewHtml('NONCE', 'CSP'));
  h.fireWindow('message', { data: { cmd: 'data', rows: REPO_ROWS, scope: '/ws/a' } });
  const html = h.els.rows.innerHTML;
  assert.match(html, /in scope/);
  assert.match(html, />a</);
  assert.match(html, /main ~1/);
  assert.match(html, /sync/);

  // Filter narrows to matching repos (query matches label and path).
  h.els.q.value = 'g/b';
  for (const fn of h.els.q.listeners.input ?? []) {
    fn();
  }
  assert.doesNotMatch(h.els.rows.innerHTML, />a</);
  assert.match(h.els.rows.innerHTML, />b</);
  h.els.q.value = 'zzz-no-match';
  for (const fn of h.els.q.listeners.input ?? []) {
    fn();
  }
  assert.match(h.els.rows.innerHTML, /No matching repositories/);
  h.els.q.value = '';
  for (const fn of h.els.q.listeners.input ?? []) {
    fn();
  }

  // Collapse-all hides nested rows.
  h.fireWindow('message', { data: { cmd: 'collapseAll' } });
  assert.doesNotMatch(h.els.rows.innerHTML, />b</);
  h.fireWindow('message', { data: { cmd: 'expandAll' } });
  assert.match(h.els.rows.innerHTML, />b</);

  // Clicking the sync button posts runCommand with the repo root.
  const btn = makeEl();
  btn.getAttribute = () => 'sync';
  const row = makeEl();
  row.getAttribute = (name: string): string | null =>
    name === 'data-fs' ? '/ws/a' : name === 'data-kind' ? 'repo' : null;
  const target = makeEl();
  target.closest = (sel: string): FakeEl | null => (sel === '[data-act]' ? btn : sel === '[data-fs]' ? row : null);
  for (const fn of h.els.rows.listeners.click ?? []) {
    fn({ target, stopPropagation: () => undefined });
  }
  assert.deepEqual(h.posted[h.posted.length - 1], {
    cmd: 'runCommand',
    command: 'githubSan.syncRepo',
    args: [{ repoRoot: '/ws/a' }],
  });

  // Clicking the push button posts githubSan.pushRepo with the repo root.
  btn.getAttribute = () => 'push';
  for (const fn of h.els.rows.listeners.click ?? []) {
    fn({ target, stopPropagation: () => undefined });
  }
  assert.deepEqual(h.posted[h.posted.length - 1], {
    cmd: 'runCommand',
    command: 'githubSan.pushRepo',
    args: [{ repoRoot: '/ws/a' }],
  });

  // Right-click on a repo row offers Pull, Push, and Sync context actions.
  const ctxBtns: FakeEl[] = [];
  const ctxEl = makeEl({
    querySelectorAll: (sel: string): FakeEl[] => {
      if (sel !== 'button') return [];
      ctxBtns.length = 0;
      for (const m of ctxEl.innerHTML.matchAll(/<button data-i="(\d+)">([^<]*)<\/button>/g)) {
        const idx = m[1];
        const label = m[2];
        ctxBtns.push(makeEl({ textContent: label, getAttribute: (n) => (n === 'data-i' ? idx : null) }));
      }
      return ctxBtns;
    },
  });
  h.els.ctx = ctxEl;
  const repoTarget = makeEl();
  repoTarget.closest = (sel: string): FakeEl | null => (sel === '[data-fs]' ? row : null);
  for (const fn of h.els.rows.listeners.contextmenu ?? []) {
    fn({ clientX: 15, clientY: 25, target: repoTarget, preventDefault: () => undefined });
  }
  assert.match(ctxEl.innerHTML, />Pull</);
  assert.match(ctxEl.innerHTML, />Push</);
  assert.match(ctxEl.innerHTML, />Sync \(Pull, then Push\)</);

  for (const [label, command] of [
    ['Pull', 'githubSan.pullRepo'],
    ['Push', 'githubSan.pushRepo'],
    ['Sync (Pull, then Push)', 'githubSan.syncRepo'],
  ] as const) {
    for (const fn of h.els.rows.listeners.contextmenu ?? []) {
      fn({ clientX: 15, clientY: 25, target: repoTarget, preventDefault: () => undefined });
    }
    const actionBtn = ctxBtns.find((b) => b.textContent === label);
    assert.ok(actionBtn, `expected ${label} button in repo context menu`);
    for (const fn of actionBtn.listeners.click ?? []) {
      fn();
    }
    assert.deepEqual(h.posted[h.posted.length - 1], {
      cmd: 'runCommand',
      command,
      args: [{ repoRoot: '/ws/a' }],
    });
  }

  // Right-click on a folder row offers Pull/Push/Sync All Under Here using fsPath.
  const dirRow = makeEl();
  dirRow.getAttribute = (name: string): string | null =>
    name === 'data-fs' ? '/ws/g' : name === 'data-kind' ? 'dir' : null;
  const dirTarget = makeEl();
  dirTarget.closest = (sel: string): FakeEl | null => (sel === '[data-fs]' ? dirRow : null);
  for (const [label, command] of [
    ['Pull All Under Here', 'githubSan.pullRepo'],
    ['Push All Under Here', 'githubSan.pushRepo'],
    ['Sync All Under Here', 'githubSan.syncRepo'],
  ] as const) {
    for (const fn of h.els.rows.listeners.contextmenu ?? []) {
      fn({ clientX: 15, clientY: 25, target: dirTarget, preventDefault: () => undefined });
    }
    const actionBtn = ctxBtns.find((b) => b.textContent === label);
    assert.ok(actionBtn, `expected ${label} button in dir context menu`);
    for (const fn of actionBtn.listeners.click ?? []) {
      fn();
    }
    assert.deepEqual(h.posted[h.posted.length - 1], {
      cmd: 'runCommand',
      command,
      args: [{ fsPath: '/ws/g' }],
    });
  }
});

test('changes webview prefills the message, renders trees, and commits', () => {
  const h = runClient(changesViewHtml('NONCE', 'CSP'));
  h.fireWindow('message', {
    data: {
      cmd: 'data',
      repos: [
        {
          repoRoot: '/ws/a',
          label: 'a',
          summary: 'main ~1',
          files: [{ path: 'sub/f.md', letter: 'M', statusWord: 'Modified', absPath: '/ws/a/sub/f.md' }],
          ahead: [{ hash: 'abc123', shortHash: 'abc123', author: 'A U Thor', date: '2026-01-02', subject: 'outgoing fix' }],
          behind: [],
          aheadTotal: 1,
          behindTotal: 0,
        },
      ],
      scopeLabel: 'Scope: a',
      suggestion: 'Update 1 file in a',
      emptyText: 'Working tree is clean.',
    },
  });
  // Suggested message is prefilled and echoed back to the extension.
  assert.equal(h.els.msg.value, 'Update 1 file in a');
  assert.deepEqual(h.posted[h.posted.length - 1], { cmd: 'message', value: 'Update 1 file in a' });
  const html = h.els.rows.innerHTML;
  assert.match(html, />a</);
  assert.match(html, /f\.md/);
  assert.match(html, /Outgoing/);
  assert.match(html, /outgoing fix/);

  // Typing preserves the text across re-renders with the same suggestion.
  h.els.msg.value = 'my custom message';
  h.fireWindow('message', {
    data: {
      cmd: 'data',
      repos: [],
      scopeLabel: '',
      suggestion: 'Update 1 file in a',
      emptyText: 'Working tree is clean.',
    },
  });
  assert.equal(h.els.msg.value, 'my custom message');

  // Commit button posts the current message text.
  h.els.msg.value = 'ship it';
  const buttons = h.els.bCommit.listeners.click ?? [];
  assert.ok(buttons.length > 0, 'expected a commit click handler');
  for (const fn of buttons) {
    fn();
  }
  assert.deepEqual(h.posted[h.posted.length - 1], { cmd: 'commit', push: false, message: 'ship it' });

  // Right-click on a changed file offers "Jump to Source" and posts githubSan.jumpToSource.
  const ctxBtns: FakeEl[] = [];
  const ctxEl = makeEl({
    querySelectorAll: (sel: string): FakeEl[] => {
      if (sel !== 'button') return [];
      ctxBtns.length = 0;
      for (const m of ctxEl.innerHTML.matchAll(/<button data-i="(\d+)">([^<]*)<\/button>/g)) {
        const idx = m[1];
        const label = m[2];
        ctxBtns.push(makeEl({ textContent: label, getAttribute: (n) => (n === 'data-i' ? idx : null) }));
      }
      return ctxBtns;
    },
  });
  h.els.ctx = ctxEl;
  const fileEl = makeEl();
  fileEl.getAttribute = (name: string): string | null =>
    name === 'data-repo' ? '/ws/a' : name === 'data-path' ? 'sub/f.md' : null;
  const ctxTarget = makeEl();
  ctxTarget.closest = (sel: string): FakeEl | null => (sel === '[data-path]' ? fileEl : null);
  for (const fn of h.els.rows.listeners.contextmenu ?? []) {
    fn({ clientX: 10, clientY: 20, target: ctxTarget, preventDefault: () => undefined });
  }
  assert.match(ctxEl.innerHTML, /Jump to Source/);
  const jumpBtn = ctxBtns.find((b) => b.textContent === 'Jump to Source');
  assert.ok(jumpBtn, 'expected Jump to Source button in context menu');
  for (const fn of jumpBtn.listeners.click ?? []) {
    fn();
  }
  assert.deepEqual(h.posted[h.posted.length - 1], {
    cmd: 'runCommand',
    command: 'githubSan.jumpToSource',
    args: [{ repoRoot: '/ws/a', relPath: 'sub/f.md' }],
  });
});

test('changes webview right-click on folder offers jump-to-source and rename', () => {
  const h = runClient(changesViewHtml('NONCE', 'CSP'));
  h.fireWindow('message', {
    data: {
      cmd: 'data',
      repos: [
        {
          repoRoot: '/ws/a',
          label: 'a',
          summary: 'main ~1',
          files: [{ path: 'sub/f.md', letter: 'M', statusWord: 'Modified', absPath: '/ws/a/sub/f.md' }],
          ahead: [],
          behind: [],
          aheadTotal: 0,
          behindTotal: 0,
        },
      ],
      scopeLabel: 'Scope: a',
      suggestion: 'Update 1 file in a',
      emptyText: 'Working tree is clean.',
    },
  });
  const html = h.els.rows.innerHTML;
  assert.match(html, /data-dir="sub"/);
  assert.match(html, /data-repo="\/ws\/a"/);

  const ctxBtns: FakeEl[] = [];
  const ctxEl = makeEl({
    querySelectorAll: (sel: string): FakeEl[] => {
      if (sel !== 'button') return [];
      ctxBtns.length = 0;
      for (const m of ctxEl.innerHTML.matchAll(/<button data-i="(\d+)">([^<]*)<\/button>/g)) {
        const idx = m[1];
        const label = m[2];
        ctxBtns.push(makeEl({ textContent: label, getAttribute: (n) => (n === 'data-i' ? idx : null) }));
      }
      return ctxBtns;
    },
  });
  h.els.ctx = ctxEl;
  const dirEl = makeEl();
  dirEl.getAttribute = (name: string): string | null =>
    name === 'data-repo' ? '/ws/a' : name === 'data-dir' ? 'sub' : name === 'data-coll' ? '/ws/a::sub' : null;
  const ctxTarget = makeEl();
  ctxTarget.closest = (sel: string): FakeEl | null => {
    if (sel === '[data-path]') return null;
    if (sel === '[data-dir]') return dirEl;
    return null;
  };
  for (const fn of h.els.rows.listeners.contextmenu ?? []) {
    fn({ clientX: 10, clientY: 20, target: ctxTarget, preventDefault: () => undefined });
  }
  assert.match(ctxEl.innerHTML, /Jump to Source/);
  assert.match(ctxEl.innerHTML, /Rename/);

  const renameBtn = ctxBtns.find((b) => b.textContent === 'Rename');
  assert.ok(renameBtn, 'expected Rename button in context menu');
  for (const fn of renameBtn.listeners.click ?? []) {
    fn();
  }
  assert.deepEqual(h.posted[h.posted.length - 1], {
    cmd: 'runCommand',
    command: 'githubSan.renameRepoPath',
    args: [{ repoRoot: '/ws/a', relPath: 'sub' }],
  });

  // Jump to source also works for folder.
  for (const fn of h.els.rows.listeners.contextmenu ?? []) {
    fn({ clientX: 10, clientY: 20, target: ctxTarget, preventDefault: () => undefined });
  }
  const jumpBtn = ctxBtns.find((b) => b.textContent === 'Jump to Source');
  assert.ok(jumpBtn, 'expected Jump to Source button in folder context menu');
  for (const fn of jumpBtn.listeners.click ?? []) {
    fn();
  }
  assert.deepEqual(h.posted[h.posted.length - 1], {
    cmd: 'runCommand',
    command: 'githubSan.jumpToSource',
    args: [{ repoRoot: '/ws/a', relPath: 'sub' }],
  });
});
