import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

interface MenuEntry {
  readonly command?: string;
  readonly when?: string;
  readonly group?: string;
}

interface ScmView {
  readonly id?: string;
  readonly type?: string;
}

function loadPackageJson(): any {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

test('repository and changes views are webviews in the source control container', () => {
  const pkg = loadPackageJson();
  const scmViews: ScmView[] = pkg.contributes?.views?.scm ?? [];
  for (const id of ['githubSan.repoTreeView', 'githubSan.changesView']) {
    const view = scmViews.find((v) => v.id === id);
    assert.ok(view, `expected a ${id} view in the scm container`);
    assert.equal(view?.type, 'webview', `expected ${id} to be a webview`);
  }

  for (const command of [
    'githubSan.setRepoScope',
    'githubSan.clearRepoScope',
    'githubSan.rescanRepos',
    'githubSan.scopeCommit',
    'githubSan.scopeCommitPush',
    'githubSan.syncRepo',
    'githubSan.pullRepo',
    'githubSan.pushRepo',
    'githubSan.expandAllRepos',
    'githubSan.collapseAllRepos',
    'githubSan.findRepo',
    'githubSan.resetCommitMessage',
  ]) {
    const entry = (pkg.contributes?.commands ?? []).find((c: any) => c.command === command);
    assert.ok(entry, `expected contributes.commands entry for ${command}`);
  }

  const titleMenus: MenuEntry[] = pkg.contributes?.menus?.['view/title'] ?? [];
  for (const command of ['githubSan.scopeCommit', 'githubSan.scopeCommitPush', 'githubSan.resetCommitMessage']) {
    assert.ok(
      titleMenus.some((m) => m.command === command && (m.when ?? '').includes('githubSan.changesView')),
      `expected ${command} on the Changes view title`,
    );
  }
  for (const command of ['githubSan.rescanRepos', 'githubSan.expandAllRepos', 'githubSan.collapseAllRepos', 'githubSan.findRepo']) {
    assert.ok(
      titleMenus.some((m) => m.command === command && (m.when ?? '').includes('githubSan.repoTreeView')),
      `expected ${command} on the Repositories view title`,
    );
  }
  assert.ok(
    titleMenus.some(
      (m) => m.command === 'githubSan.clearRepoScope' && (m.when ?? '').includes('githubSan.repoScopeActive'),
    ),
    'expected scope clearing to show only while a scope is active',
  );

  // Webviews render their own rows: no native tree-item context menus remain.
  const itemMenus: MenuEntry[] = pkg.contributes?.menus?.['view/item/context'] ?? [];
  assert.ok(
    itemMenus.every(
      (m) =>
        !(m.when ?? '').includes('githubSan.repoTreeView') &&
        !(m.when ?? '').includes('githubSan.changesView'),
    ),
    'expected no native context menus on the webview views',
  );

  const properties = pkg.contributes?.configuration?.properties ?? {};
  assert.equal(properties['githubSan.repoTreeDepth']?.default, 6);
  assert.equal(properties['githubSan.repoTreeMaxRepos']?.default, 300);

  for (const menuId of ['editor/context', 'editor/title/context']) {
    const entries: MenuEntry[] = pkg.contributes?.menus?.[menuId] ?? [];
    assert.ok(
      entries.some((m) => m.command === 'githubSan.pullRepo' && (m.when ?? '').includes('resourceScheme == file')),
      `expected githubSan.pullRepo on ${menuId}`,
    );
  }
});
