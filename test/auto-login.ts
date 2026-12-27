// Isolated local acceptance. Uses only the disposable loopback account.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateFile } from '../src/auth.js';
import { autoLogin } from '../src/auto-login.js';
import { loadPolicy, managedAccess } from '../src/access.js';
import { BackendReader } from '../src/backend-reader.js';
import { Diagnostics } from '../src/diagnostics.js';
import { Gateway } from '../src/gateway.js';
import { HeadlessAdapter } from '../src/headless-adapter.js';
import { data, fixtureAccount, loadFixture } from './support.js';

const { targets, config } = await loadFixture({ localOnly: true });
assert.equal(config.upstreamHttp, 'http://127.0.0.1:14401/mcp');
assert.equal(config.upstreamWs, 'ws://127.0.0.1:14402');
const { request } = await import('playwright');
const dir = await mkdtemp(join(tmpdir(), 'pbm-login-'));
const site = targets.base;
const password = join(dir, '.state/password');
const policy = join(dir, '.state/clients.json');
const storageState = join(dir, '.state/session.json');
const env = { PENPOT_BASE_URL: site, PENPOT_LOGIN_EMAIL: fixtureAccount.email, PENPOT_LOGIN_PASSWORD_FILE: password };
const setup = (...args: string[]) => execFileSync(process.execPath,
  [fileURLToPath(new URL('../dist/setup-cli.js', import.meta.url)), ...args],
  { cwd: dir, env, stdio: 'pipe' });
const records: Record<string, unknown>[] = [];
const diagnostics = new Diagnostics(e => records.push(e));
let gateway: Gateway | undefined;
try {
  await privateFile(password, fixtureAccount.password + '\n');
  setup('init');
  const p = await loadPolicy(policy, site);
  assert.equal(p.clients[0].role, 'read');
  const auth = await managedAccess(policy, site, storageState);
  const seed = await readFile(storageState, 'utf8');
  const login = autoLogin(site, storageState, p.profileId, env)!;
  const reader = new BackendReader({ ...config, storageState }, diagnostics, fetch, login);
  gateway = new Gateway(() => new HeadlessAdapter({ ...config, storageState }, diagnostics, [], login),
    site, 60000, diagnostics, 1, reader);
  const { url, id } = targets.files[0];
  const handle = (await gateway.open(url)).documentHandle!;
  const before = await login.ensure();
  const api = await request.newContext({ storageState: before.state });
  try {
    const r = await api.post(site + '/api/rpc/command/logout', { data: { profileId: before.identity.id }, maxRedirects: 0 });
    assert(r.ok(), 'Could not expire the test session');
  } finally { await api.dispose(); }
  assert.equal(data(await gateway.read(url)).file.id, id);
  assert((await login.ensure()).generation > before.generation);
  assert.equal(data(await gateway.inspect(handle)).result.fileId, id);
  assert.equal(records.filter(r => r.event === 'browser_started').length, 2);
  assert.equal(await readFile(storageState, 'utf8'), seed);
  assert.equal((await auth('Bearer ' + p.clients[0].token))?.role, 'read');
  setup('init');
  assert.equal(await readFile(storageState, 'utf8'), seed);
  assert.deepEqual(await loadPolicy(policy, site), p);
  await privateFile(storageState, seed + '\n');
  assert.equal(await auth('Bearer ' + p.clients[0].token), undefined, 'renewal cannot override a changed seed');
  assert(!JSON.stringify(records).includes(fixtureAccount.password));
  console.log('PASS unattended setup, server logout, saved reads, warm editor renewal and pinned read-only policy');
} finally {
  try { await gateway?.shutdown(); } finally { await rm(dir, { recursive: true, force: true }); }
}
