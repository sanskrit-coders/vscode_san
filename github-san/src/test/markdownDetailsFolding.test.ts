import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDetailsFoldingRanges } from '../markdownDetailsFolding';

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
