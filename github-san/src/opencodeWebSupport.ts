import { ChildProcess, execFileSync, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

export interface OpencodeBinaryOptions {
  readonly configPath?: string;
  readonly envOverride?: string;
  readonly pathEnv?: string;
  readonly userHome?: string | null;
  readonly extraCandidates?: readonly string[];
}

export interface RunningOpencodeServer {
  readonly origin: string;
  readonly password: string;
  readonly child: ChildProcess;
  readonly proxyServer?: http.Server;
  readonly fontSizeRef?: { current?: () => number | undefined };
}

export interface OpencodeModelEntry {
  readonly providerID: string;
  readonly modelID: string;
  readonly visibility?: string;
}

export interface OpencodeModelStore {
  readonly user: readonly OpencodeModelEntry[];
  readonly recent: readonly OpencodeModelEntry[];
  readonly favorite: readonly OpencodeModelEntry[];
  readonly variant: Readonly<Record<string, string>>;
}

export interface ReadModelPreferencesOptions {
  readonly userHome?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly draftsDbPath?: string;
  readonly cliModelPath?: string;
}

export interface EnsureServerOptions {
  readonly executable: string;
  readonly startupTimeoutMs?: number;
  readonly onProgress?: (message: string) => void;
  readonly isCancelled?: () => boolean;
  readonly getFontSize?: () => number | undefined;
}

export const OPENCODE_BASE_FONT_SIZE = 14;

const LISTENING_PATTERN = /server listening on (https?:\/\/\S+)/;
const PASSWORD_PATTERN = /server password (\S+)/;
const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const PROBE_TIMEOUT_MS = 1500;

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  if (process.platform === 'win32') {
    return true;
  }
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function expandUserHome(value: string, userHome: string | null): string {
  if (userHome && (value === '~' || value.startsWith('~/') || value.startsWith('~\\'))) {
    const remainder = value.length <= 2 ? '' : value.slice(2);
    return remainder ? path.join(userHome, remainder) : userHome;
  }
  return path.resolve(value);
}

/**
 * Resolves the `opencode` CLI binary from an explicit setting, `OPENCODE_BIN`,
 * `PATH`, or well-known install locations.
 */
export function resolveOpencodeBinary(options: OpencodeBinaryOptions = {}): string | null {
  const userHome = options.userHome !== undefined ? options.userHome : os.homedir() || null;
  const explicit = options.configPath?.trim() || options.envOverride?.trim() || '';
  if (explicit) {
    const resolved = expandUserHome(explicit, userHome);
    if (isExecutableFile(resolved)) {
      return path.resolve(resolved);
    }
    const inside = path.join(resolved, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    if (isExecutableFile(inside)) {
      return path.resolve(inside);
    }
  }

  const binaryName = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : process.env.PATH;
  if (pathEnv) {
    for (const entry of pathEnv.split(path.delimiter)) {
      if (!entry.trim()) {
        continue;
      }
      const candidate = path.join(expandUserHome(entry.trim(), userHome), binaryName);
      if (isExecutableFile(candidate)) {
        return path.resolve(candidate);
      }
    }
  }

  const candidates: string[] = [];
  if (userHome) {
    candidates.push(
      path.join(userHome, '.opencode', 'bin', binaryName),
      path.join(userHome, '.local', 'bin', binaryName),
    );
  }
  for (const extra of options.extraCandidates ?? []) {
    candidates.push(expandUserHome(extra, userHome));
  }
  candidates.push('/opt/ai/opencode/bin/opencode');
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

/** Picks a free loopback TCP port. */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** Extracts the listening URL and server password from `opencode serve` output. */
export function parseServeBanner(output: string | null | undefined): {
  url: string | null;
  password: string | null;
} {
  if (!output) {
    return { url: null, password: null };
  }
  const urlMatch = LISTENING_PATTERN.exec(output);
  const pwMatch = PASSWORD_PATTERN.exec(output);
  return {
    url: urlMatch ? urlMatch[1].replace(/[),.;:]+$/, '') : null,
    password: pwMatch ? pwMatch[1].trim() : null,
  };
}

/** Base64 `opencode:<password>` token the web UI accepts as `?auth_token=`. */
export function authTokenFor(password: string): string {
  return Buffer.from(`opencode:${password}`, 'utf8').toString('base64');
}

export function basicAuthHeader(password: string): string {
  return `Basic ${authTokenFor(password)}`;
}

/** URL-safe unpadded base64 of the server origin; the web UI's server key. */
export function serverKeyForOrigin(origin: string): string {
  return Buffer.from(origin, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Deep link opening a session in the web UI, with auth baked into the URL. */
export function sessionWebUrl(origin: string, password: string, sessionId: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return (
    `${cleanOrigin}/server/${encodeURIComponent(serverKeyForOrigin(cleanOrigin))}` +
    `/session/${encodeURIComponent(sessionId)}?auth_token=${encodeURIComponent(authTokenFor(password))}`
  );
}

/** Picks the workspace folder containing `absPath`, else its parent directory. */
export function pickServerRoot(absPath: string, workspaceDirs: readonly string[]): string {
  const resolved = path.resolve(absPath);
  let best: string | null = null;
  for (const dir of workspaceDirs) {
    if (!dir) {
      continue;
    }
    const norm = path.resolve(dir);
    if ((resolved === norm || resolved.startsWith(norm + path.sep)) && (!best || norm.length > best.length)) {
      best = norm;
    }
  }
  if (best) {
    return best;
  }
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  } catch {
    return path.dirname(resolved);
  }
}

/** Short human label for a file inside a server root (workspace-relative when possible). */
export function sessionTitleFor(rootDir: string, absPath: string): string {
  const rel = path.relative(path.resolve(rootDir), path.resolve(absPath));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return path.resolve(absPath);
}

async function requestJson(
  method: 'GET' | 'POST',
  urlString: string,
  password: string,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(urlString, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Authorization: basicAuthHeader(password),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const detail =
        (json as { message?: string } | null)?.message ??
        (text.trim() || `HTTP ${response.status}`);
      throw new Error(typeof detail === 'string' ? detail : `HTTP ${response.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Environment variables injected by an enclosing OpenCode harness that must
 * not leak into servers we spawn (they change server behavior: the embedded
 * web UI gets disabled and session/auth handling gets confused).
 */
export const HARNESS_ENV_DENYLIST = [
  'OPENCODE_SESSION_ID',
  'OPENCODE_CLIENT',
  'OPENCODE_DISABLE_EMBEDDED_WEB_UI',
  'OPENCODE_PASSWORD',
  'OPENCODE',
  'AI_AGENT',
  'ELECTRON_PA_APP_NAME',
] as const;

/** Copies `env` minus harness-injected OpenCode variables. */
export function sanitizeServeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const denied = new Set<string>(HARNESS_ENV_DENYLIST);
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!denied.has(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

/** Health-checks a running `opencode serve` instance (`/api/info` needs auth). */
export async function probeServer(origin: string, password?: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const cleanOrigin = origin.replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${cleanOrigin}/api/info`, {
        signal: controller.signal,
        headers: password ? { Authorization: basicAuthHeader(password) } : {},
      });
      return response.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/** Creates a session titled with the file and returns its ID. */
export async function createSession(baseUrl: string, password: string, title: string): Promise<string> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const json = (await requestJson('POST', `${cleanBase}/api/session`, password, { title }, 15_000)) as {
    data?: { id?: string };
    id?: string;
  } | null;
  const id = json?.data?.id ?? json?.id;
  if (!id) {
    throw new Error('Server did not return a session ID.');
  }
  return id;
}

/** Adds the file as an @-mention context message without triggering the agent. */
export async function addFileContext(baseUrl: string, password: string, sessionId: string, absPath: string): Promise<void> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  await requestJson(
    'POST',
    `${cleanBase}/api/session/${encodeURIComponent(sessionId)}/synthetic`,
    password,
    { text: `@${absPath}` },
    15_000,
  );
}

/**
 * Reads OpenCode model preferences (`favorite`, `user`, `recent`, `variant`)
 * from OpenCode Desktop's `drafts.sqlite` and CLI's `model.json` so the
 * embedded web UI mirrors the user's configured favorite models.
 */
export function readOpencodeModelPreferences(
  options: ReadModelPreferencesOptions = {},
): OpencodeModelStore | null {
  const userHome = options.userHome !== undefined ? options.userHome : os.homedir() || null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  const draftsPath = options.draftsDbPath ?? defaultDesktopDraftsPath(userHome, platform, env);
  const cliPath = options.cliModelPath ?? defaultCliModelJsonPath(userHome, env);

  const desktop = draftsPath ? readSqliteModelState(draftsPath) : null;
  const cli = cliPath ? readJsonModelFile(cliPath) : null;

  if (!desktop && !cli) {
    return null;
  }

  const merged: OpencodeModelStore = {
    user: mergeModelEntries(desktop?.user, cli?.user),
    recent: mergeModelEntries(desktop?.recent, cli?.recent),
    favorite: mergeModelEntries(desktop?.favorite, cli?.favorite),
    variant: { ...(cli?.variant ?? {}), ...(desktop?.variant ?? {}) },
  };
  if (
    merged.user.length === 0 &&
    merged.recent.length === 0 &&
    merged.favorite.length === 0 &&
    Object.keys(merged.variant).length === 0
  ) {
    return null;
  }
  return merged;
}

function defaultDesktopDraftsPath(
  userHome: string | null,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || (userHome ? path.join(userHome, 'AppData', 'Roaming') : '');
    return appData ? path.join(appData, 'ai.opencode.desktop', 'drafts.sqlite') : null;
  }
  if (!userHome) {
    return null;
  }
  if (platform === 'darwin') {
    return path.join(userHome, 'Library', 'Application Support', 'ai.opencode.desktop', 'drafts.sqlite');
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(userHome, '.config');
  return path.join(xdgConfig, 'ai.opencode.desktop', 'drafts.sqlite');
}

function defaultCliModelJsonPath(userHome: string | null, env: NodeJS.ProcessEnv): string | null {
  const xdgState = env.XDG_STATE_HOME?.trim() || (userHome ? path.join(userHome, '.local', 'state') : '');
  return xdgState ? path.join(xdgState, 'opencode', 'model.json') : null;
}

function normalizeModelEntry(raw: unknown): OpencodeModelEntry | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.providerID !== 'string' || !obj.providerID || typeof obj.modelID !== 'string' || !obj.modelID) {
    return null;
  }
  return typeof obj.visibility === 'string'
    ? { providerID: obj.providerID, modelID: obj.modelID, visibility: obj.visibility }
    : { providerID: obj.providerID, modelID: obj.modelID };
}

function normalizeModelStore(raw: unknown): OpencodeModelStore | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const mapList = (v: unknown): OpencodeModelEntry[] =>
    Array.isArray(v) ? v.map(normalizeModelEntry).filter((x): x is OpencodeModelEntry => x !== null) : [];
  const variant: Record<string, string> = {};
  if (obj.variant && typeof obj.variant === 'object' && !Array.isArray(obj.variant)) {
    for (const [k, v] of Object.entries(obj.variant as Record<string, unknown>)) {
      if (typeof v === 'string') {
        variant[k] = v;
      }
    }
  }
  return {
    user: mapList(obj.user),
    recent: mapList(obj.recent),
    favorite: mapList(obj.favorite),
    variant,
  };
}

function mergeModelEntries(
  primary: readonly OpencodeModelEntry[] | undefined,
  secondary: readonly OpencodeModelEntry[] | undefined,
): OpencodeModelEntry[] {
  const out: OpencodeModelEntry[] = [];
  const seen = new Set<string>();
  for (const list of [primary, secondary]) {
    for (const item of list ?? []) {
      const key = `${item.providerID}:${item.modelID}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out;
}

function readJsonModelFile(filePath: string): OpencodeModelStore | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return normalizeModelStore(raw);
  } catch {
    return null;
  }
}

function readSqliteModelState(dbPath: string): OpencodeModelStore | null {
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const sql = "SELECT value FROM state WHERE name='opencode.global.dat' AND key='model' LIMIT 1;";
  try {
    const out = execFileSync('sqlite3', ['-readonly', dbPath, sql], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) {
      return normalizeModelStore(JSON.parse(out) as unknown);
    }
  } catch {
    // Fall back to python3 sqlite3 if sqlite3 CLI is unavailable.
  }
  for (const py of ['python3', 'python']) {
    try {
      const out = execFileSync(
        py,
        [
          '-c',
          'import sqlite3, sys; c=sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True); r=c.execute("SELECT value FROM state WHERE name=? AND key=? LIMIT 1", ("opencode.global.dat","model")).fetchone(); print(r[0] if r else "")',
          dbPath,
        ],
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (out) {
        return normalizeModelStore(JSON.parse(out) as unknown);
      }
      return null;
    } catch {
      // Try next fallback.
    }
  }
  return null;
}

export function buildModelSeedScriptBody(seed: OpencodeModelStore): string {
  const safeJson = JSON.stringify(seed).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return (
    `(function(){try{` +
    `var k="opencode.global.dat:model",sk="opencode-san-seeded-model-v1",s=${safeJson};` +
    `var prevSeed=null;try{prevSeed=JSON.parse(localStorage.getItem(sk)||"null");}catch{}` +
    `var cur=null;try{cur=JSON.parse(localStorage.getItem(k)||"null");}catch{}` +
    `if(!cur||typeof cur!=="object")cur={};` +
    `function km(m){return m&&m.providerID&&m.modelID?m.providerID+":"+m.modelID:"";}` +
    `function mergeList(a,b){var out=[],seen=new Set();` +
    `for(var i=0;i<(a||[]).length;i++){var x=a[i],id=km(x);if(id&&!seen.has(id)){seen.add(id);out.push(x);}}` +
    `for(var j=0;j<(b||[]).length;j++){var y=b[j],id2=km(y);if(id2&&!seen.has(id2)){seen.add(id2);out.push(y);}}` +
    `return out;}` +
    `var prevFavIds=new Set((prevSeed&&Array.isArray(prevSeed.favorite)?prevSeed.favorite:[]).map(km));` +
    `var localOnlyFav=(Array.isArray(cur.favorite)?cur.favorite:[]).filter(function(m){var id=km(m);return id&&!prevFavIds.has(id);});` +
    `var next={user:mergeList(s.user,cur.user),recent:mergeList(cur.recent,s.recent),favorite:mergeList(s.favorite,localOnlyFav),variant:Object.assign({},s.variant||{},cur.variant||{})};` +
    `localStorage.setItem(k,JSON.stringify(next));` +
    `localStorage.setItem(sk,JSON.stringify({favorite:s.favorite||[]}));` +
    `}catch{}})();`
  );
}

export function buildModelSeedScript(seed: OpencodeModelStore): string {
  return `<script id="opencode-san-model-seed">${buildModelSeedScriptBody(seed)}</script>`;
}

export function computeScriptSha256(scriptBody: string): string {
  return crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64');
}

export function addScriptSha256ToCsp(csp: string, scriptBody: string): string;
export function addScriptSha256ToCsp(csp: string[], scriptBody: string): string[];
export function addScriptSha256ToCsp(csp: string | string[], scriptBody: string): string | string[];
export function addScriptSha256ToCsp(csp: string | string[], scriptBody: string): string | string[] {
  const token = `'sha256-${computeScriptSha256(scriptBody)}'`;
  const patchOne = (header: string): string => {
    if (header.includes(token)) {
      return header;
    }
    const directives = header
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean);
    let patched = false;
    const updated = directives.map((directive) => {
      if (/^(script-src|script-src-elem)(\s|$)/i.test(directive)) {
        patched = true;
        return `${directive} ${token}`;
      }
      return directive;
    });
    if (!patched) {
      updated.push(`script-src 'self' ${token}`);
    }
    return updated.join('; ');
  };
  return Array.isArray(csp) ? csp.map(patchOne) : patchOne(csp);
}

export function buildWheelZoomScriptBody(baseFontSize?: number): string {
  const initScale =
    typeof baseFontSize === 'number' && Number.isFinite(baseFontSize) && baseFontSize > 0
      ? Math.min(4, Math.max(0.5, baseFontSize / OPENCODE_BASE_FONT_SIZE))
      : 1;
  const initZ = Number(initScale.toFixed(4));
  return (
    `(function(){var base=${initZ},z=base;` +
    `function apply(next){z=Math.min(4,Math.max(0.5,Math.round(next*100)/100));` +
    `var s=document.getElementById("opencode-san-font-scale");` +
    `if(!s){s=document.createElement("style");s.id="opencode-san-font-scale";(document.head||document.documentElement).appendChild(s);}` +
    `s.textContent="html{zoom:"+z+";width:calc(100vw / "+z+");height:calc(100vh / "+z+");}body{width:100%;height:100%;}.h-dvh,.h-screen{height:100%!important;}.min-h-dvh,.min-h-screen{min-height:100%!important;}.w-screen{width:100%!important;}";}` +
    `window.addEventListener("wheel",function(ev){if(!ev||!(ev.ctrlKey||ev.metaKey)||!ev.deltaY)return;ev.preventDefault();apply(z+(ev.deltaY<0?0.1:-0.1));},{passive:false,capture:true});` +
    `window.addEventListener("keydown",function(ev){if(ev&&(ev.ctrlKey||ev.metaKey)&&!ev.altKey&&!ev.shiftKey&&ev.key==="0"){ev.preventDefault();apply(base);}},{capture:true});` +
    `})();`
  );
}

export function buildFontScaleStyle(fontSize: number | undefined): string {
  if (typeof fontSize !== 'number' || !Number.isFinite(fontSize) || fontSize <= 0) {
    return '';
  }
  if (Math.abs(fontSize - OPENCODE_BASE_FONT_SIZE) < 0.5) {
    return '';
  }
  const scale = Math.min(4, Math.max(0.5, fontSize / OPENCODE_BASE_FONT_SIZE));
  const z = Number(scale.toFixed(4));
  return (
    `<style id="opencode-san-font-scale">` +
    `html{zoom:${z};width:calc(100vw / ${z});height:calc(100vh / ${z});}` +
    `body{width:100%;height:100%;}` +
    `.h-dvh,.h-screen{height:100%!important;}` +
    `.min-h-dvh,.min-h-screen{min-height:100%!important;}` +
    `.w-screen{width:100%!important;}` +
    `</style>`
  );
}

export function injectSeedIntoHtml(html: string, seed: OpencodeModelStore | null, fontSize?: number): string {
  const styleTag = buildFontScaleStyle(fontSize);
  if (!seed && !styleTag) {
    return html;
  }
  let out = html;
  const headOpen = /<head\b[^>]*>/i.exec(out);
  if (!headOpen) {
    return html;
  }
  if (seed) {
    const pos = headOpen.index + headOpen[0].length;
    out = `${out.slice(0, pos)}${buildModelSeedScript(seed)}${out.slice(pos)}`;
  }
  if (styleTag) {
    const headClose = /<\/head\s*>/i.exec(out);
    if (headClose) {
      out = `${out.slice(0, headClose.index)}${styleTag}${out.slice(headClose.index)}`;
    } else {
      const openAgain = /<head\b[^>]*>/i.exec(out);
      const pos = openAgain ? openAgain.index + openAgain[0].length : 0;
      out = `${out.slice(0, pos)}${styleTag}${out.slice(pos)}`;
    }
  }
  return out;
}

/**
 * Starts a lightweight loopback HTTP/WebSocket proxy in front of `opencode serve`
 * that seeds `localStorage["opencode.global.dat:model"]` (and optional font scaling)
 * on HTML responses so OpenCode Desktop / CLI favorite models and VS Code editor
 * font sizes are reflected in the embedded webview.
 */
export async function startOpencodeWebProxy(
  upstreamOrigin: string,
  getModelSeed: () => OpencodeModelStore | null = () => readOpencodeModelPreferences(),
  getFontSize?: () => number | undefined,
): Promise<{ readonly origin: string; readonly server: http.Server }> {
  const upstream = new URL(upstreamOrigin);
  const upstreamHost = upstream.host;
  const upstreamPort = Number(upstream.port || (upstream.protocol === 'https:' ? 443 : 80));

  const rewriteHeaders = (
    raw: http.IncomingHttpHeaders,
    proxyOrigin: string,
    forceIdentityForHtml: boolean,
  ): http.OutgoingHttpHeaders => {
    const out: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined) {
        continue;
      }
      const lower = k.toLowerCase();
      if (lower === 'host') {
        out[k] = upstreamHost;
      } else if (lower === 'origin' && typeof v === 'string' && v === proxyOrigin) {
        out[k] = upstream.origin;
      } else if (lower === 'referer' && typeof v === 'string' && v.startsWith(proxyOrigin)) {
        out[k] = upstream.origin + v.slice(proxyOrigin.length);
      } else if (lower === 'accept-encoding' && forceIdentityForHtml) {
        out[k] = 'identity';
      } else {
        out[k] = v;
      }
    }
    if (forceIdentityForHtml) {
      out['accept-encoding'] = 'identity';
    }
    return out;
  };

  let proxyOrigin = '';
  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    const accept = String(req.headers.accept ?? '');
    const mayBeHtml =
      (req.method === 'GET' || req.method === 'HEAD') &&
      !reqUrl.startsWith('/api/') &&
      !reqUrl.startsWith('/_assets/') &&
      (accept.includes('text/html') || accept === '' || accept.includes('*/*'));
    const headers = rewriteHeaders(req.headers, proxyOrigin, mayBeHtml);

    const upstreamReq = http.request(
      {
        hostname: upstream.hostname,
        port: upstreamPort,
        method: req.method,
        path: reqUrl,
        headers,
      },
      (upstreamRes) => {
        const contentType = String(upstreamRes.headers['content-type'] ?? '');
        const contentEncoding = String(upstreamRes.headers['content-encoding'] ?? '').toLowerCase();
        const isPlainHtml =
          mayBeHtml &&
          contentType.toLowerCase().includes('text/html') &&
          (!contentEncoding || contentEncoding === 'identity');

        if (!isPlainHtml) {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
          return;
        }

        const chunks: Buffer[] = [];
        upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const html = Buffer.concat(chunks).toString('utf8');
          const seed = getModelSeed();
          const fontSize = getFontSize?.();
          const hasHead = /<head\b[^>]*>/i.test(html);
          let injected = injectSeedIntoHtml(html, seed, fontSize);
          const zoomBody = buildWheelZoomScriptBody(fontSize);
          if (hasHead) {
            const zoomTag = `<script id="opencode-san-wheel-zoom">${zoomBody}</script>`;
            const headClose = /<\/head\s*>/i.exec(injected);
            if (headClose) {
              injected = `${injected.slice(0, headClose.index)}${zoomTag}${injected.slice(headClose.index)}`;
            } else {
              const headOpen = /<head\b[^>]*>/i.exec(injected);
              if (headOpen) {
                const pos = headOpen.index + headOpen[0].length;
                injected = `${injected.slice(0, pos)}${zoomTag}${injected.slice(pos)}`;
              }
            }
          }
          const outHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
          delete outHeaders['content-length'];
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];
          outHeaders['cache-control'] = 'no-store';
          const csp = outHeaders['content-security-policy'];
          if (hasHead && csp !== undefined) {
            let nextCsp = typeof csp === 'number' ? String(csp) : csp;
            if (seed) {
              nextCsp = addScriptSha256ToCsp(nextCsp, buildModelSeedScriptBody(seed));
            }
            nextCsp = addScriptSha256ToCsp(nextCsp, zoomBody);
            outHeaders['content-security-policy'] = nextCsp;
          }
          const buf = Buffer.from(injected, 'utf8');
          outHeaders['content-length'] = String(buf.length);
          res.writeHead(upstreamRes.statusCode ?? 200, outHeaders);
          res.end(req.method === 'HEAD' ? undefined : buf);
        });
      },
    );
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      res.end(`OpenCode proxy error: ${err.message}`);
    });
    req.pipe(upstreamReq);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const upstreamSocket = net.connect(upstreamPort, upstream.hostname, () => {
      const headers = rewriteHeaders(req.headers, proxyOrigin, false);
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(headers)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            lines.push(`${k}: ${item}`);
          }
        } else if (v !== undefined) {
          lines.push(`${k}: ${String(v)}`);
        }
      }
      lines.push('', '');
      upstreamSocket.write(lines.join('\r\n'));
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    const abortBoth = () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on('error', abortBoth);
    clientSocket.on('error', abortBoth);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address() as net.AddressInfo;
      proxyOrigin = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  return { origin: proxyOrigin, server };
}

/**
 * Starts and reuses one `opencode serve` per project root. Servers are shut
 * down when the extension host disposes this manager.
 */
export class OpencodeServerManager {
  private readonly servers = new Map<string, RunningOpencodeServer>();

  async ensureServer(rootDir: string, options: EnsureServerOptions): Promise<{ origin: string; password: string }> {
    const root = path.resolve(rootDir);
    const existing = this.servers.get(root);
    if (existing && (await probeServer(existing.origin, existing.password))) {
      if (existing.fontSizeRef && options.getFontSize) {
        existing.fontSizeRef.current = options.getFontSize;
      }
      return { origin: existing.origin, password: existing.password };
    }
    if (existing) {
      this.stopServer(root);
    }
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.startServer(root, options);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async startServer(root: string, options: EnsureServerOptions): Promise<{ origin: string; password: string }> {
    const port = await getFreePort();
    options.onProgress?.(`Starting OpenCode server for ${path.basename(root)}...`);
    const child = spawn(
      options.executable,
      ['serve', '--port', String(port), '--hostname', '127.0.0.1'],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: sanitizeServeEnv() },
    );
    let output = '';
    const onData = (chunk: Buffer | string): void => {
      output += chunk.toString();
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const earlyExit = new Promise<never>((_, reject) => {
      child.on('error', (err) => reject(err));
      child.on('exit', (code) => {
        reject(new Error(`opencode serve exited (code ${code ?? 'unknown'}): ${output.trim().slice(-500) || 'no output'}`));
      });
    });
    const deadline = Date.now() + (options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    try {
      for (;;) {
        if (options.isCancelled?.()) {
          throw new Error('OpenCode launch cancelled.');
        }
        const { url, password } = parseServeBanner(output);
        if (url && password && (await probeServer(url, password))) {
          child.removeAllListeners('error');
          child.removeAllListeners('exit');
          const fontSizeRef: { current?: () => number | undefined } = { current: options.getFontSize };
          const proxy = await startOpencodeWebProxy(url, undefined, () => fontSizeRef.current?.());
          this.servers.set(root, { origin: proxy.origin, password, child, proxyServer: proxy.server, fontSizeRef });
          return { origin: proxy.origin, password };
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for opencode serve in ${root}.${output.trim() ? ` Output: ${output.trim().slice(-500)}` : ''}`,
          );
        }
        await Promise.race([
          new Promise((resolve) => setTimeout(resolve, 250)),
          earlyExit.catch(() => undefined),
        ]);
        // If the child exited, earlyExit resolves and the loop re-checks output/probe, then fails fast below.
        if (child.exitCode !== null || child.signalCode !== null) {
          await earlyExit;
        }
      }
    } catch (err) {
      try {
        child.kill();
      } catch {
        // Ignore kill failures; the process is already gone or going away.
      }
      this.servers.delete(root);
      throw err;
    }
  }

  private stopServer(rootDir: string): void {
    const entry = this.servers.get(rootDir);
    this.servers.delete(rootDir);
    if (entry) {
      try {
        entry.proxyServer?.closeAllConnections?.();
        entry.proxyServer?.close();
      } catch {
        // Ignore proxy close failures.
      }
      try {
        entry.child.kill();
      } catch {
        // Ignore kill failures.
      }
    }
  }

  dispose(): void {
    for (const root of [...this.servers.keys()]) {
      this.stopServer(root);
    }
  }
}
