import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  extendMarkdownItForHugo,
  extractHugoDocumentLinks,
  listGalleryImages,
  MarkdownItBlockRule,
  MarkdownItLike,
  MarkdownItTokenLike,
  parseTomlFrontmatter,
  renderTomlFrontmatterHtml,
  resolveHugoMarkdownRef,
  rewriteHtmlHugoRefs,
  toPreviewRelativeHref,
} from '../hugoPreviewSupport';

function makeToken(type: string, attrs: Record<string, string> = {}, content = ''): MarkdownItTokenLike {
  const map = new Map<string, string>(Object.entries(attrs));
  return {
    type,
    content,
    attrGet: (k: string) => map.get(k) ?? null,
    attrSet: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

test('resolveHugoMarkdownRef resolves Hugo root-relative, relative, section, and cross-site refs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-hugo-preview-'));
  try {
    const org = path.join(root, 'vishvAsa');
    const siteA = path.join(org, 'purANam_vaiShNavam');
    const curDir = path.join(siteA, 'content', 'history', 'mahiSha-pura-maNDalam', 'champakA_sampige', 'tenkalaification');
    const curDoc = path.join(curDir, '_index.md');
    const curImg = path.join(curDir, 'images', '2024-06_tenkalai.jpg');
    const curImgIndex = path.join(curDir, 'images', '_index.md');
    const parentImg = path.join(siteA, 'content', 'history', 'mahiSha-pura-maNDalam', 'champakA_sampige', 'images', '2008-05.jpg');
    const articleMd = path.join(siteA, 'content', 'history', 'mahiSha-pura-maNDalam', 'champakA_sampige', 'articles', '2021-11_kshethradanam.md');
    const siblingPage = path.join(siteA, 'content', 'history', 'mahiSha-pura-maNDalam', 'champakA_sampige', 'intros.md');
    const staticAsset = path.join(siteA, 'static', 'css', 'custom.css');

    const siteB = path.join(org, 'rAmAnujIyam');
    const siteBPage = path.join(siteB, 'content', 'tattvam', 'foo.md');
    const siteBStatic = path.join(siteB, 'static', 'tattvam', 'bar.md');

    const rootSite = path.join(org, 'vishvAsa.github.io');
    const rootSitePage = path.join(rootSite, 'content', 'conversations', 'YT', 'video.md');
    const rootSiteImg = path.join(rootSite, 'content', 'conversations', 'YT', 'shot.png');

    for (const f of [curDoc, curImg, curImgIndex, parentImg, articleMd, siblingPage, staticAsset, siteBPage, siteBStatic, rootSitePage, rootSiteImg]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '', 'utf8');
    }
    fs.writeFileSync(path.join(siteA, 'config.toml'), 'baseURL = "https://vishvAsa.github.io/purANam_vaiShNavam/"\n', 'utf8');
    fs.writeFileSync(path.join(siteB, 'config.toml'), 'baseURL = "https://vishvAsa.github.io/rAmAnujIyam/"\n', 'utf8');
    fs.writeFileSync(path.join(rootSite, 'config.toml'), 'baseURL = "https://vishvAsa.github.io/"\n', 'utf8');

    // 1. Root-relative image under content/
    const imgRef = resolveHugoMarkdownRef('/purANam_vaiShNavam/history/mahiSha-pura-maNDalam/champakA_sampige/tenkalaification/images/2024-06_tenkalai.jpg', curDoc);
    assert.equal(imgRef?.fsPath, curImg);

    // 2. Root-relative link to parent images/ file
    const pImgRef = resolveHugoMarkdownRef('/purANam_vaiShNavam/history/mahiSha-pura-maNDalam/champakA_sampige/images/2008-05.jpg', curDoc);
    assert.equal(pImgRef?.fsPath, parentImg);

    // 3. Relative folder link (`images`) -> `images/_index.md`
    const relFolderRef = resolveHugoMarkdownRef('images', curDoc);
    assert.equal(relFolderRef?.fsPath, curImgIndex);
    assert.equal(toPreviewRelativeHref(curDoc, relFolderRef!), 'images/_index.md');

    // 4. Relative Hugo page link with trailing slash (`../articles/2021-11_kshethradanam/`)
    const relArticleRef = resolveHugoMarkdownRef('../articles/2021-11_kshethradanam/#sec1', curDoc);
    assert.equal(relArticleRef?.fsPath, articleMd);
    assert.equal(toPreviewRelativeHref(curDoc, relArticleRef!), '../articles/2021-11_kshethradanam.md#sec1');

    // 5. Pretty-URL relative link from regular page (`intros.md` -> `../articles/2021-11_kshethradanam/`)
    const prettyRef = resolveHugoMarkdownRef('../articles/2021-11_kshethradanam/', siblingPage);
    assert.equal(prettyRef?.fsPath, articleMd);

    // 6. Cross-repo Hugo links (content page and static .md)
    assert.equal(resolveHugoMarkdownRef('/rAmAnujIyam/tattvam/foo', curDoc)?.fsPath, siteBPage);
    assert.equal(resolveHugoMarkdownRef('/rAmAnujIyam/tattvam/bar.md', curDoc)?.fsPath, siteBStatic);

    // 7. Root-hosted site (`vishvAsa.github.io`) without repo prefix
    assert.equal(resolveHugoMarkdownRef('/conversations/YT/video', rootSitePage)?.fsPath, rootSitePage);
    assert.equal(resolveHugoMarkdownRef('/conversations/YT/shot.png', rootSitePage)?.fsPath, rootSiteImg);

    // 8. Static asset under siteA
    assert.equal(resolveHugoMarkdownRef('/purANam_vaiShNavam/css/custom.css', curDoc)?.fsPath, staticAsset);

    // 9. External URLs and anchors are left untouched (null)
    assert.equal(resolveHugoMarkdownRef('https://example.com/a.jpg', curDoc), null);
    assert.equal(resolveHugoMarkdownRef('#heading', curDoc), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extendMarkdownItForHugo rewrites images, links, raw HTML refs, and gallery shortcodes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-hugo-mdit-'));
  try {
    const site = path.join(root, 'vishvAsa', 'purANam_vaiShNavam');
    const secDir = path.join(site, 'content', 'history', 'sample');
    const docPath = path.join(secDir, '_index.md');
    const imgPath = path.join(secDir, 'images', 'photo.jpg');
    const imgIndex = path.join(secDir, 'images', '_index.md');
    fs.mkdirSync(path.dirname(imgPath), { recursive: true });
    fs.writeFileSync(docPath, '', 'utf8');
    fs.writeFileSync(imgPath, '', 'utf8');
    fs.writeFileSync(imgIndex, '', 'utf8');
    fs.writeFileSync(path.join(site, 'config.toml'), 'baseURL = "https://vishvAsa.github.io/purANam_vaiShNavam/"\n', 'utf8');

    const md: MarkdownItLike = {
      utils: {
        escapeHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      },
      renderer: {
        rules: {
          image: (tokens, idx) => `<img src="${tokens[idx].attrGet('src')}" data-src="${tokens[idx].attrGet('data-src') ?? ''}">`,
          link_open: (tokens, idx) => `<a href="${tokens[idx].attrGet('href')}" data-href="${tokens[idx].attrGet('data-href') ?? ''}">`,
          html_block: (tokens, idx) => tokens[idx].content,
          html_inline: (tokens, idx) => tokens[idx].content,
          text: (tokens, idx) => tokens[idx].content,
        },
      },
    };

    extendMarkdownItForHugo(md, (fsPath) => `vscode-webview://host${fsPath}`);
    const env = { currentDocument: { fsPath: docPath }, resourceProvider: {} };
    const self = { renderToken: () => '' };

    // Simulate VS Code's outer wrapper setting data-src before calling plugin image rule.
    const imgTok = makeToken('image', {
      src: 'vscode-webview://host/purANam_vaiShNavam/history/sample/images/photo.jpg',
      'data-src': '/purANam_vaiShNavam/history/sample/images/photo.jpg',
    });
    const renderedImg = md.renderer.rules.image!([imgTok], 0, {}, env, self);
    assert.equal(renderedImg, `<img src="vscode-webview://host${imgPath}" data-src="/purANam_vaiShNavam/history/sample/images/photo.jpg">`);

    // Simulate link_open rule rewriting `images` -> `images/_index.md`.
    const linkTok = makeToken('link_open', { href: 'images', 'data-href': 'images' });
    const renderedLink = md.renderer.rules.link_open!([linkTok], 0, {}, env, self);
    assert.equal(renderedLink, '<a href="images/_index.md" data-href="images/_index.md">');

    // Simulate raw HTML <img> and <a> rewriting.
    const htmlTok = makeToken('html_block', {}, '<p><a href="/purANam_vaiShNavam/history/sample/images/photo.jpg"><img src="/purANam_vaiShNavam/history/sample/images/photo.jpg"></a></p>');
    const renderedHtml = md.renderer.rules.html_block!([htmlTok], 0, {}, env, self);
    assert.match(renderedHtml, new RegExp(`src="vscode-webview://host${imgPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(renderedHtml, /href="images\/photo\.jpg"/);
    assert.match(renderedHtml, /data-href="images\/photo\.jpg"/);

    // Simulate {{< gallery dir="." >}} inside images/_index.md.
    assert.deepEqual(listGalleryImages(path.dirname(imgPath)), [imgPath]);
    const galTok = makeToken('text', {}, '{{< gallery dir="." figureClass="thumbnail">}}');
    const galHtml = md.renderer.rules.text!([galTok], 0, {}, { currentDocument: { fsPath: imgIndex }, resourceProvider: {} }, self);
    assert.match(galHtml, /class="hugo-gallery"/);
    assert.match(galHtml, /href="photo\.jpg"/);
    assert.match(galHtml, new RegExp(`src="vscode-webview://host${imgPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

    // Verify rewriteHtmlHugoRefs keeps external links untouched.
    const ext = rewriteHtmlHugoRefs('<a href="https://instagram.com/p/1">x</a>', docPath, {}, (p) => p);
    assert.equal(ext, '<a href="https://instagram.com/p/1">x</a>');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('package.json contributes markdown.markdownItPlugins for Hugo preview resolution', () => {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(pkg.contributes?.['markdown.markdownItPlugins'], true);
});

const SAMPLE_LOCAL_HUGO_PAGE =
  '/home/vvasuki/gitland/vishvAsa/purANam_vaiShNavam/content/history/mahiSha-pura-maNDalam/champakA_sampige/tenkalaification/_index.md';

test(
  'real tenkalaification/_index.md links and images all resolve locally',
  { skip: !fs.existsSync(SAMPLE_LOCAL_HUGO_PAGE) },
  () => {
    const mdText = fs.readFileSync(SAMPLE_LOCAL_HUGO_PAGE, 'utf8');
    const refs = [...mdText.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (/^https?:\/\//.test(ref)) continue;
      const resolved = resolveHugoMarkdownRef(ref, SAMPLE_LOCAL_HUGO_PAGE);
      assert.ok(resolved, `expected Hugo ref to resolve: ${ref}`);
      assert.ok(fs.existsSync(resolved.fsPath), `expected target file to exist: ${resolved.fsPath}`);
    }
  },
);

test('parseTomlFrontmatter and renderTomlFrontmatterHtml handle Hugo +++ metadata across table, codeBlock, and hide modes', () => {
  const toml = [
    'title = "+तेङ्कलैकरणम्"',
    'unicode_script = "devanagari"',
    'draft = false',
    'weight = 10',
    '# inline comment',
    'tags = [',
    '  "a",',
    '  "b",',
    ']',
    '[params]',
    'author = "vishvAsa"',
  ].join('\n');

  const entries = parseTomlFrontmatter(toml);
  assert.deepEqual(entries, [
    ['title', '+तेङ्कलैकरणम्'],
    ['unicode_script', 'devanagari'],
    ['draft', false],
    ['weight', 10],
    ['tags', ['a', 'b']],
    ['params.author', 'vishvAsa'],
  ]);

  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const tableHtml = renderTomlFrontmatterHtml(toml, 'table', esc, undefined, 'data-line="0"');
  assert.match(tableHtml, /^<table class="frontmatter" title="Frontmatter" data-line="0"><tbody>/);
  assert.match(tableHtml, /<th>title<\/th><td>\+तेङ्कलैकरणम्<\/td>/);
  assert.match(tableHtml, /<th>tags<\/th><td><ul><li>a<\/li><li>b<\/li><\/ul><\/td>/);
  assert.match(tableHtml, /<th>params\.author<\/th><td>vishvAsa<\/td>/);

  const codeHtml = renderTomlFrontmatterHtml(toml, 'codeBlock', esc);
  assert.match(codeHtml, /^<pre class="frontmatter hljs" title="Frontmatter"><code class="language-toml">/);

  assert.equal(renderTomlFrontmatterHtml(toml, 'hide', esc), '');
});

test('extendMarkdownItForHugo registers toml_frontmatter block rule for +++ blocks at line 0', () => {
  let registeredRule: MarkdownItBlockRule | null = null;
  let mode: 'table' | 'codeBlock' | 'hide' = 'table';
  const md: MarkdownItLike = {
    block: {
      ruler: {
        before: (_before, name, fn) => {
          assert.equal(name, 'toml_frontmatter');
          registeredRule = fn;
        },
      },
    },
    renderer: { rules: {} },
  };
  extendMarkdownItForHugo(md, (p) => p, () => mode);
  assert.ok(registeredRule, 'expected toml_frontmatter block rule');
  const rule = registeredRule as MarkdownItBlockRule;

  const src = '+++\ntitle = "+तेङ्कलैकरणम्"\n+++\n\nBody\n';
  const bMarks = [0, 4, 28, 32, 33, 38];
  const eMarks = [3, 27, 31, 32, 37, 38];
  const tShift = [0, 0, 0, 0, 0, 0];
  const pushed: MarkdownItTokenLike[] = [];
  const state = {
    src,
    bMarks,
    eMarks,
    tShift,
    line: 0,
    push: (type: string) => {
      const tok = makeToken(type);
      pushed.push(tok);
      return tok;
    },
  };

  assert.equal(rule(state, 1, 5, false), false);
  assert.equal(rule(state, 0, 5, false), true);
  assert.equal(state.line, 3);
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0].map, [0, 3]);
  assert.equal(pushed[0].meta?.content, 'title = "+तेङ्कलैकरणम्"');

  const rendered = md.renderer.rules.toml_frontmatter!(pushed, 0, {}, undefined, { renderToken: () => '' });
  assert.match(rendered, /<table class="frontmatter"/);
  assert.match(rendered, /<th>title<\/th><td>\+तेङ्कलैकरणम्<\/td>/);

  mode = 'hide';
  assert.equal(md.renderer.rules.toml_frontmatter!(pushed, 0, {}, undefined, { renderToken: () => '' }), '');
});

test('extractHugoDocumentLinks resolves pretty-URL relative links, root-relative Hugo paths, and js_include urls for Ctrl+Click', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-hugo-doclinks-'));
  try {
    const site = path.join(root, 'vishvAsa', 'rahaShTippanyaH');
    const sourceDoc = path.join(site, 'content', 'janaH', 'xetrashaH', 'whatsapp.md');
    const targetDoc = path.join(site, 'content', 'janaH', 'suvarNaprastha-laxmInArAyaNaH.md');
    const incStatic = path.join(site, 'static', 'janaH', 'note.md');
    for (const f of [sourceDoc, targetDoc, incStatic]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '', 'utf8');
    }
    fs.writeFileSync(path.join(site, 'config.toml'), 'baseURL = "https://agnirahas.bitbucket.io/"\n', 'utf8');

    const lines = [
      '- [सुवर्णप्रस्थ-लक्ष्मीनारायणः](../../suvarNaprastha-laxmInArAyaNaH/) — note',
      '<div class="js_include" url="/rahaShTippanyaH/janaH/note.md"> </div>',
      '```markdown',
      '[ignored](../../suvarNaprastha-laxmInArAyaNaH/)',
      '```',
      '[ext](https://example.com)',
    ];
    const hits = extractHugoDocumentLinks(lines, sourceDoc);
    assert.equal(hits.length, 2);
    assert.equal(hits[0].line, 0);
    assert.equal(hits[0].rawUrl, '../../suvarNaprastha-laxmInArAyaNaH/');
    assert.equal(
      lines[0].slice(hits[0].startCol, hits[0].endCol),
      '../../suvarNaprastha-laxmInArAyaNaH/',
    );
    assert.equal(hits[0].resolved.fsPath, targetDoc);

    assert.equal(hits[1].line, 1);
    assert.equal(hits[1].rawUrl, '/rahaShTippanyaH/janaH/note.md');
    assert.equal(hits[1].resolved.fsPath, incStatic);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const SAMPLE_WHATSAPP_PAGE =
  '/home/vvasuki/gitland/vishvAsa/rahaShTippanyaH/content/janaH/xetrashaH/whatsapp.md';

test(
  'real whatsapp.md Ctrl+Click link to ../../suvarNaprastha-laxmInArAyaNaH/ resolves locally',
  { skip: !fs.existsSync(SAMPLE_WHATSAPP_PAGE) },
  () => {
    const lines = fs.readFileSync(SAMPLE_WHATSAPP_PAGE, 'utf8').split(/\r?\n/);
    const hits = extractHugoDocumentLinks(lines, SAMPLE_WHATSAPP_PAGE);
    const hit = hits.find((h) => h.rawUrl === '../../suvarNaprastha-laxmInArAyaNaH/');
    assert.ok(hit, 'expected ../../suvarNaprastha-laxmInArAyaNaH/ link to be extracted');
    assert.equal(
      hit.resolved.fsPath,
      '/home/vvasuki/gitland/vishvAsa/rahaShTippanyaH/content/janaH/suvarNaprastha-laxmInArAyaNaH.md',
    );
  },
);
