import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

function loadPackageJson(): any {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

test('open-in-opencode GUI command is registered and reachable', () => {
  const pkg = loadPackageJson();
  const entry = (pkg.contributes?.commands ?? []).find((c: any) => c.command === 'githubSan.openInOpencode');
  assert.ok(entry, 'expected contributes.commands entry for githubSan.openInOpencode');
  assert.equal(entry.category, 'Github-san');

  const menus = pkg.contributes?.menus ?? {};
  for (const place of ['explorer/context', 'editor/context', 'editor/title/context']) {
    const entries: Array<{ command?: string; when?: string }> = menus[place] ?? [];
    const found = entries.find((m) => m.command === 'githubSan.openInOpencode');
    assert.ok(found, `expected githubSan.openInOpencode in ${place}`);
    assert.match(found?.when ?? '', /resourceScheme == file/);
  }

  const properties = pkg.contributes?.configuration?.properties ?? {};
  assert.ok('githubSan.opencodeBin' in properties, 'expected githubSan.opencodeBin setting');

  const activationEvents: string[] = pkg.activationEvents ?? [];
  assert.ok(
    activationEvents.includes('onCommand:githubSan.openInOpencode'),
    'expected lazy activation on githubSan.openInOpencode',
  );
});
