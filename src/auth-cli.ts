import { autoLogin } from './auto-login.js';
import { configureTrust } from './trust.js';
import { ask, hiddenPassword } from './prompt.js';
import { stdin, stdout } from 'node:process';
import { resolve } from 'node:path';
import { request } from 'playwright';
import { siteRoot } from './site.js';
import { passwordLogin, saveSession, enableMcp } from './auth.js';

function option(name: string) { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; }

async function main() {
  const baseUrl = option('--base-url') || process.env.PENPOT_BASE_URL;
  if (!baseUrl) throw new Error('Usage: npm run auth -- --base-url https://your-penpot.example');
  const site = siteRoot(baseUrl);
  await configureTrust();
  const path = resolve(option('--output') || '.state/session.json');
  const automatic = autoLogin(site);
  if (!automatic && !stdin.isTTY) throw new Error('Use a terminal or configure automatic login.');
  const context = await request.newContext({ storageState: (await automatic?.ensure())?.state });
  try {
    if (!automatic) {
      const email = await ask(`Penpot: ${site}\nEmail: `);
      await passwordLogin(context, site, email, await hiddenPassword());
    }
    if (process.argv.includes('--enable-mcp')) await enableMcp(context, site);
    await saveSession(context, path);
    stdout.write(`Login succeeded. Session saved with mode 0600: ${path}\nNo password was written to the session. Do not commit or share the session file.\n`);
  } finally { await context.dispose(); }
}
main().catch(() => { console.error('Login did not complete. Check the site URL, PENPOT_CA_FILE, network, credentials and password-login policy. No password was written to the session.'); process.exitCode = 1; });
