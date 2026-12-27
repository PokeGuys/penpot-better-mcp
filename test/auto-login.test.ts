import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoLogin } from '../src/auto-login.js';
import { privateFile } from '../src/auth.js';
import { BackendReader } from '../src/backend-reader.js';
import { readSignal } from '../src/read-retry.js';

test('automatic login is opt-in, scoped, single-flight and refuses account changes or ambiguous failures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pbm-credentials-'));
  const file = join(dir, 'secret');
  const email = 'agent@example.invalid', profileId = randomUUID();
  let password = randomUUID(), currentId: string = profileId, session = '', logins = 0, status = 200;
  const paths: string[] = [];
  let holdProfile: Promise<void> | undefined;
  let failedLogin = () => {};
  const server = createServer(async (req, res) => {
    const path = req.url!;
    paths.push(path);
    res.setHeader('Content-Type', 'application/json');
    if (path === '/site/api/rpc/command/login-with-password') {
      logins++;
      if (status === 503) { res.statusCode = status; return res.end('{}'); }
      let text = '';
      for await (const c of req) text += c;
      const data = JSON.parse(text);
      if (data.email !== email || data.password !== password) { failedLogin(); res.statusCode = 401; }
      else {
        session = 'auth-token=' + randomUUID();
        res.setHeader('Set-Cookie', session + '; HttpOnly; Path=/site/');
      }
      return res.end('{}');
    }
    if (path === '/site/api/rpc/command/get-profile') {
      await holdProfile;
      res.statusCode = status;
      const valid = req.headers.cookie === session && !!session;
      return res.end(JSON.stringify(valid ? { id: currentId, email } : { id: '00000000-0000-0000-0000-000000000000' }));
    }
    res.statusCode = 403;
    res.end('{}');
  }).listen(0, '127.0.0.1');
  t.after(async () => { server.close(); server.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  await once(server, 'listening');
  const site = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/site/';
  const env = { PENPOT_BASE_URL: site, PENPOT_LOGIN_EMAIL: email, PENPOT_LOGIN_PASSWORD_FILE: file };
  assert.equal(autoLogin(site, undefined, undefined, {}), undefined);
  assert.throws(() => autoLogin(site, undefined, undefined, { ...env, PENPOT_LOGIN_EMAIL: '' }));
  assert.throws(() => autoLogin(site + 'other/', undefined, undefined, env));
  await privateFile(file, password + '\n');
  const login = autoLogin(site, undefined, profileId, env)!;
  const parallel = () => Promise.all(Array.from({ length: 8 }, () => login.ensure()));
  const [first] = await parallel();
  assert.equal(logins, 1);
  if (process.platform !== 'win32') {
    const seed = join(dir, 'session.json');
    await privateFile(seed, JSON.stringify(first.state));
    const seeded = autoLogin(site, seed, profileId, env)!;
    await seeded.ensure();
    await chmod(seed, 0o644);
    await assert.rejects(seeded.ensure(), { code: 'INSECURE_SESSION' });
    assert.equal(logins, 1);
  }
  for (status of [403, 502]) {
    const start = paths.length;
    await assert.rejects(login.ensure(), { code: status === 502 ? 'BACKEND_UNAVAILABLE' : 'AUTH_CHECK_FAILED' });
    assert.equal(paths.length - start, status === 502 ? 3 : 1);
  }
  status = 200;
  currentId = randomUUID();
  await assert.rejects(login.ensure(), { code: 'ACCOUNT_MISMATCH' });
  currentId = profileId;
  const reader = new BackendReader({ baseUrl: site, storageState: '', timeoutMs: 1000 }, undefined, fetch, login);
  // A cancelled read must release its slot while the other caller still
  // waits on the same verification. It must not issue a second profile check.
  const start = paths.length;
  let release!: () => void;
  holdProfile = new Promise<void>(resolve => { release = resolve; });
  const controller = new AbortController();
  const cancelled = readSignal.run(controller.signal, () => reader.list());
  const other = reader.checkLogin();
  controller.abort();
  try {
    await Promise.race([assert.rejects(cancelled, { code: 'CANCELLED' }),
      nextTurn().then(() => assert.fail('still waiting for login'))]);
  } finally { release(); await other; }
  assert.deepEqual(paths.slice(start), ['/site/api/rpc/command/get-profile']);
  await assert.rejects(reader.list(), { code: 'DOCUMENT_UNAVAILABLE' });
  assert.equal(logins, 1);
  session = '';
  password = randomUUID();
  await privateFile(file, password);
  const [second] = await parallel();
  assert.equal(second.generation, first.generation + 1);
  assert.equal(logins, 2);
  session = '';
  password = randomUUID();
  // A slow failure must still leave a full cooldown after the server responds.
  const now = Date.now;
  let elapsed = 0;
  const time = t.mock.method(Date, 'now', () => now() + elapsed);
  failedLogin = () => { elapsed += 25_000; };
  await assert.rejects(login.ensure(), { code: 'AUTH_REQUIRED' });
  elapsed += 40_000;
  await assert.rejects(login.ensure(), { code: 'AUTH_REQUIRED' });
  time.mock.restore();
  assert.equal(logins, 3, 'failed login must cool down');
  status = 503;
  await assert.rejects(autoLogin(site, undefined, profileId, env)!.ensure(), { code: 'AUTH_REQUIRED' });
  assert.equal(logins, 4, 'a 503 must not replay a password submission');
  status = 200;
  currentId = 'invalid-profile';
  await privateFile(file, password);
  await assert.rejects(autoLogin(site, undefined, undefined, env)!.ensure(),
    { code: 'AUTH_REQUIRED' }, 'a fresh install cannot pin a malformed profile');
  assert.equal(logins, 5);
  if (process.platform !== 'win32') {
    await chmod(file, 0o644);
    await assert.rejects(autoLogin(site, undefined, profileId, env)!.ensure(), { code: 'AUTH_REQUIRED' });
    assert.equal(logins, 5);
  }
  assert(paths.every(p => ['/site/api/rpc/command/login-with-password', '/site/api/rpc/command/get-profile',
    '/site/api/rpc/command/get-teams'].includes(p)));
});
