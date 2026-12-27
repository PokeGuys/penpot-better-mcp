import { constants, open, stat } from 'node:fs/promises';
import type { APIRequestContext } from 'playwright';
import { passwordLogin, profile, SessionExpired } from './auth.js';
import { GatewayError } from './errors.js';
import { siteRoot } from './site.js';

type State = Awaited<ReturnType<APIRequestContext['storageState']>>;
type Identity = Awaited<ReturnType<typeof profile>>;
type Login = { state: State; identity: Identity; generation: number };

export function autoLogin(site: string, storageState?: string, profileId?: string, env = process.env) {
  const email = env.PENPOT_LOGIN_EMAIL?.trim();
  const file = env.PENPOT_LOGIN_PASSWORD_FILE;
  if (!email && !file) return;
  // Never send a provisioned password to a CLI override or implicit site.
  if (!email || !file || !env.PENPOT_BASE_URL || siteRoot(env.PENPOT_BASE_URL) !== site)
    throw new GatewayError('INVALID_AUTO_LOGIN', 'Set the explicit Penpot site, login email and password file together.');
  return new AutoLogin(site, email, file, storageState, profileId);
}

async function passwordFrom(path: string) {
  // Opening a misconfigured FIFO for reading can stall every login waiter.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.size > 16384 || (process.platform !== 'win32' && meta.mode & 0o077))
      throw new Error();
    const value = (await file.readFile('utf8')).replace(/\r?\n$/, '');
    if (!value || /[\r\n\0]/.test(value)) throw new Error();
    return value;
  } finally { await file.close(); }
}

/** One verified account per process. Keep renewed cookies in memory so the
 * read-only installation, client policy and original session hash stay intact. */
export class AutoLogin {
  private current?: Login;
  private inFlight?: Promise<Login>;
  private retryAfter = 0;

  constructor(private site: string, private email: string, private passwordFile: string,
    private initial?: string, private profileId?: string) {}

  get verifiedCookies() { return this.current?.state.cookies; }

  ensure(): Promise<Login> {
    return this.inFlight ??= this.check().catch(error => {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('AUTH_CHECK_FAILED', 'Cannot verify Penpot login. Check connectivity, CA and session settings.');
    }).finally(() => { this.inFlight = undefined; });
  }

  private async seed() {
    // The managed session fingerprint covers the contents, not the mode.
    // Recheck permissions even while using renewed cookies from memory.
    if (!this.initial) return this.current?.state;
    const info = await stat(this.initial).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return this.current?.state;
    if (!info.isFile() || (process.platform !== 'win32' && info.mode & 0o077))
      throw new GatewayError('INSECURE_SESSION', 'Check Penpot session permissions (0600).');
    return this.current?.state ?? this.initial;
  }

  private async verify(api: APIRequestContext, renewed: boolean): Promise<Login> {
    const identity = await profile(api, this.site);
    if (identity.email.toLowerCase() !== this.email.toLowerCase() ||
        (this.profileId && identity.id !== this.profileId))
      throw new GatewayError('ACCOUNT_MISMATCH', 'Automatic login refused a different Penpot account. Check the installation.');
    const state = await api.storageState();
    const token = (s?: State) => s?.cookies.find(c => c.name === 'auth-token')?.value;
    if (!token(state)) throw new Error();
    this.profileId = identity.id;
    const rotated = renewed || token(this.current?.state) !== token(state);
    const generation = (this.current?.generation ?? 0) + Number(rotated);
    return this.current = { identity, state, generation };
  }

  private async check() {
    const { request } = await import('playwright');
    const storageState = await this.seed();
    if (storageState) {
      const api = await request.newContext({ storageState });
      try { return await this.verify(api, false); }
      catch (error) {
        // Never turn a network error, blocked profile or file denial into a login attempt.
        if (!(error instanceof SessionExpired)) throw error;
      } finally { await api.dispose(); }
    }
    const denied = () => new GatewayError('AUTH_REQUIRED',
      'Automatic sign-in failed. Check the account, password file (0600) and login policy. Wait one minute before retrying.');
    if (Date.now() < this.retryAfter) throw denied();
    const api = await request.newContext();
    try {
      await passwordLogin(api, this.site, this.email, await passwordFrom(this.passwordFile));
      const login = await this.verify(api, true);
      this.retryAfter = 0;
      return login;
    } catch (error) {
      this.retryAfter = Date.now() + 60_000;
      if (error instanceof GatewayError) throw error;
      throw denied();
    } finally { await api.dispose(); }
  }
}
