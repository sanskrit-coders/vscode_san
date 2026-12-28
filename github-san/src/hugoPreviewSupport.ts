import * as fs from 'fs';
import * as path from 'path';
import {
  extractBasePathname,
  findHugoSiteRootAndBaseUrl,
  isDirectorySafe,
  isFileSafe,
} from './gitHubUrlResolver';

export interface ResolvedHugoRef {
  readonly fsPath: string;
  readonly query: string;
  readonly fragment: string;
}

export interface MarkdownItTokenLike {
  readonly type: string;
  content: string;
  block?: boolean;
  hidden?: boolean;
  markup?: string;
  map?: [number, number] | null;
  meta?: Record<string, unknown>;
  attrGet(name: string): string | null;
  attrSet(name: string, value: string): void;
}

export interface MarkdownItBlockStateLike {
  readonly src: string;
  readonly bMarks: number[];
  readonly eMarks: number[];
  readonly tShift: number[];
  line: number;
  push(type: string, tag: string, nesting: number): MarkdownItTokenLike;
}

export type MarkdownItBlockRule = (
  state: MarkdownItBlockStateLike,
  startLine: number,
  endLine: number,
  silent: boolean,
) => boolean;

export type FrontMatterRenderMode = 'table' | 'codeBlock' | 'hide';

export interface MarkdownItEnvLike {
  readonly currentDocument?: { readonly fsPath?: string; toString?: () => string };
  readonly resourceProvider?: unknown;
}

export type MarkdownItRenderRule = (
  tokens: MarkdownItTokenLike[],
  idx: number,
  options: unknown,
  env: MarkdownItEnvLike | undefined,
  self: { renderToken(tokens: MarkdownItTokenLike[], idx: number, options: unknown): string },
) => string;

export interface MarkdownItLike {
  readonly utils?: { escapeHtml?: (text: string) => string };
  readonly block?: {
    readonly ruler?: {
      before(
        beforeName: string,
        ruleName: string,
        fn: MarkdownItBlockRule,
        options?: { alt?: string[] },
      ): void;
    };
  };
  readonly renderer: {
    readonly rules: Record<string, MarkdownItRenderRule | undefined>;
  };
}

export type WebviewUriMapper = (fsPath: string, resourceProvider: unknown) => string;
export type FrontMatterModeResolver = (currentDocument: MarkdownItEnvLike['currentDocument']) => FrontMatterRenderMode;

const SCHEME_OR_ANCHOR_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|#)/;
const GALLERY_RE = /\{\{<\s*gallery\b([^>]*)>\}\}/g;
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.avif', '.bmp']);

function safeDecodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function splitUrlParts(rawRef: string): { pathPart: string; query: string; fragment: string } {
  let rest = rawRef.trim();
  let fragment = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    fragment = rest.slice(hashIdx);
    rest = rest.slice(0, hashIdx);
  }
  let query = '';
  const qIdx = rest.indexOf('?');
  if (qIdx >= 0) {
    query = rest.slice(qIdx);
    rest = rest.slice(0, qIdx);
  }
  return { pathPart: safeDecodePath(rest), query, fragment };
}

function resolveCandidateFile(basePath: string, preferStatic = false): string | null {
  if (isFileSafe(basePath)) {
    return basePath;
  }
  const trimmed = basePath.replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  if (isFileSafe(trimmed)) {
    return trimmed;
  }
  if (!preferStatic && !trimmed.toLowerCase().endsWith('.md')) {
    for (const cand of [`${trimmed}.md`, path.join(trimmed, '_index.md'), path.join(trimmed, 'index.md')]) {
      if (isFileSafe(cand)) {
        return cand;
      }
    }
  }
  return null;
}

function resolveInHugoSite(siteRoot: string, rawRel: string): string | null {
  const cleanRel = rawRel.replace(/^\/+|\/+$/g, '');
  if (!cleanRel) {
    for (const rootPage of [
      path.join(siteRoot, 'content', '_index.md'),
      path.join(siteRoot, 'content', 'index.md'),
      path.join(siteRoot, '_index.md'),
      path.join(siteRoot, 'index.md'),
    ]) {
      if (isFileSafe(rootPage)) {
        return rootPage;
      }
    }
    return null;
  }

  const relSegments = cleanRel.split('/').filter(Boolean);
  if (relSegments.some((s) => s === '..')) {
    return null;
  }
  const relOs = path.join(...relSegments);

  if (relSegments[0] === 'content' || relSegments[0] === 'static') {
    const hit = resolveCandidateFile(path.join(siteRoot, relOs), relSegments[0] === 'static');
    if (hit) {
      return hit;
    }
  }

  const lower = cleanRel.toLowerCase();
  if (lower.endsWith('.md')) {
    for (const cand of [
      path.join(siteRoot, 'static', relOs),
      path.join(siteRoot, 'content', relOs),
      path.join(siteRoot, relOs),
    ]) {
      if (isFileSafe(cand)) {
        return cand;
      }
    }
    return null;
  }

  const ext = path.extname(relSegments[relSegments.length - 1]);
  if (ext) {
    for (const cand of [
      path.join(siteRoot, 'content', relOs),
      path.join(siteRoot, 'static', relOs),
      path.join(siteRoot, relOs),
    ]) {
      if (isFileSafe(cand)) {
        return cand;
      }
    }
    return null;
  }

  for (const base of [path.join(siteRoot, 'content', relOs), path.join(siteRoot, relOs)]) {
    const hit = resolveCandidateFile(base, false);
    if (hit) {
      return hit;
    }
  }
  const staticExact = path.join(siteRoot, 'static', relOs);
  return isFileSafe(staticExact) ? staticExact : null;
}

function findOrgBaseDir(currentFilePath: string, siteRoot: string | null): string[] {
  const dirs: string[] = [];
  const pushUnique = (d: string): void => {
    const abs = path.resolve(d);
    if (isDirectorySafe(abs) && !dirs.includes(abs)) {
      dirs.push(abs);
    }
  };
  if (siteRoot) {
    pushUnique(path.dirname(siteRoot));
    pushUnique(path.dirname(path.dirname(siteRoot)));
  }
  let cur = path.dirname(path.resolve(currentFilePath));
  for (let i = 0; i < 8; i++) {
    const base = path.basename(cur);
    if (base === 'content' || base === 'static') {
      pushUnique(path.dirname(path.dirname(cur)));
    }
    if (base === 'vishvAsa' || base === 'sanskrit-coders' || base === 'sanskrit') {
      pushUnique(cur);
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return dirs;
}

function inferSiteRootFromContentOrStatic(currentFilePath: string): string | null {
  let cur = path.dirname(path.resolve(currentFilePath));
  while (true) {
    const base = path.basename(cur);
    if (base === 'content' || base === 'static') {
      return path.dirname(cur);
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return null;
}

/**
 * Resolves a Markdown link or image target written in Hugo conventions
 * (`/<site>/...`, `/...` on root sites, `images`, `../articles/slug/`)
 * to its real local filesystem path.
 */
export function resolveHugoMarkdownRef(rawRef: string, currentFilePath: string): ResolvedHugoRef | null {
  if (!rawRef || !currentFilePath) {
    return null;
  }
  const trimmedRaw = rawRef.trim();
  if (!trimmedRaw || SCHEME_OR_ANCHOR_RE.test(trimmedRaw)) {
    return null;
  }

  const { pathPart, query, fragment } = splitUrlParts(trimmedRaw);
  if (!pathPart) {
    return null;
  }

  const resolvedDoc = path.resolve(currentFilePath);
  const discovered = findHugoSiteRootAndBaseUrl(resolvedDoc);
  const siteRoot = discovered?.siteRoot ?? inferSiteRootFromContentOrStatic(resolvedDoc);

  if (pathPart.startsWith('/')) {
    const noLead = pathPart.replace(/^\/+/, '');
    const slash = noLead.indexOf('/');
    const firstSeg = slash >= 0 ? noLead.slice(0, slash) : noLead;
    const rest = slash >= 0 ? noLead.slice(slash + 1) : '';

    if (firstSeg) {
      if (discovered) {
        const baseSegs = extractBasePathname(discovered.baseUrl).split('/').filter(Boolean);
        if (baseSegs.length === 1 && baseSegs[0] === firstSeg) {
          const hit = resolveInHugoSite(discovered.siteRoot, rest);
          if (hit) {
            return { fsPath: hit, query, fragment };
          }
        }
      }
      for (const orgDir of findOrgBaseDir(resolvedDoc, siteRoot)) {
        const targetSite = path.join(orgDir, firstSeg);
        if (isDirectorySafe(targetSite)) {
          const hit = resolveInHugoSite(targetSite, rest);
          if (hit) {
            return { fsPath: hit, query, fragment };
          }
        }
      }
    }

    if (siteRoot) {
      const hit = resolveInHugoSite(siteRoot, noLead);
      if (hit) {
        return { fsPath: hit, query, fragment };
      }
    }
    return null;
  }

  const curDir = path.dirname(resolvedDoc);
  const curBase = path.basename(resolvedDoc).toLowerCase();
  const baseDirs = [curDir];
  if (curBase !== '_index.md' && curBase !== 'index.md') {
    baseDirs.push(path.join(curDir, path.basename(resolvedDoc, path.extname(resolvedDoc))));
  }
  for (const baseDir of baseDirs) {
    const candidate = path.resolve(baseDir, pathPart);
    const hit = resolveCandidateFile(candidate, false);
    if (hit) {
      return { fsPath: hit, query, fragment };
    }
  }
  return null;
}

/**
 * Formats a resolved local file as a relative path from `currentFilePath`
 * (without a `file:` scheme, so VS Code Markdown Preview intercepts clicks
 * via `openLink` and opens Markdown targets in preview / images in tabs).
 */
export function toPreviewRelativeHref(currentFilePath: string, resolved: ResolvedHugoRef): string {
  const rel = path.relative(path.dirname(path.resolve(currentFilePath)), resolved.fsPath).split(path.sep).join('/');
  const base = rel || path.basename(resolved.fsPath);
  return `${base}${resolved.query}${resolved.fragment}`;
}

export function listGalleryImages(dirPath: string): string[] {
  if (!isDirectorySafe(dirPath)) {
    return [];
  }
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isFile() && IMAGE_EXTS.has(path.extname(d.name).toLowerCase()))
      .map((d) => path.join(dirPath, d.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function defaultEscapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseShortcodeAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(attrs);
  if (!m) {
    return null;
  }
  return m[1] ?? m[2] ?? m[3] ?? null;
}

function renderGalleryHtml(
  attrs: string,
  currentFilePath: string,
  resourceProvider: unknown,
  toWebviewUri: WebviewUriMapper,
  escapeHtml: (s: string) => string,
): string | null {
  const dirAttr = parseShortcodeAttr(attrs, 'dir') ?? '.';
  let galleryDir: string;
  if (dirAttr.startsWith('/')) {
    const resolved = resolveHugoMarkdownRef(dirAttr, currentFilePath);
    galleryDir = resolved ? path.dirname(resolved.fsPath) : '';
  } else {
    galleryDir = path.resolve(path.dirname(currentFilePath), dirAttr);
  }
  if (!galleryDir || !isDirectorySafe(galleryDir)) {
    return null;
  }
  const imgs = listGalleryImages(galleryDir);
  if (imgs.length === 0) {
    return null;
  }
  const itemsHtml = imgs
    .map((imgPath) => {
      const name = path.basename(imgPath);
      const href = toPreviewRelativeHref(currentFilePath, { fsPath: imgPath, query: '', fragment: '' });
      const src = toWebviewUri(imgPath, resourceProvider);
      return (
        `<a href="${escapeHtml(href)}" data-href="${escapeHtml(href)}" title="${escapeHtml(name)}" ` +
        `style="display:inline-flex;flex-direction:column;align-items:center;gap:4px;text-decoration:none;border:1px solid rgba(128,128,128,0.3);border-radius:6px;padding:6px;max-width:240px;">` +
        `<img src="${escapeHtml(src)}" alt="${escapeHtml(name)}" style="max-height:180px;max-width:220px;object-fit:contain;border-radius:4px;" />` +
        `<span style="font-size:11px;word-break:break-all;text-align:center;">${escapeHtml(name)}</span>` +
        `</a>`
      );
    })
    .join('');
  return `<div class="hugo-gallery" style="display:flex;flex-wrap:wrap;gap:10px;margin:8px 0;">${itemsHtml}</div>`;
}

export function rewriteHtmlHugoRefs(
  html: string,
  currentFilePath: string,
  resourceProvider: unknown,
  toWebviewUri: WebviewUriMapper,
): string {
  let out = html.replace(
    /(<img\b[^>]*?\bsrc=)(['"])([^'"]+)\2([^>]*>)/gi,
    (full, pre, quote, rawSrc, post) => {
      const resolved = resolveHugoMarkdownRef(rawSrc, currentFilePath);
      if (!resolved) {
        return full;
      }
      const mapped = toWebviewUri(resolved.fsPath, resourceProvider);
      return `${pre}${quote}${mapped}${quote}${post}`;
    },
  );
  out = out.replace(
    /(<a\b[^>]*?)(\bhref=)(['"])([^'"]+)\3([^>]*>)/gi,
    (full, before, attr, quote, rawHref, after) => {
      const resolved = resolveHugoMarkdownRef(rawHref, currentFilePath);
      if (!resolved) {
        return full;
      }
      const relHref = toPreviewRelativeHref(currentFilePath, resolved);
      const hasDataHref = /\bdata-href=/i.test(before) || /\bdata-href=/i.test(after);
      const dataAttr = hasDataHref ? '' : ` data-href=${quote}${relHref}${quote}`;
      return `${before}${attr}${quote}${relHref}${quote}${dataAttr}${after}`;
    },
  );
  return out;
}

export type TomlEntryValue = string | number | boolean | TomlEntryValue[] | Record<string, unknown>;

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
    } else if (!inSingle && !inDouble && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevelCommas(raw: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
    } else if (!inSingle && !inDouble) {
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function unquoteTomlKey(rawKey: string): string {
  const k = rawKey.trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return k.slice(1, -1);
  }
  return k;
}

function parseTomlValue(rawVal: string): TomlEntryValue {
  const s = rawVal.trim();
  if ((s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) || (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6)) {
    return s.slice(3, -3).replace(/^\r?\n/, '');
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map((item) => parseTomlValue(item));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    for (const part of splitTopLevelCommas(inner)) {
      const eq = findTopLevelEquals(part);
      if (eq > 0) {
        const k = unquoteTomlKey(part.slice(0, eq));
        obj[k] = parseTomlValue(part.slice(eq + 1));
      }
    }
    return obj;
  }
  return s;
}

function findTopLevelEquals(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inDouble && ch === '=') return i;
  }
  return -1;
}

function isBalancedTomlValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('"""') && !trimmed.slice(3).includes('"""')) return false;
  if (trimmed.startsWith("'''") && !trimmed.slice(3).includes("'''")) return false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inDouble) {
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') bracketDepth -= 1;
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth -= 1;
    }
  }
  return !inSingle && !inDouble && bracketDepth <= 0 && braceDepth <= 0;
}

/**
 * Parses Hugo TOML frontmatter (`+++ ... +++` body) into ordered `[key, value]` entries.
 */
export function parseTomlFrontmatter(content: string): Array<[string, TomlEntryValue]> {
  const lines = content.split(/\r?\n/);
  const entries: Array<[string, TomlEntryValue]> = [];
  let sectionPrefix = '';

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripTomlComment(lines[i]).trim();
    if (!stripped) {
      continue;
    }
    if (stripped.startsWith('[[') && stripped.endsWith(']]')) {
      sectionPrefix = stripped.slice(2, -2).trim();
      continue;
    }
    if (stripped.startsWith('[') && stripped.endsWith(']')) {
      sectionPrefix = stripped.slice(1, -1).trim();
      continue;
    }
    const eq = findTopLevelEquals(stripped);
    if (eq <= 0) {
      continue;
    }
    const rawKey = unquoteTomlKey(stripped.slice(0, eq));
    const key = sectionPrefix ? `${sectionPrefix}.${rawKey}` : rawKey;
    let valBuf = stripped.slice(eq + 1).trim();
    while (!isBalancedTomlValue(valBuf) && i + 1 < lines.length) {
      i += 1;
      const nextLine = stripTomlComment(lines[i]).trim();
      if (nextLine) {
        valBuf = `${valBuf}\n${nextLine}`;
      }
    }
    entries.push([key, parseTomlValue(valBuf)]);
  }
  return entries;
}

function renderTomlValueHtml(value: TomlEntryValue, escapeHtml: (s: string) => string): string {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '';
    }
    return `<ul>${value.map((v) => `<li>${renderTomlValueHtml(v, escapeHtml)}</li>`).join('')}</ul>`;
  }
  if (value && typeof value === 'object') {
    return `<code>${escapeHtml(JSON.stringify(value))}</code>`;
  }
  return escapeHtml(String(value));
}

export function renderTomlFrontmatterHtml(
  content: string,
  mode: FrontMatterRenderMode,
  escapeHtml: (s: string) => string,
  highlight?: (code: string, lang: string, attrs: string) => string,
  lineAttr = '',
): string {
  if (mode === 'hide') {
    return '';
  }
  const attrSuffix = lineAttr ? ` ${lineAttr}` : '';
  if (mode === 'codeBlock') {
    let highlighted: string | undefined;
    if (typeof highlight === 'function') {
      try {
        highlighted = highlight(content, 'toml', '') || undefined;
      } catch {
        highlighted = undefined;
      }
    }
    if (highlighted && highlighted.startsWith('<pre')) {
      return `${highlighted.replace(/^<pre\b/, `<pre title="Frontmatter"${attrSuffix}`)}\n`;
    }
    const codeHtml = highlighted ?? escapeHtml(content);
    return `<pre class="frontmatter hljs" title="Frontmatter"${attrSuffix}><code class="language-toml">${codeHtml}</code></pre>\n`;
  }
  const entries = parseTomlFrontmatter(content);
  if (entries.length === 0) {
    return '';
  }
  const rowsHtml = entries
    .map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${renderTomlValueHtml(v, escapeHtml)}</td></tr>`)
    .join('');
  return `<table class="frontmatter" title="Frontmatter"${attrSuffix}><tbody>${rowsHtml}</tbody></table>\n`;
}

export function extendMarkdownItForHugo(
  md: MarkdownItLike,
  toWebviewUri: WebviewUriMapper,
  getFrontMatterMode?: FrontMatterModeResolver,
): MarkdownItLike {
  const escapeHtml = md.utils?.escapeHtml ?? defaultEscapeHtml;
  const rules = md.renderer.rules;

  if (md.block?.ruler?.before) {
    md.block.ruler.before(
      'fence',
      'toml_frontmatter',
      (state, startLine, endLine, silent) => {
        if (startLine !== 0 || state.tShift[startLine] !== 0) {
          return false;
        }
        const openLine = state.src.slice(state.bMarks[startLine], state.eMarks[startLine]).replace(/\s+$/, '');
        if (openLine !== '+++') {
          return false;
        }
        let closeLine = -1;
        for (let line = startLine + 1; line < endLine; line++) {
          if (state.tShift[line] !== 0) {
            continue;
          }
          const lineText = state.src.slice(state.bMarks[line], state.eMarks[line]).replace(/\s+$/, '');
          if (lineText === '+++') {
            closeLine = line;
            break;
          }
        }
        if (closeLine < 0) {
          return false;
        }
        if (silent) {
          return true;
        }
        const contentStart = state.bMarks[startLine + 1];
        const contentEnd = state.bMarks[closeLine];
        const content = state.src.slice(contentStart, contentEnd).replace(/\r?\n$/, '');
        const token = state.push('toml_frontmatter', '', 0);
        token.block = true;
        token.hidden = false;
        token.markup = '+++';
        token.map = [startLine, closeLine + 1];
        token.meta = { content };
        state.line = closeLine + 1;
        return true;
      },
      { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
    );
  }

  rules.toml_frontmatter = (tokens, idx, options, env) => {
    const token = tokens[idx];
    const content = typeof token?.meta?.content === 'string' ? token.meta.content : '';
    const mode = getFrontMatterMode ? getFrontMatterMode(env?.currentDocument) : 'table';
    const hl = (options as { highlight?: (code: string, lang: string, attrs: string) => string } | undefined)?.highlight;
    const lineAttr = token?.map ? `data-line="${token.map[0]}"` : '';
    return renderTomlFrontmatterHtml(content, mode, escapeHtml, hl, lineAttr);
  };

  const origImage = rules.image;
  rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const currentPath = env?.currentDocument?.fsPath;
    if (token && currentPath) {
      const rawSrc = token.attrGet('data-src') || token.attrGet('src');
      if (rawSrc) {
        const resolved = resolveHugoMarkdownRef(rawSrc, currentPath);
        if (resolved) {
          const mapped = toWebviewUri(resolved.fsPath, env?.resourceProvider);
          token.attrSet('src', mapped);
          token.attrSet('data-src', rawSrc);
        }
      }
    }
    return origImage ? origImage(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  };

  const origLinkOpen = rules.link_open;
  rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const currentPath = env?.currentDocument?.fsPath;
    if (token && currentPath) {
      const rawHref = token.attrGet('href') || token.attrGet('data-href');
      if (rawHref) {
        const resolved = resolveHugoMarkdownRef(rawHref, currentPath);
        if (resolved) {
          const relHref = toPreviewRelativeHref(currentPath, resolved);
          token.attrSet('href', relHref);
          token.attrSet('data-href', relHref);
        }
      }
    }
    return origLinkOpen ? origLinkOpen(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  };

  for (const ruleName of ['html_block', 'html_inline'] as const) {
    const origHtml = rules[ruleName];
    rules[ruleName] = (tokens, idx, options, env, self) => {
      const rendered = origHtml ? origHtml(tokens, idx, options, env, self) : tokens[idx]?.content ?? '';
      const currentPath = env?.currentDocument?.fsPath;
      if (!currentPath || (!rendered.includes('<img') && !rendered.includes('<a'))) {
        return rendered;
      }
      return rewriteHtmlHugoRefs(rendered, currentPath, env?.resourceProvider, toWebviewUri);
    };
  }

  const origText = rules.text;
  rules.text = (tokens, idx, options, env, self) => {
    const content = tokens[idx]?.content ?? '';
    const currentPath = env?.currentDocument?.fsPath;
    if (currentPath && content.includes('{{<') && /\{\{<\s*gallery\b/i.test(content)) {
      let out = '';
      let last = 0;
      let matched = false;
      GALLERY_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = GALLERY_RE.exec(content)) !== null) {
        const galleryHtml = renderGalleryHtml(m[1], currentPath, env?.resourceProvider, toWebviewUri, escapeHtml);
        if (galleryHtml) {
          matched = true;
          out += escapeHtml(content.slice(last, m.index));
          out += galleryHtml;
          last = m.index + m[0].length;
        }
      }
      if (matched) {
        out += escapeHtml(content.slice(last));
        return out;
      }
    }
    return origText ? origText(tokens, idx, options, env, self) : escapeHtml(content);
  };

  return md;
}

export interface HugoDocumentLinkHit {
  readonly line: number;
  readonly startCol: number;
  readonly endCol: number;
  readonly rawUrl: string;
  readonly resolved: ResolvedHugoRef;
}

function scanMarkdownInlineTargets(lineText: string): Array<{ startCol: number; endCol: number; rawUrl: string }> {
  const hits: Array<{ startCol: number; endCol: number; rawUrl: string }> = [];
  for (let i = 0; i < lineText.length - 1; i++) {
    if (lineText[i] === '\\') {
      i += 1;
      continue;
    }
    if (lineText[i] !== ']' || lineText[i + 1] !== '(') {
      continue;
    }
    let pos = i + 2;
    while (pos < lineText.length && (lineText[pos] === ' ' || lineText[pos] === '\t')) {
      pos += 1;
    }
    if (pos >= lineText.length) {
      continue;
    }
    let urlStart = pos;
    let urlEnd = pos;
    if (lineText[pos] === '<') {
      urlStart = pos + 1;
      const closeAngle = lineText.indexOf('>', urlStart);
      if (closeAngle < 0) {
        continue;
      }
      urlEnd = closeAngle;
      const closeParen = lineText.indexOf(')', closeAngle + 1);
      if (closeParen < 0) {
        continue;
      }
      i = closeParen;
    } else {
      let depth = 0;
      let p = pos;
      let closed = false;
      while (p < lineText.length) {
        const ch = lineText[p];
        if (ch === '\\') {
          p += 2;
          continue;
        }
        if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          if (depth === 0) {
            urlEnd = p;
            closed = true;
            i = p;
            break;
          }
          depth -= 1;
        } else if (ch === ' ' || ch === '\t') {
          urlEnd = p;
          closed = lineText.indexOf(')', p) >= 0;
          if (closed) {
            i = lineText.indexOf(')', p);
          }
          break;
        }
        p += 1;
      }
      if (!closed) {
        continue;
      }
    }
    if (urlEnd > urlStart) {
      hits.push({ startCol: urlStart, endCol: urlEnd, rawUrl: lineText.slice(urlStart, urlEnd) });
    }
  }
  return hits;
}

/**
 * Extracts Hugo-resolvable link and image ranges from Markdown lines so
 * `Ctrl+Click` in the VS Code editor jumps directly to the Hugo target file.
 */
export function extractHugoDocumentLinks(
  lines: readonly string[],
  currentFilePath: string,
): HugoDocumentLinkHit[] {
  const results: HugoDocumentLinkHit[] = [];
  let inFence: string | null = null;
  const htmlAttrRe = /<(?:a|img|div)\b[^>]*?\b(?:href|src|url)=(['"])([^'"]+)\1/gi;
  const refDefRe = /^\s*\[[^\]]+\]:\s*<?([^\s>]+)>?/;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!inFence) {
        inFence = markerChar;
      } else if (inFence === markerChar) {
        inFence = null;
      }
      continue;
    }
    if (inFence) {
      continue;
    }

    for (const hit of scanMarkdownInlineTargets(line)) {
      const resolved = resolveHugoMarkdownRef(hit.rawUrl, currentFilePath);
      if (resolved) {
        results.push({ line: lineIdx, ...hit, resolved });
      }
    }

    const refMatch = refDefRe.exec(line);
    if (refMatch && refMatch[1]) {
      const rawUrl = refMatch[1];
      const startCol = line.indexOf(rawUrl, refMatch.index);
      if (startCol >= 0) {
        const resolved = resolveHugoMarkdownRef(rawUrl, currentFilePath);
        if (resolved) {
          results.push({ line: lineIdx, startCol, endCol: startCol + rawUrl.length, rawUrl, resolved });
        }
      }
    }

    htmlAttrRe.lastIndex = 0;
    let hm: RegExpExecArray | null;
    while ((hm = htmlAttrRe.exec(line)) !== null) {
      const tag = hm[0];
      if (tag.toLowerCase().startsWith('<div') && !/\bjs_include\b/i.test(tag)) {
        continue;
      }
      const rawUrl = hm[2];
      const quote = hm[1];
      const attrOffset = tag.lastIndexOf(`${quote}${rawUrl}${quote}`);
      if (attrOffset < 0) {
        continue;
      }
      const startCol = hm.index + attrOffset + 1;
      const resolved = resolveHugoMarkdownRef(rawUrl, currentFilePath);
      if (resolved) {
        results.push({ line: lineIdx, startCol, endCol: startCol + rawUrl.length, rawUrl, resolved });
      }
    }
  }

  return results;
}
