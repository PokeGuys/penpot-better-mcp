import { mkdir, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { APIRequestContext, BrowserContext } from 'playwright';
import { z } from 'zod';
import { siteUrl } from './site.js';
import { retryRead, temporaryStatus, TemporaryReadFailure } from './read-retry.js';

export class SessionExpired extends Error {}

type LoginContext = BrowserContext | APIRequestContext;

async function rpc(context: LoginContext, baseUrl: string, name: string, data: object = {}) {
  const api = 'request' in context ? context.request : context;
  const post = (timeout: number) => api.post(siteUrl(baseUrl, 'api/rpc/command/' + name).href, {
    data, headers: { Accept: 'application/json' }, timeout, maxRedirects: 0, maxRetries: 0,
  });
  const response = name === 'get-profile' || name === 'get-access-tokens'
    ? await retryRead(30_000, async (_, remaining) => {
      const reply = await post(remaining);
      if (!temporaryStatus(reply.status())) return reply;
      const after = reply.headers()['retry-after'];
      await reply.dispose();
      throw new TemporaryReadFailure(after);
    }) : await post(30_000);
  if (name === 'get-profile' && response.status() === 401) throw new SessionExpired();
  if (!response.ok()) throw new Error(`Penpot rejected ${name} (HTTP ${response.status()}).`);
  return response;
}

export async function profile(context: LoginContext, baseUrl: string) {
  const user = await (await rpc(context, baseUrl, 'get-profile')).json();
  if (user?.id === '00000000-0000-0000-0000-000000000000') throw new SessionExpired();
  // Only persist an identity that the managed client policy can load again.
  const id = z.uuid().parse(user?.id);
  if (typeof user.email !== 'string' || !user.email.trim()) throw new Error('Sign in again.');
  return { id, email: user.email as string, mcpEnabled: !!user.props?.mcpEnabled };
}

export async function passwordLogin(context: LoginContext, baseUrl: string, email: string, password: string) {
  await rpc(context, baseUrl, 'login-with-password', { email, password });
  const cookies = (await context.storageState()).cookies;
  if (!cookies.some(c => c.name === 'auth-token' && c.value)) throw new Error('Penpot did not issue an auth-token session cookie.');
}

export async function privateFile(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export async function saveSession(context: LoginContext, path: string) {
  await privateFile(path, JSON.stringify(await context.storageState()));
}

/** Explicit first-time setup only; never rotate an existing unexpired MCP key. */
export async function enableMcp(context: LoginContext, baseUrl: string) {
  const tokens = await (await rpc(context, baseUrl, 'get-access-tokens')).json();
  const existing = tokens.find((t: {type: string; expiresAt?: string}) => t.type === 'mcp' && (!t.expiresAt || Date.parse(t.expiresAt) > Date.now()));
  if (!existing) await rpc(context, baseUrl, 'create-access-token', { name: 'MCP', type: 'mcp' });
  if (!(await profile(context, baseUrl)).mcpEnabled) await rpc(context, baseUrl, 'update-profile-props', { props: { mcpEnabled: true } });
}
