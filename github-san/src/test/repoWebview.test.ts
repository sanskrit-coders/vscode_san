import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRepoTree } from '../repoStatusSupport';
import { escapeHtml, flattenRepoTrees, repoTooltipText, SHARED_CSS } from '../repoWebview';

test('selected rows keep every label readable', () => {
  for (const selector of ['.row.selected .meta', '.row.selected .chev', '.row.selected .inscope', '.row.selected .ibtn']) {
    assert.ok(SHARED_CSS.includes(selector), `expected a ${selector} contrast override`);
  }
  assert.ok(
    SHARED_CSS.includes('color: var(--vscode-list-activeSelectionForeground)'),
    'expected selected text to use the active-selection foreground',
  );
});

test('escapeHtml neutralizes markup', () => {
  assert.equal(escapeHtml('<a href="x">a&b</a>'), '&lt;a href=&quot;x&quot;&gt;a&amp;b&lt;/a&gt;');
});

test('flattenRepoTrees nests, indents, and marks scope', () => {
  const ws = '/ws';
  const tree = buildRepoTree(ws, [ws, `${ws}/group/sub/nested`, `${ws}/a`]);
  const summaries = new Map([
    [ws, { summary: 'clean', tooltip: 't', dot: 'clean' as const }],
    [`${ws}/a`, { summary: 'main ~1', tooltip: 't', dot: 'dirty' as const }],
    [`${ws}/group/sub/nested`, { summary: 'main ↑2', tooltip: 't', dot: 'dirty' as const }],
  ]);
  const rows = flattenRepoTrees([ws], new Map([[ws, tree]]), summaries, `${ws}/a`);
  const kinds = rows.map((r) => `${r.kind}:${r.label}@${r.depth}`);
  assert.deepEqual(kinds, ['repo:ws@0', 'repo:a@1', 'dir:group@1', 'dir:sub@2', 'repo:nested@3']);
  assert.equal(rows.find((r) => r.label === 'a')?.inScope, true);
  assert.equal(rows.find((r) => r.label === 'nested')?.inScope, false);
  assert.equal(rows.find((r) => r.label === 'nested')?.parent, `${ws}/group/sub`);
  assert.equal(rows.find((r) => r.label === 'sub')?.parent, `${ws}/group`);
  assert.equal(rows.find((r) => r.kind === 'repo' && r.label === 'nested')?.dot, 'dirty');

  const multi = flattenRepoTrees([ws, '/other'], new Map([[ws, tree]]), summaries, null);
  assert.equal(multi[0].kind, 'ws');
  assert.equal(multi[0].inScope, false);
});

test('repoTooltipText combines path and summary', () => {
  assert.equal(repoTooltipText('/r', 'main ↑1'), '/r\nmain ↑1');
});
