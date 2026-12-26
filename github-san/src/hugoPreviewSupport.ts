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
  attrGet(name: string): string | null;
  attrSet(name: string, value: string): void;
}

export interface MarkdownItEnvLike {
  readonly currentDocument?: { readonly fsPath?: string };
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
  readonly renderer: {
    readonly rules: Record<string, MarkdownItRenderRule | undefined>;
  };
}

export type WebviewUriMapper = (fsPath: string, resourceProvider: unknown) => string;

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

export function extendMarkdownItForHugo(md: MarkdownItLike, toWebviewUri: WebviewUriMapper): MarkdownItLike {
  const escapeHtml = md.utils?.escapeHtml ?? defaultEscapeHtml;
  const rules = md.renderer.rules;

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
