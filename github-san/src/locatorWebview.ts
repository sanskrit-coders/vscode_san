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

/**
 * Like {@link escapeGlobLiteral}, but every ASCII letter becomes a
 * character class (`a` -> `[aA]`) so the probe matches any casing.
 * `workspace.findFiles` glob matching is case-sensitive, so plain probes
 * never recall differently-cased paths (e.g. `ahindra` missing `ahIndra/`).
 */
export function escapeGlobInsensitiveLiteral(value: string): string {
  let out = '';
  for (const ch of value) {
    out += /^[a-zA-Z]$/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : escapeGlobLiteral(ch);
  }
  return out;
}

export function toSlashes(fsPath: string): string {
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
export function relativeToRoots(fsPath: string, workspaceRoots: readonly string[]): string | null {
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
  options: { caseSensitive?: boolean } = {},
): LocatorRow[] {
  const caseSensitive = options.caseSensitive === true;
  const rawNeedle = query.replace(/\/+$/, '').replace(/\\/g, '/');
  const needle = caseSensitive ? rawNeedle : rawNeedle.toLowerCase();
  // A multi-segment query is a path: match it against the directory's
  // relative path, since no single segment can contain it. Single words keep
  // precise basename matching (no subtree noise).
  const pathMode = needle.includes('/');
  const seen = new Set<string>();
  const rows: Array<LocatorRow & { depth: number }> = [];
  for (const raw of probedFilePaths) {
    for (const { dirPath, base, depth } of ancestorDirs(raw)) {
      if (seen.has(dirPath)) {
        continue;
      }
      let hit: boolean;
      if (pathMode) {
        const rel = relativeToRoots(dirPath, workspaceRoots);
        const haystack = rel ?? toSlashes(dirPath);
        hit = (caseSensitive ? haystack : haystack.toLowerCase()).includes(needle);
      } else {
        hit = (caseSensitive ? base : base.toLowerCase()).includes(needle);
      }
      if (!hit) {
        continue;
      }
      seen.add(dirPath);
      rows.push({ fsPath: dirPath, label: base + '/', detail: dirDetail(dirPath, workspaceRoots), kind: 'dir', depth });
    }
  }
  return sortDirRows(rows);
}

/**
 * Whether a path satisfies a literal Locate query over its
 * workspace-relative path (falling back to the absolute slashed path outside
 * every root). Used to enforce the Match Case toggle after glob probes,
 * whose case behavior is not relied upon here.
 */
export function matchesLiteralQuery(
  fsPath: string,
  workspaceRoots: readonly string[],
  query: string,
  caseSensitive: boolean,
): boolean {
  const rel = relativeToRoots(fsPath, workspaceRoots);
  const haystack = rel ?? toSlashes(fsPath);
  return caseSensitive
    ? haystack.includes(query)
    : haystack.toLowerCase().includes(query.toLowerCase());
}

/**
 * Directory counterpart of regex file matching: keeps ancestor directories
 * (of every probed file) whose workspace-relative path matches. The global
 * flag is ignored so repeated tests stay stateless.
 */
export function deriveDirRowsForRegex(
  probedFilePaths: readonly string[],
  re: RegExp,
  workspaceRoots: readonly string[],
): LocatorRow[] {
  const seen = new Set<string>();
  const rows: Array<LocatorRow & { depth: number }> = [];
  for (const raw of probedFilePaths) {
    for (const { dirPath, base, depth } of ancestorDirs(raw)) {
      if (seen.has(dirPath)) {
        continue;
      }
      const rel = relativeToRoots(dirPath, workspaceRoots);
      re.lastIndex = 0;
      if (!re.test(rel ?? toSlashes(dirPath))) {
        continue;
      }
      seen.add(dirPath);
      rows.push({ fsPath: dirPath, label: base + '/', detail: dirDetail(dirPath, workspaceRoots), kind: 'dir', depth });
    }
  }
  return sortDirRows(rows);
}

export interface RegexQuery {
  readonly source: string;
  readonly flags: string;
}

/**
 * Combines VS Code `files.exclude` / `search.exclude` objects into a single
 * `findFiles` exclude glob. Only entries explicitly set to `true` qualify;
 * `false` and conditional `{when}` entries are left out (the latter need
 * per-file context clauses the search box cannot evaluate). Returns
 * `undefined` when nothing is enabled so core defaults keep applying.
 */
export function combineExcludePatterns(
  excludeObjects: ReadonlyArray<Record<string, unknown> | undefined | null>,
): string | undefined {
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const obj of excludeObjects) {
    if (!obj || typeof obj !== 'object') {
      continue;
    }
    for (const [pattern, value] of Object.entries(obj)) {
      const trimmed = pattern.trim();
      if (value === true && trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        patterns.push(trimmed);
      }
    }
  }
  if (patterns.length === 0) {
    return undefined;
  }
  if (patterns.length === 1) {
    return patterns[0];
  }
  return `{${patterns.join(',')}}`;
}export function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses space-separated terms in a plain Locate query into a sequence regex
 * (`notes Atreya` -> `notes.*Atreya`) so all paths containing those terms in
 * order match. Returns null for single-token queries.
 */
export function parseSequenceRegexQuery(query: string): RegexQuery | null {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    return null;
  }
  return {
    source: tokens.map(escapeRegexLiteral).join('.*'),
    flags: '',
  };
}

/**
 * Indexed glob probes for space-separated sequence queries (`t1 t2 ...`):
 * combines ordered cross-segment/same-segment probes with per-token probes
 * so large workspaces stay within `findFiles` caps.
 */
export function sequenceProbePatterns(query: string, caseInsensitive = false): string[] {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    return regexProbePatterns(query, caseInsensitive);
  }
  const patterns: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    if (!seen.has(p)) {
      seen.add(p);
      patterns.push(p);
    }
  };
  const escaped = tokens.map((token) => (caseInsensitive ? escapeGlobInsensitiveLiteral(token) : escapeGlobLiteral(token)));
  add(`**/*${escaped.join('*')}*`);
  const first = escaped[0];
  const last = escaped[escaped.length - 1];
  add(`**/*${first}*/**/*${last}*`);
  add(`**/*${first}*/**/*${last}*/**`);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].length >= 2) {
      add(`**/*${escaped[i]}*`);
      add(`**/*${escaped[i]}*/**`);
    }
  }
  return patterns;
}

const SLASH_REGEX = /^\/(.*)\/([a-z]*)$/;
const VALID_REGEX_FLAGS = /^[dgimsuvy]*$/;

/**
 * Parses slash-delimited inline regex syntax (`/pattern/` or `/pattern/flags`).
 * Returns null for plain text (including path-like input such as `/tmp/x`,
 * whose trailing part is not a valid flag sequence).
 */
export function parseRegexQuery(value: string): RegexQuery | null {
  const m = SLASH_REGEX.exec(value);
  if (!m || !m[1] || !VALID_REGEX_FLAGS.test(m[2])) {
    return null;
  }
  return { source: m[1], flags: m[2] };
}

/**
 * All literal runs in a regex source, in order: backslash escapes collapse to
 * the escaped character, metacharacters break the run, anything else
 * (including path separators) extends it.
 */
export function literalChunks(source: string): string[] {
  const chunks: string[] = [];
  let cur = '';
  const flush = (): void => {
    if (cur) {
      chunks.push(cur);
      cur = '';
    }
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length) {
      cur += source[i + 1];
      i++;
      continue;
    }
    if ('.*+?^${}()|[]'.includes(ch)) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  return chunks;
}

/**
 * Indexed glob probes for a regex source: a file-name probe plus a
 * directory-contents probe per usable literal chunk (2+ chars, deduplicated),
 * falling back to a whole-workspace listing when there is nothing indexable.
 * Matches are still decided by the regex itself afterwards; every probe is
 * only a recall-bounded candidate source.
 */
export function regexProbePatterns(source: string, caseInsensitive = false): string[] {
  const seen = new Set<string>();
  const chunks: string[] = [];
  for (const chunk of literalChunks(source)) {
    if (chunk.length >= 2 && !seen.has(chunk)) {
      seen.add(chunk);
      chunks.push(chunk);
    }
  }
  if (chunks.length === 0) {
    return ['**/*'];
  }
  const patterns: string[] = [];
  for (const chunk of chunks) {
    const literal = caseInsensitive ? escapeGlobInsensitiveLiteral(chunk) : escapeGlobLiteral(chunk);
    patterns.push(`**/*${literal}*`, `**/${literal}*/**`);
  }
  return patterns;
}

interface AncestorDir {
  readonly dirPath: string;
  readonly base: string;
  readonly depth: number;
}

/** Innermost-first ancestor directories of a file path, separator-preserving. */
function ancestorDirs(raw: string): AncestorDir[] {
  const sep = raw.includes('\\') ? '\\' : '/';
  const parts = raw.split(/[\\/]/);
  const out: AncestorDir[] = [];
  for (let end = parts.length - 1; end >= 2; end--) {
    const base = parts[end - 1];
    if (!base) {
      continue;
    }
    out.push({ dirPath: parts.slice(0, end).join(sep) || sep, base, depth: end });
  }
  return out;
}

function dirDetail(dirPath: string, workspaceRoots: readonly string[]): string {
  const rel = relativeToRoots(dirPath, workspaceRoots);
  return rel === null ? toSlashes(dirPath).split('/').slice(0, -1).join('/') || '.' : parentDetail(rel);
}

function sortDirRows(rows: Array<LocatorRow & { depth: number }>): LocatorRow[] {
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
  'html, body { height: 100% !important; max-height: 100% !important; margin: 0; padding: 0; overflow: hidden !important; }',
  'body { display: flex; flex-direction: column; box-sizing: border-box; padding: 0 !important; }',
  '#bar { flex: 0 0 auto; position: sticky; top: 0; z-index: 10; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); display: flex; gap: 4px; padding: 8px 8px 4px 8px; align-items: center; }',
  '#rows { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0 8px 8px 8px; position: relative; }',
  '#q { flex: 1 1 auto; min-width: 0; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; padding: 4px 6px; font-size: 13px; }',
  '#q:focus { outline: 1px solid var(--vscode-focusBorder); }',
  '#rx, #cs { flex: 0 0 auto; background: transparent; color: var(--vscode-descriptionForeground); border: 1px solid transparent; border-radius: 2px; padding: 3px 7px; font-size: 12px; cursor: pointer; }',
  '#rx:hover, #cs:hover { background: var(--vscode-toolbar-hoverBackground); }',
  '#rx.on, #cs.on { color: var(--vscode-input-foreground); border-color: var(--vscode-focusBorder); background: var(--vscode-toolbar-hoverBackground); }',
  '#hint { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 8px 2px; }',
  '.row { display: flex; gap: 6px; align-items: baseline; padding: 2px 4px; border-radius: 3px; cursor: pointer; }',
  '.row:hover { background: var(--vscode-list-hoverBackground); }',
  '.row.selected, .row.selected:hover { background: var(--vscode-list-activeSelectionBackground, var(--vscode-list-inactiveSelectionBackground)); color: var(--vscode-list-activeSelectionForeground, inherit); }',
  '.row.selected .meta { color: var(--vscode-list-activeSelectionForeground, var(--vscode-descriptionForeground)); }',
  '.row .lbl { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.row .meta { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 12px; }',
  '.row.dir .lbl { font-weight: 600; }',
  '.file { font-family: var(--vscode-editor-font-family); }',
  '#tip { display: none; position: fixed; left: 8px; right: 8px; z-index: 30; pointer-events: none; padding: 4px 8px; border-radius: 4px; font-size: 12px; font-family: var(--vscode-editor-font-family); word-break: break-all; background: var(--vscode-editorHoverWidget-background, var(--vscode-menu-background, #252526)); color: var(--vscode-editorHoverWidget-foreground, var(--vscode-menu-foreground, #cccccc)); border: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-widget-border, #454545)); box-shadow: 0 2px 8px rgba(0, 0, 0, .35); }',
].join('\n');

const WHEEL_ZOOM_JS = '(function(){let Z=1;function apply(n){Z=Math.min(3,Math.max(0.5,Math.round(n*10)/10));if(document.documentElement&&document.documentElement.style){document.documentElement.style.zoom=String(Z);}}window.addEventListener("wheel",ev=>{if(!ev||!(ev.ctrlKey||ev.metaKey)||!ev.deltaY)return;if(typeof ev.preventDefault==="function")ev.preventDefault();apply(Z+(ev.deltaY<0?0.1:-0.1));},{passive:false,capture:true});window.addEventListener("keydown",ev=>{if(ev&&(ev.ctrlKey||ev.metaKey)&&!ev.altKey&&!ev.shiftKey&&ev.key==="0"){if(typeof ev.preventDefault==="function")ev.preventDefault();apply(1);}},{capture:true});})();';

function pageShell(nonce: string, cspSource: string, body: string, script: string): string {
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">` +
    `<style>${LOCATOR_CSS}</style></head><body>${body}` +
    `<script nonce="${nonce}">${WHEEL_ZOOM_JS}${script}</script></body></html>`
  );
}

const RUN_CMD = 'function runCmd(c,a){vscode.postMessage({cmd:"runCommand",command:c,args:a||[]});}';

export function locatorViewHtml(nonce: string, cspSource: string): string {
  const body =
    '<div id="bar"><input id="q" type="text" placeholder="Type to locate — space-separated terms match in sequence, /re/flags for regex" autocomplete="off" spellcheck="false">' +
    '<button id="cs" title="Match case (Alt+C)">Aa</button>' +
    '<button id="rx" title="Use regular expression">.*</button></div>' +
    '<div id="rows"></div>' +
    '<div id="tip" role="tooltip"></div>';
  const script =
    'const vscode=acquireVsCodeApi();' +
    'let ROWS=[];let SEL=-1;' +
    'function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}' +
    'function tipText(r){return (r.kind==="dir"?"Folder: ":"")+r.fsPath;}' +
    'function positionTip(rowEl){' +
    'const tip=document.getElementById("tip");const box=document.getElementById("rows");' +
    'if(!tip||!tip.style||SEL<0||!ROWS[SEL])return;' +
    'if(rowEl&&typeof rowEl.getBoundingClientRect==="function"&&box&&typeof box.getBoundingClientRect==="function"){' +
    'const rr=rowEl.getBoundingClientRect();const br=box.getBoundingClientRect();' +
    'if(rr.bottom<br.top||rr.top>br.bottom){tip.style.display="none";return;}' +
    'tip.style.display="block";' +
    'const th=tip.offsetHeight||26;const vh=window.innerHeight||400;' +
    'const top=(rr.bottom+2+th<=vh)?(rr.bottom+2):Math.max(br.top,rr.top-th-2);' +
    'tip.style.top=top+"px";' +
    '}else{tip.style.display="block";}}' +
    'function updateSelectionUi(){' +
    'const box=document.getElementById("rows");const tip=document.getElementById("tip");' +
    'if(box&&typeof box.querySelectorAll==="function"){' +
    'for(const el of box.querySelectorAll(".row[data-idx]")){' +
    'if(el.classList&&typeof el.classList.toggle==="function"){' +
    'el.classList.toggle("selected",Number(el.getAttribute("data-idx"))===SEL);}}}' +
    'if(q&&typeof q.setAttribute==="function"){q.setAttribute("aria-activedescendant",SEL>=0?("row_"+SEL):"");}' +
    'if(!tip||!tip.style)return;' +
    'if(SEL<0||!ROWS[SEL]){tip.style.display="none";tip.textContent="";return;}' +
    'tip.textContent=tipText(ROWS[SEL]);' +
    'const rowEl=document.getElementById("row_"+SEL);' +
    'if(rowEl&&typeof rowEl.scrollIntoView==="function"){rowEl.scrollIntoView({block:"nearest"});}' +
    'positionTip(rowEl);}' +
    'function setSelected(idx){' +
    'if(!ROWS.length){SEL=-1;}' +
    'else if(idx<0){SEL=-1;}' +
    'else if(idx>=ROWS.length){SEL=ROWS.length-1;}' +
    'else{SEL=idx;}' +
    'updateSelectionUi();}' +
    'function moveSelection(delta){' +
    'if(!ROWS.length)return;' +
    'if(SEL<0){setSelected(delta>0?0:ROWS.length-1);return;}' +
    'setSelected(SEL+delta);}' +
    'function render(hint){' +
    'const box=document.getElementById("rows");' +
    'box.scrollTop=0;' +
    'SEL=-1;' +
    'if(!ROWS.length){box.innerHTML="<div id=\\"hint\\">"+esc(hint||"Type to locate a file or folder — space-separated terms match in sequence (e.g. notes Atreya), Enter jumps to the first match, clicking opens a preview. Use /pattern/ or /pattern/flags for regex.")+"</div>";updateSelectionUi();return;}' +
    'let h="";' +
    'for(let i=0;i<ROWS.length;i++){const r=ROWS[i];const dir=r.kind==="dir";h+="<div id=\\"row_"+i+"\\" class=\\"row file"+(dir?" dir":"")+"\\" data-idx=\\""+i+"\\" data-fs=\\""+esc(r.fsPath)+"\\" data-kind=\\""+esc(r.kind||"file")+"\\" title=\\""+esc((dir?"Folder ":"")+r.fsPath)+"\\"><span class=\\"lbl\\">"+esc(r.label)+"</span><span class=\\"meta\\">"+esc(r.detail)+"</span></div>";}' +
    'box.innerHTML=h;updateSelectionUi();}' +
    'const q=document.getElementById("q");' +
    'const rx=document.getElementById("rx");' +
    'const cs=document.getElementById("cs");' +
    'let ISRE=false;' +
    'let CS=false;' +
    'render();' +
    'function sendSearch(){vscode.postMessage({cmd:"search",value:q.value,regex:ISRE,caseSensitive:CS});}' +
    'q.addEventListener("input",sendSearch);' +
    'rx.addEventListener("click",()=>{ISRE=!ISRE;rx.classList.toggle("on",ISRE);sendSearch();q.focus();});' +
    'cs.addEventListener("click",()=>{CS=!CS;cs.classList.toggle("on",CS);sendSearch();q.focus();});' +
    'q.addEventListener("keydown",ev=>' +
    '{if(ev.key==="ArrowDown"){if(typeof ev.preventDefault==="function")ev.preventDefault();moveSelection(1);}' +
    'else if(ev.key==="ArrowUp"){if(typeof ev.preventDefault==="function")ev.preventDefault();moveSelection(-1);}' +
    'else if(ev.key==="Enter"){const target=(SEL>=0&&ROWS[SEL])?ROWS[SEL]:ROWS[0];if(target){vscode.postMessage({cmd:"open",fsPath:target.fsPath,kind:target.kind||"file",first:SEL<=0});}}' +
    'else if(ev.altKey&&(ev.key==="c"||ev.key==="C")){if(typeof ev.preventDefault==="function")ev.preventDefault();CS=!CS;cs.classList.toggle("on",CS);sendSearch();}' +
    'else if(ev.key==="Escape"){q.value="";setSelected(-1);sendSearch();}});' +
    'document.getElementById("rows").addEventListener("click",ev=>' +
    '{const row=ev.target.closest("[data-fs]");if(!row)return;const idx=Number(row.getAttribute("data-idx"));if(!Number.isNaN(idx))setSelected(idx);vscode.postMessage({cmd:"open",fsPath:row.getAttribute("data-fs"),kind:row.getAttribute("data-kind")||"file"});});' +
    'document.getElementById("rows").addEventListener("scroll",()=>{if(SEL>=0)positionTip(document.getElementById("row_"+SEL));});' +
    'window.addEventListener("message",ev=>{const m=ev.data||{};' +
    'if(m.cmd==="data"){ROWS=m.rows||[];render(m.hint);}' +
    'else if(m.cmd==="focusFilter"){q.focus();q.select();}});' +
    RUN_CMD;
  return pageShell(nonce, cspSource, body, script);
}
