import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';
import { promisify } from 'node:util';
import type { LaunchOptions } from 'playwright';
import { GatewayError } from './errors.js';

const run = promisify(execFile);
const invalid = () => new GatewayError('INVALID_CA',
  'Check PENPOT_CA_FILE. Use a readable PEM bundle of CA certificates and Node 22.19+ or 24.5+.');

// Called before the first network request. Both Playwright's login client and
// the backend fetch client run in the Node process. Preserve its public roots.
export async function configureTrust(path = process.env.PENPOT_CA_FILE): Promise<string[]> {
  if (!path) return [];
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 1024 * 1024) throw invalid();
    const input = await readFile(path, 'utf8');
    const block = /-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----/g;
    const certs = input.match(block);
    if (!certs || input.replace(block, '').trim()) throw invalid();
    for (const pem of certs) if (!new X509Certificate(pem).ca) throw invalid();
    tls.setDefaultCACertificates([...tls.getCACertificates(), ...certs]);
    return certs;
  } catch { throw invalid(); }
}

// Chromium on Linux reads local trust from NSS. Never change the operator's
// personal database or disable certificate or hostname verification.
export async function launchChromium(options: LaunchOptions, certs: string[] = []) {
  const { chromium } = await import('playwright');
  if (!certs.length) return chromium.launch(options);
  const home = await mkdtemp(join(tmpdir(), 'penpot-trust-'));
  const remove = () => rm(home, { recursive: true, force: true }).catch(() => {});
  try {
    const db = join(home, '.pki', 'nssdb');
    await mkdir(db, { recursive: true, mode: 0o700 });
    const certutil = (...args: string[]) => run('certutil', ['-d', 'sql:' + db, ...args], { timeout: 10_000 });
    await certutil('-N', '--empty-password');
    const file = join(home, 'ca.pem');
    for (const [i, pem] of certs.entries()) {
      await writeFile(file, pem + '\n', { mode: 0o600 });
      await certutil('-A', '-n', 'penpot-' + i, '-t', 'C,,', '-a', '-i', file);
    }
  } catch {
    await remove();
    throw new GatewayError('CA_IMPORT_FAILED', 'Cannot import PENPOT_CA_FILE for Chromium. Check Linux libnss3-tools and the PEM bundle.');
  }
  try {
    const browser = await chromium.launch({ ...options, env: { ...process.env, HOME: home } });
    browser.once('disconnected', () => { void remove(); });
    return browser;
  } catch (error) { await remove(); throw error; }
}
