import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDetailsFoldingRanges, findAdjacentDetailsTag } from '../markdownDetailsFolding';

test('folds <details> blocks containing blank lines', () => {
  const lines = [
    '+++',
    'title = "test"',
    '+++',
    '',
    '<details><summary>मूलम्</summary>',
    '',
    'वेदा॒हमे॒तं पुरु॑षं म॒हान्त॑म् ।',
    '</details>',
  ];

  assert.deepEqual(computeDetailsFoldingRanges(lines), [{ start: 4, end: 7 }]);
});

test('folds nested <details> blocks such as sarvASh TIkAH', () => {
  const lines = [
    '<details open><summary>सर्वाष् टीकाः</summary>',
    '',
    '<details><summary>सायणः</summary>',
    '',
    'टीका १',
    '</details>',
    '',
    '<details class="tika"><summary>भट्टभास्करः</summary>',
    '',
    'टीका २',
    '</details>',
    '</details>',
  ];

  assert.deepEqual(computeDetailsFoldingRanges(lines), [
    { start: 0, end: 11 },
    { start: 2, end: 5 },
    { start: 7, end: 10 },
  ]);
});

test('ignores single-line <details>...</details> and non-details tags', () => {
  const lines = [
    '<details><summary>inline</summary>body</details>',
    '<detailsx>',
    '</detailsx>',
    '<DETAILS open>',
    'body',
    '</DETAILS >',
  ];

  assert.deepEqual(computeDetailsFoldingRanges(lines), [{ start: 3, end: 5 }]);
});

test('ignores <details> tags inside fenced code blocks, inline code, and comments', () => {
  const lines = [
    'Use `<details>` and `</details>` in markdown.',
    '<!-- <details> -->',
    '```markdown',
    '<details><summary>example</summary>',
    'ignored',
    '</details>',
    '```',
    '<details><summary>real</summary>',
    '',
    'content',
    '</details>',
  ];

  assert.deepEqual(computeDetailsFoldingRanges(lines), [{ start: 7, end: 10 }]);
});

test('handles </details><details> on the same line and drops unclosed blocks', () => {
  const lines = [
    '<details><summary>first</summary>',
    'one',
    '</details><details><summary>second</summary>',
    'two',
    '</details>',
    '<details><summary>unclosed</summary>',
    'unfinished',
  ];

  assert.deepEqual(computeDetailsFoldingRanges(lines), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
});

test('navigates to previous and next opening <details> tags across blocks', () => {
  const lines = [
    'intro',
    '<details><summary>first</summary>',
    '',
    'body 1',
    '</details>',
    '',
    '<details open><summary>second</summary>',
    '```html',
    '<details>ignored</details>',
    '```',
    '<details><summary>nested</summary>',
    'body nested',
    '</details>',
    '</details>',
  ];

  // From inside <summary> on line 6 -> prev goes to line 1, next goes to line 10.
  assert.deepEqual(findAdjacentDetailsTag(lines, { line: 6, character: 25 }, 'prev'), {
    line: 1,
    character: 0,
  });
  assert.deepEqual(findAdjacentDetailsTag(lines, { line: 6, character: 25 }, 'next'), {
    line: 10,
    character: 0,
  });

  // From body line 3 -> prev goes to line 1 (opening tag of current block), next goes to line 6.
  assert.deepEqual(findAdjacentDetailsTag(lines, { line: 3, character: 2 }, 'prev'), {
    line: 1,
    character: 0,
  });
  assert.deepEqual(findAdjacentDetailsTag(lines, { line: 3, character: 2 }, 'next'), {
    line: 6,
    character: 0,
  });

  // Boundaries return null.
  assert.equal(findAdjacentDetailsTag(lines, { line: 1, character: 0 }, 'prev'), null);
  assert.equal(findAdjacentDetailsTag(lines, { line: 10, character: 0 }, 'next'), null);
});
