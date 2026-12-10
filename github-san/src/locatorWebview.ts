/**
 * Pure (VS Code API-free) building blocks for the Explorer "Locate" view: an
 * inline filter box over workspace files with first-match Enter navigation.
 * Kept free of `vscode` imports so it stays unit-testable under plain node.
 */

export interface LocatorRow {
  readonly fsPath: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: 'file' | 'dir';
}

/**
 * Escapes user text so it matches literally inside a `**…**` glob include
 * pattern (used with `workspace.findFiles`).
 */
export function escapeGlobLiteral(value: string): string {
  return value.replace(/([\\*?\[\]{},!+@()|])/g, '\\$&');
}

function toSlashes(fsPath: string): string {
  return fsPath.replace(/\\/g, '/');
}

function longestRoot(fsPath: string, roots: readonly string[]): string {
  const slashed = toSlashes(fsPath);
  let best = '';
  for (const rawRoot of roots) {
    const root = toSlashes(rawRoot).replace(/\/+$/, '');
    if ((slashed === root || slashed.startsWith(`${root}/`)) && root.length > best.length) {
      best = rawRoot;
    }
  }
  return best;
}

/** Workspace-relative path, or null when outside every workspace root. */
function relativeToRoots(fsPath: string, workspaceRoots: readonly string[]): string | null {
  const best = longestRoot(fsPath, workspaceRoots);
  if (!best) {
    return null;
  }
  return toSlashes(fsPath).slice(toSlashes(best).replace(/\/+$/, '').length).replace(/^\/+/, '');
}

/** Containing-directory text for a workspace-relative path (`a/b/c` -> `a/b`). */
function parentDetail(rel: string): string {
  return rel.split('/').slice(0, -1).join('/') || '.';
}

/**
 * Shapes absolute file paths into display rows: the file name plus its
 * workspace-relative directory. Paths outside every workspace root fall back
 * to showing their containing directory.
 */
export function shapeLocatorRows(
  absPaths: readonly string[],
  workspaceRoots: readonly string[],
): LocatorRow[] {
  const roots = workspaceRoots.map((root) => toSlashes(root));
  return absPaths.map((raw) => {
    const label = toSlashes(raw).split('/').pop() ?? raw;
    const rel = relativeToRoots(raw, workspaceRoots);
    const detail = rel === null ? toSlashes(raw).split('/').slice(0, -1).join('/') || '.' : parentDetail(rel);
    return { fsPath: raw, label, detail, kind: 'file' as const };
  });
}

/**
 * Derives distinct directory matches from a probe for files under
 * query-named directories: every ancestor directory (of every probed file)
 * whose own name contains the query. Files that merely match by file name
 * contribute nothing — their non-matching parents are filtered out. Sorted
 * shallow-first, then by name.
 */
export function deriveDirRows(
  probedFilePaths: readonly string[],
  query: string,
  workspaceRoots: readonly string[],
): LocatorRow[] {
  const needle = query.toLowerCase();
  const seen = new Set<string>();
  const rows: Array<LocatorRow & { depth: number }> = [];
  for (const raw of probedFilePaths) {
    const sep = raw.includes('\\') ? '\\' : '/';
    const parts = raw.split(/[\\/]/);
    for (let end = parts.length - 1; end >= 2; end--) {
      const base = parts[end - 1];
      if (!base || !base.toLowerCase().includes(needle)) {
        continue;
      }
      const dirPath = parts.slice(0, end).join(sep) || sep;
      if (seen.has(dirPath)) {
        continue;
      }
      seen.add(dirPath);
      const rel = relativeToRoots(dirPath, workspaceRoots);
      const detail = rel === null ? toSlashes(dirPath).split('/').slice(0, -1).join('/') || '.' : parentDetail(rel);
      rows.push({ fsPath: dirPath, label: base + '/', detail, kind: 'dir', depth: end });
    }
  }
  rows.sort((a, b) => (a.depth - b.depth) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return rows.map(({ fsPath, label, detail, kind }) => ({ fsPath, label, detail, kind }));
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const LOCATOR_CSS = [
  'body { padding: 0 8px 8px 8px; }',
  '#q { width: 100%; box-sizing: border-box; margin-top: 8px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; padding: 4px 6px; font-size: 13px; }',
  '#q:focus { outline: 1px solid var(--vscode-focusBorder); }',
  '#hint { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 8px 2px; }',
  '.row { display: flex; gap: 6px; align-items: baseline; padding: 2px 4px; border-radius: 3px; cursor: pointer; }',
  '.row:hover { background: var(--vscode-list-hoverBackground); }',
  '.row .lbl { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.row .meta { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 12px; }',
  '.row.dir .lbl { font-weight: 600; }',
  '.file { font-family: var(--vscode-editor-font-family); }',
].join('\n');

function pageShell(nonce: string, cspSource: string, body: string, script: string): string {
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">` +
    `<style>${LOCATOR_CSS}</style></head><body>${body}` +
    `<script nonce="${nonce}">${script}</script></body></html>`
  );
}

const RUN_CMD = 'function runCmd(c,a){vscode.postMessage({cmd:"runCommand",command:c,args:a||[]});}';

export function locatorViewHtml(nonce: string, cspSource: string): string {
  const body =
    '<input id="q" type="text" placeholder="Type to locate a file or folder — Enter jumps to the first match" autocomplete="off" spellcheck="false">' +
    '<div id="rows"></div>';
  const script =
    'const vscode=acquireVsCodeApi();' +
    'let ROWS=[];' +
    'function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}' +
    'function render(hint){' +
    'const box=document.getElementById("rows");' +
    'if(!ROWS.length){box.innerHTML="<div id=\\"hint\\">"+esc(hint||"Type to locate a file or folder — Enter jumps to the first match, clicking a file opens a preview.")+"</div>";return;}' +
    'let h="";' +
    'for(const r of ROWS){const dir=r.kind==="dir";h+="<div class=\\"row file"+(dir?" dir":"")+"\\" data-fs=\\""+esc(r.fsPath)+"\\" data-kind=\\""+esc(r.kind||"file")+"\\" title=\\""+esc((dir?"Folder ":"")+r.fsPath)+"\\"><span class=\\"lbl\\">"+esc(r.label)+"</span><span class=\\"meta\\">"+esc(r.detail)+"</span></div>";}' +
    'box.innerHTML=h;}' +
    'render();' +
    'const q=document.getElementById("q");' +
    'q.addEventListener("input",()=>{vscode.postMessage({cmd:"search",value:q.value});});' +
    'q.addEventListener("keydown",ev=>' +
    '{if(ev.key==="Enter"){const first=ROWS[0];if(first){vscode.postMessage({cmd:"open",fsPath:first.fsPath,kind:first.kind||"file",first:true});}}' +
    'else if(ev.key==="Escape"){q.value="";vscode.postMessage({cmd:"search",value:""});}});' +
    'document.getElementById("rows").addEventListener("click",ev=>' +
    '{const row=ev.target.closest("[data-fs]");if(!row)return;vscode.postMessage({cmd:"open",fsPath:row.getAttribute("data-fs"),kind:row.getAttribute("data-kind")||"file"});});' +
    'window.addEventListener("message",ev=>{const m=ev.data||{};' +
    'if(m.cmd==="data"){ROWS=m.rows||[];render(m.hint);}' +
    'else if(m.cmd==="focusFilter"){q.focus();q.select();}});' +
    RUN_CMD;
  return pageShell(nonce, cspSource, body, script);
}
