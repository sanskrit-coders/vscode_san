export interface ChangeFileRef {
  readonly repoRoot: string;
  readonly relPath: string;
}

interface TreeNode {
  filePath?: string;
  children: Record<string, TreeNode>;
}

/**
 * Flattens per-repo changed file lists in the exact directory-tree order
 * rendered by the Changes webview (alphabetical segment order at each level,
 * depth-first across folders and files).
 */
export function orderRepoFilesLikeTree(
  repos: ReadonlyArray<{
    readonly repoRoot: string;
    readonly files: ReadonlyArray<{ readonly path: string }>;
  }>,
): ChangeFileRef[] {
  const ordered: ChangeFileRef[] = [];
  for (const repo of repos) {
    const root: TreeNode = { children: {} };
    for (const file of repo.files) {
      const parts = file.path.split('/').filter(Boolean);
      if (parts.length === 0) {
        continue;
      }
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        cur.children[seg] = cur.children[seg] ?? { children: {} };
        cur = cur.children[seg];
      }
      const leaf = parts[parts.length - 1];
      cur.children[leaf] = { filePath: file.path, children: {} };
    }
    const walk = (node: TreeNode): void => {
      for (const name of Object.keys(node.children).sort()) {
        const child = node.children[name];
        if (child.filePath) {
          ordered.push({ repoRoot: repo.repoRoot, relPath: child.filePath });
        } else {
          walk(child);
        }
      }
    };
    walk(root);
  }
  return ordered;
}

/**
 * Returns the adjacent entry in `items` for `currentIndex` in direction `dir`,
 * or `null` when `currentIndex` is out of range or already at the boundary.
 */
export function findAdjacentItem<T>(
  items: readonly T[],
  currentIndex: number,
  dir: 1 | -1,
): T | null {
  if (currentIndex < 0 || currentIndex >= items.length) {
    return null;
  }
  const nextIndex = currentIndex + dir;
  if (nextIndex < 0 || nextIndex >= items.length) {
    return null;
  }
  return items[nextIndex];
}

function firstLine(text: string): string {
  const nl = text.indexOf('\n');
  const line = nl === -1 ? text : text.slice(0, nl);
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * True when line 0 of a diff is already part of the first change (one side is
 * empty, or line 0 differs). Used so landing on a newly opened diff does not
 * skip a line-0 hunk by stepping forward unnecessarily.
 */
export function isFirstLineChanged(origText: string, modText: string): boolean {
  if (origText === '' && modText === '') {
    return false;
  }
  if (origText === '' || modText === '') {
    return true;
  }
  return firstLine(origText) !== firstLine(modText);
}

/**
 * Returns the 0-based line index of the first differing line between two
 * texts, or `null` when their lines match identically.
 */
export function firstDifferingLine(origText: string, modText: string): number | null {
  const origLines = origText.split(/\r?\n/);
  const modLines = modText.split(/\r?\n/);
  const shared = Math.min(origLines.length, modLines.length);
  for (let i = 0; i < shared; i++) {
    if (origLines[i] !== modLines[i]) {
      return i;
    }
  }
  if (origLines.length !== modLines.length) {
    return shared;
  }
  return null;
}

/**
 * Detects whether a built-in `nextChange` / `previousChange` command wrapped
 * around or stayed on the same hunk because there were no further hunks in the
 * requested direction.
 */
export function didCursorWrapOrStay(
  beforeUri: string | undefined,
  beforeLine: number | undefined,
  afterUri: string | undefined,
  afterLine: number | undefined,
  dir: 1 | -1,
): boolean {
  if (
    !beforeUri ||
    !afterUri ||
    beforeUri !== afterUri ||
    beforeLine === undefined ||
    afterLine === undefined
  ) {
    return false;
  }
  return dir > 0 ? afterLine <= beforeLine : afterLine >= beforeLine;
}
