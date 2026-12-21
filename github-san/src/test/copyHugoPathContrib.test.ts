import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

interface MenuEntry {
  readonly command?: string;
  readonly when?: string;
}

interface Keybinding {
  readonly command?: string;
  readonly key?: string;
  readonly when?: string;
}

function loadPackageJson(): any {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

test('copy hugo path command, shortcut, and file menus are contributed', () => {
  const pkg = loadPackageJson();
  const commands: Array<{ command?: string; title?: string }> = pkg.contributes?.commands ?? [];
  const entry = commands.find((c) => c.command === 'githubSan.copyHugoPath');
  assert.ok(entry, 'expected a contributes.commands entry for githubSan.copyHugoPath');
  assert.equal(entry?.title, 'Copy Hugo Path');

  const bindings: Keybinding[] = pkg.contributes?.keybindings ?? [];
  const binding = bindings.find((b) => b.key?.toLowerCase() === 'ctrl+shift+c');
  assert.ok(binding, 'expected a ctrl+shift+c keybinding');
  assert.equal(binding?.command, 'githubSan.copyHugoPath');
  assert.match(binding?.when ?? '', /!terminalFocus/, 'ctrl+shift+c must keep working as terminal copy when the terminal is focused');

  const menus = pkg.contributes?.menus ?? {};
  for (const menuId of ['explorer/context', 'editor/context', 'editor/title/context']) {
    const entries: MenuEntry[] = menus[menuId] ?? [];
    assert.ok(
      entries.some((m) => m.command === 'githubSan.copyHugoPath' && (m.when ?? '').includes('resourceScheme == file')),
      `expected githubSan.copyHugoPath on the ${menuId} menu for files`,
    );
    const hugoIdx = entries.findIndex((m) => m.command === 'githubSan.copyHugoPath');
    const liveIdx = entries.findIndex(
      (m) => m.command === 'githubSan.copyLiveHugoPath' && (m.when ?? '').includes('resourceScheme == file'),
    );
    assert.ok(liveIdx > hugoIdx, `expected githubSan.copyLiveHugoPath below githubSan.copyHugoPath on ${menuId}`);
  }

  const liveCmd = commands.find((c) => c.command === 'githubSan.copyLiveHugoPath');
  assert.ok(liveCmd, 'expected a contributes.commands entry for githubSan.copyLiveHugoPath');
  assert.equal(liveCmd?.title, 'Copy Live Hugo Path');
});
