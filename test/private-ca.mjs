// Run in the release image with --network none. All requests stay on loopback.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request } from 'playwright';
import { configureTrust, launchChromium } from '../dist/trust.js';
import { passwordLogin, saveSession } from '../dist/auth.js';
import { BackendReader } from '../dist/backend-reader.js';

const dir = await mkdtemp(join(tmpdir(), 'ca-test-'));
const path = name => join(dir, name);
const openssl = args => execFileSync('openssl', args.split(' '), { cwd: dir, stdio: 'pipe' });
let server, browser, api;
try {
  openssl('req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Fixture -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.pem');
  openssl('req -newkey rsa:2048 -nodes -subj /CN=fixture.invalid -keyout host.key -out host.csr');
  await writeFile(path('ext'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n');
  openssl('x509 -req -in host.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out host.pem');
  server = createServer({ key: await readFile(path('host.key')), cert: await readFile(path('host.pem')) }, (req, res) => {
    if (req.url === '/design/') return res.end('OK');
    if (req.url.endsWith('/login-with-password')) res.setHeader('Set-Cookie', 'auth-token=fixture; Path=/design/; Secure');
    else if (req.headers.cookie !== 'auth-token=fixture') res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end('[]');
  });
  server.listen(0);
  await once(server, 'listening');
  const baseUrl = 'https://127.0.0.1:' + server.address().port + '/design/';
  const wrong = baseUrl.replace('127.0.0.1', 'localhost');
  for (const file of ['missing', 'ca.key', 'host.pem'])
    await assert.rejects(configureTrust(path(file)), { code: 'INVALID_CA' });
  await assert.rejects(fetch(baseUrl));
  const roots = await configureTrust(path('ca.pem'));
  await assert.rejects(fetch(wrong), e => e.cause.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
  api = await request.newContext();
  await passwordLogin(api, baseUrl, 'fixture@example.invalid', 'fixture');
  const storageState = path('session.json');
  await saveSession(api, storageState);
  const reader = new BackendReader({ baseUrl, storageState, timeoutMs: 5000 });
  assert.equal(JSON.parse((await reader.list()).content[0].text).total, 0);
  browser = await launchChromium({ headless: true }, roots);
  const page = await browser.newPage();
  assert.equal((await page.goto(baseUrl)).status(), 200);
  await assert.rejects(page.goto(wrong), /ERR_CERT_COMMON_NAME_INVALID/);
  console.log('PASS private CA with login, saved reads and Chromium, including hostname rejection');
} finally {
  await browser?.close();
  await api?.dispose();
  server?.close();
  await rm(dir, { recursive: true, force: true });
}
