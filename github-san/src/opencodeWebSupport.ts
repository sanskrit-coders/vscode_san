import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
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
}

export interface EnsureServerOptions {
  readonly executable: string;
  readonly startupTimeoutMs?: number;
  readonly onProgress?: (message: string) => void;
  readonly isCancelled?: () => boolean;
}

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
 * Starts and reuses one `opencode serve` per project root. Servers are shut
 * down when the extension host disposes this manager.
 */
export class OpencodeServerManager {
  private readonly servers = new Map<string, RunningOpencodeServer>();

  async ensureServer(rootDir: string, options: EnsureServerOptions): Promise<{ origin: string; password: string }> {
    const root = path.resolve(rootDir);
    const existing = this.servers.get(root);
    if (existing && (await probeServer(existing.origin, existing.password))) {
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
    const origin = `http://127.0.0.1:${port}`;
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
          this.servers.set(root, { origin: url, password, child });
          return { origin: url, password };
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
