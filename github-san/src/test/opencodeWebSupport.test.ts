import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  addFileContext,
  authTokenFor,
  basicAuthHeader,
  createSession,
  getFreePort,
  HARNESS_ENV_DENYLIST,
  OpencodeServerManager,
  parseServeBanner,
  pickServerRoot,
  probeServer,
  resolveOpencodeBinary,
  sanitizeServeEnv,
  serverKeyForOrigin,
  sessionTitleFor,
  sessionWebUrl,
} from '../opencodeWebSupport';

function makeExecutable(dir: string, name = 'opencode'): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(p, 0o755);
  return p;
}

test('resolveOpencodeBinary prefers explicit config, env, PATH, then well-known locations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-opencode-bin-'));
  try {
    const explicit = makeExecutable(dir, 'custom-opencode');
    assert.equal(
      resolveOpencodeBinary({ configPath: explicit, pathEnv: '', userHome: null, extraCandidates: [] }),
      path.resolve(explicit),
    );
    assert.equal(
      resolveOpencodeBinary({ envOverride: explicit, pathEnv: '', userHome: null, extraCandidates: [] }),
      path.resolve(explicit),
    );

    const binDir = path.join(dir, 'mybin');
    fs.mkdirSync(binDir);
    const onPath = makeExecutable(binDir);
    assert.equal(
      resolveOpencodeBinary({ pathEnv: binDir, userHome: null, extraCandidates: [] }),
      path.resolve(onPath),
    );

    assert.equal(
      resolveOpencodeBinary({ pathEnv: '', userHome: null, extraCandidates: [explicit] }),
      path.resolve(explicit),
    );
    const wellKnown = '/opt/ai/opencode/bin/opencode';
    assert.equal(
      resolveOpencodeBinary({ pathEnv: '', userHome: null, extraCandidates: [] }),
      fs.existsSync(wellKnown) ? path.resolve(wellKnown) : null,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server key, auth token, and session URL follow the web UI conventions', () => {
  assert.equal(serverKeyForOrigin('http://127.0.0.1:43199'), 'aHR0cDovLzEyNy4wLjAuMTo0MzE5OQ');
  assert.equal(authTokenFor('pw123'), Buffer.from('opencode:pw123', 'utf8').toString('base64'));
  assert.equal(basicAuthHeader('pw123'), `Basic ${Buffer.from('opencode:pw123', 'utf8').toString('base64')}`);
  const url = sessionWebUrl('http://127.0.0.1:43199/', 'pw123', 'ses_abc');
  assert.equal(
    url,
    'http://127.0.0.1:43199/server/aHR0cDovLzEyNy4wLjAuMTo0MzE5OQ/session/ses_abc' +
      `?auth_token=${encodeURIComponent(Buffer.from('opencode:pw123', 'utf8').toString('base64'))}`,
  );
});

test('parseServeBanner extracts the listening URL and password', () => {
  const parsed = parseServeBanner('server listening on http://127.0.0.1:4096\nserver password secret-pw-1\n');
  assert.deepEqual(parsed, { url: 'http://127.0.0.1:4096', password: 'secret-pw-1' });
  assert.deepEqual(parseServeBanner('some other log line\n'), { url: null, password: null });
  assert.deepEqual(parseServeBanner(null), { url: null, password: null });
});

test('pickServerRoot prefers the longest matching workspace, else the file directory', () => {
  const ws1 = path.join(path.sep, 'w');
  const ws2 = path.join(path.sep, 'w', 'sub');
  assert.equal(pickServerRoot(path.join(ws2, 'a.md'), [ws1, ws2]), path.resolve(ws2));
  assert.equal(pickServerRoot(path.join(ws1, 'a.md'), [ws1, ws2]), path.resolve(ws1));
  const outside = path.join(os.tmpdir(), `no-such-dir-${Date.now()}`, 'a.md');
  assert.equal(pickServerRoot(outside, [ws1]), path.dirname(path.resolve(outside)));
});

test('sessionTitleFor prefers workspace-relative paths', () => {
  assert.equal(sessionTitleFor('/w', '/w/sub/a.md'), path.join('sub', 'a.md'));
  assert.equal(sessionTitleFor('/w', '/elsewhere/a.md'), path.resolve('/elsewhere/a.md'));
});

test('getFreePort returns a bindable port', async () => {
  const port = await getFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await new Promise<void>((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.end('ok');
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => server.close((err) => (err ? reject(err) : resolve())));
  });
});

test('sanitizeServeEnv strips harness-injected variables', () => {
  const cleaned = sanitizeServeEnv({
    PATH: '/usr/bin',
    MYAPP_FLAG: 'keep',
    OPENCODE_SESSION_ID: 'ses_x',
    OPENCODE_CLIENT: 'desktop',
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: 'true',
    OPENCODE_PASSWORD: 'pw',
    OPENCODE: '1',
    AI_AGENT: 'opencode',
    ELECTRON_PA_APP_NAME: 'OpenCode',
  } as NodeJS.ProcessEnv);
  for (const key of HARNESS_ENV_DENYLIST) {
    assert.ok(!(key in cleaned), `${key} should be stripped`);
  }
  assert.equal(cleaned.PATH, '/usr/bin');
  assert.equal(cleaned.MYAPP_FLAG, 'keep');
});

test('probeServer and session APIs work against a stub server', async () => {
  const seen: Array<{ method: string; url: string; auth: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: String(req.headers.authorization ?? ''),
        body,
      });
      const send = (code: number, payload: unknown): void => {
        const text = JSON.stringify(payload);
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(text);
      };
      if (req.url === '/api/info' && req.method === 'GET') {
        if (req.headers.authorization !== `Basic ${Buffer.from('opencode:realpw', 'utf8').toString('base64')}`) {
          send(401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
          return;
        }
        send(200, { version: 'test' });
        return;
      }
      if (req.url === '/api/session' && req.method === 'POST') {
        if (req.headers.authorization !== `Basic ${Buffer.from('opencode:realpw', 'utf8').toString('base64')}`) {
          send(401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
          return;
        }
        send(200, { data: { id: 'ses_test123' } });
        return;
      }
      if (req.url === '/api/session/ses_test123/synthetic' && req.method === 'POST') {
        send(200, { data: { id: 'msg_1' } });
        return;
      }
      send(404, { message: 'nope' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as import('node:net').AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    assert.equal(await probeServer(origin, 'realpw', 3000), true);
    assert.equal(await probeServer(origin, 'wrongpw', 3000), false);
    assert.equal(await probeServer('http://127.0.0.1:1', 'realpw', 300), false);
    assert.equal(await createSession(origin, 'realpw', 'a.md'), 'ses_test123');
    await addFileContext(origin, 'realpw', 'ses_test123', '/w/a.md');
    const synthetic = seen.find((r) => r.url === '/api/session/ses_test123/synthetic');
    assert.ok(synthetic);
    assert.deepEqual(JSON.parse(synthetic.body), { text: '@/w/a.md' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const REAL_OPENCODE = resolveOpencodeBinary({});

test('end-to-end: serve, reuse, session, and context against a real server', { skip: !REAL_OPENCODE }, async () => {
  const manager = new OpencodeServerManager();
  try {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-san-opencode-e2e-'));
    const first = await manager.ensureServer(rootDir, {
      executable: REAL_OPENCODE as string,
      startupTimeoutMs: 60_000,
    });
    assert.match(first.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(first.password.length > 0);

    // Second call reuses the running server instead of spawning another one.
    const second = await manager.ensureServer(rootDir, {
      executable: REAL_OPENCODE as string,
      startupTimeoutMs: 60_000,
    });
    assert.equal(second.origin, first.origin);

    const sessionId = await createSession(first.origin, first.password, 'probe.md');
    assert.match(sessionId, /^ses_/);
    const target = path.join(rootDir, 'probe.md');
    fs.writeFileSync(target, 'hello\n', 'utf8');
    await addFileContext(first.origin, first.password, sessionId, target);
  } finally {
    manager.dispose();
  }
});
