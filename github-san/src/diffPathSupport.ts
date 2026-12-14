import * as path from 'path';

export const GIT_REV_SCHEME = 'github-san-rev';

export interface GitRevUriParams {
  readonly repoRoot: string;
  readonly relPath: string;
  readonly rev: string;
}

/**
 * Builds the `path` and `query` components for a virtual `github-san-rev` URI
 * whose `fsPath` equals the actual repository file path rather than a `/tmp` file.
 */
export function buildGitRevUriParts(
  repoRoot: string,
  relPath: string,
  rev: string,
): { readonly scheme: string; readonly path: string; readonly query: string } {
  const absPath = path.join(repoRoot, ...relPath.split('/'));
  return {
    scheme: GIT_REV_SCHEME,
    path: absPath,
    query: encodeURIComponent(JSON.stringify({ repoRoot, relPath, rev })),
  };
}

export function parseGitRevQuery(query: string): GitRevUriParams | null {
  if (!query) {
    return null;
  }
  try {
    const raw = JSON.parse(decodeURIComponent(query)) as Partial<GitRevUriParams>;
    if (
      typeof raw.repoRoot === 'string' &&
      raw.repoRoot &&
      typeof raw.relPath === 'string' &&
      raw.relPath &&
      typeof raw.rev === 'string' &&
      raw.rev
    ) {
      return { repoRoot: raw.repoRoot, relPath: raw.relPath, rev: raw.rev };
    }
  } catch {
    // Ignore malformed query strings.
  }
  return null;
}

/**
 * Maps a temporary diff/history file path back to the real repository source path
 * when registered in `tempToSourceMap`, otherwise returns `fsPath` unchanged.
 */
export function resolveDiffSourcePath(
  fsPath: string,
  tempToSourceMap: ReadonlyMap<string, string>,
): string {
  const resolved = path.resolve(fsPath);
  return tempToSourceMap.get(resolved) ?? tempToSourceMap.get(fsPath) ?? fsPath;
}
