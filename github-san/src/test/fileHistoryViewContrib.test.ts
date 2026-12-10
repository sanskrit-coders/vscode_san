import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

interface MenuEntry {
  readonly command?: string;
  readonly when?: string;
}

function loadPackageJson(): any {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

test('Git History side-bar view is contributed with follow toggle and node actions', () => {
  const pkg = loadPackageJson();
  const containers = pkg.contributes?.viewsContainers?.activitybar ?? [];
  assert.ok(
    containers.some((c: any) => c.id === 'githubSanHistory'),
    'expected a githubSanHistory activity-bar container',
  );
  const container = containers.find((c: any) => c.id === 'githubSanHistory');
  assert.ok(
    container.icon && fs.existsSync(path.resolve(__dirname, '..', '..', container.icon)),
    'activity-bar container needs an icon file that exists',
  );
  const views = pkg.contributes?.views?.githubSanHistory ?? [];
  assert.ok(
    views.some((v: any) => v.id === 'githubSan.fileHistoryView'),
    'expected a githubSan.fileHistoryView view',
  );

  const titleMenus: MenuEntry[] = pkg.contributes?.menus?.['view/title'] ?? [];
  for (const command of [
    'githubSan.refreshFileHistory',
    'githubSan.showActiveFileHistory',
    'githubSan.followFileHistory',
    'githubSan.pauseFileHistory',
  ]) {
    assert.ok(
      titleMenus.some((m) => m.command === command && (m.when ?? '').includes('githubSan.fileHistoryView')),
      `expected view/title menu for ${command}`,
    );
  }

  const itemMenus: MenuEntry[] = pkg.contributes?.menus?.['view/item/context'] ?? [];
  for (const command of [
    'githubSan.showCommitPatch',
    'githubSan.openHistoryFileAtRevision',
    'githubSan.openHistoryCommitOnGitHub',
    'githubSan.copyHistoryCommitHash',
    'githubSan.copyHistoryCommitPatch',
    'githubSan.diffHistoryWithDiffSan',
    'githubSan.diffCommitWithDiffSan',
  ]) {
    assert.ok(
      itemMenus.some((m) => m.command === command && (m.when ?? '').includes('githubSan.fileHistoryView')),
      `expected view/item/context menu for ${command}`,
    );
  }

  const properties = pkg.contributes?.configuration?.properties ?? {};
  assert.equal(properties['githubSan.fileHistoryFollowActiveEditor']?.default, true);

  // The entry point still lives on file context menus.
  const explorerMenus: MenuEntry[] = pkg.contributes?.menus?.['explorer/context'] ?? [];
  const editorMenus: MenuEntry[] = pkg.contributes?.menus?.['editor/context'] ?? [];
  assert.ok(explorerMenus.some((m) => m.command === 'githubSan.showFileHistory'));
  assert.ok(editorMenus.some((m) => m.command === 'githubSan.showFileHistory'));

  // History diff editors route to the pair-based action; the repo-based action hides there.
  const historyScoped = editorMenus.filter(
    (m) => m.command === 'githubSan.diffHistoryWithDiffSan' && (m.when ?? '').includes('github-san-history-'),
  );
  assert.ok(historyScoped.length > 0, 'expected diffHistoryWithDiffSan scoped to history diff editors');
  const repoDiffEditorEntries = editorMenus.filter((m) => m.command === 'githubSan.diffWithDiffSan');
  assert.ok(
    repoDiffEditorEntries.some((m) => (m.when ?? '').includes('!~')),
    'expected the repo-based Diff with diff_san to hide inside history temp diffs',
  );
});
