import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

interface Keybinding {
  readonly command?: string;
  readonly key?: string;
  readonly when?: string;
}

test('history diff keybindings drive hunk navigation only inside history diffs', () => {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    contributes?: { keybindings?: Keybinding[] };
  };
  const bindings = pkg.contributes?.keybindings ?? [];
  const next = bindings.find((b) => b.key?.toLowerCase() === 'f1');
  const prev = bindings.find((b) => b.key?.toLowerCase() === 'shift+f1');
  assert.ok(next, 'expected an F1 keybinding');
  assert.ok(prev, 'expected a Shift+F1 keybinding');
  assert.equal(next?.command, 'githubSan.historyNextHunk');
  assert.equal(prev?.command, 'githubSan.historyPrevHunk');
  for (const binding of [next, prev] as const) {
    assert.match(
      binding?.when ?? '',
      /isInDiffEditor/,
      'hunk navigation must stay inside diff editors',
    );
    assert.match(
      binding?.when ?? '',
      /github-san-history-/,
      'hunk navigation must stay inside github-san history diffs so F1 keeps opening the command palette elsewhere',
    );
  }
});
