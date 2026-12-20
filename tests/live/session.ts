import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, BrowserContextOptions } from '@playwright/test';

/**
 * The live test logins (made directly in D1; they can't sign in through WorkOS). Each one's session
 * cookie is a file outside the repo, `pp_session=<token>`, mode 600. Never print or commit them.
 */
export const CLOUD = 'https://cloud.portable.parts';
const DIR = process.env.PP_TEST_SESSIONS ?? join(homedir(), '.config/portableparts-cloud-test');

export const LOGINS = {
  /** "Sam (design)" (was "Claude test"): its own Free account, and admin of the Team account. */
  a: { file: 'session', name: 'Sam (design)', home: 'ClaudeTest000000000000' },
  /** "Alex (shop)" (was "Claude test 2"): its own Free account, and a member of the Team account. */
  b: { file: 'session2', name: 'Alex (shop)', home: 'ClaudeTest000000000001' },
} as const;
export type LoginKey = keyof typeof LOGINS;
export const TEAM_NAME = 'Claude test team';

export function hasSession(key: LoginKey): boolean {
  return existsSync(join(DIR, LOGINS[key].file));
}

function token(key: LoginKey): string {
  const line = readFileSync(join(DIR, LOGINS[key].file), 'utf8').trim();
  return line.replace(/^pp_session=/, '');
}

/** A browser context signed in as the login. */
export async function signedIn(browser: Browser, key: LoginKey, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext(options);
  await context.addCookies([
    { name: 'pp_session', value: token(key), domain: 'cloud.portable.parts', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
  ]);
  return context;
}

/** Calls the Cloud API with the context's cookie, as the Cloud's own pages do. */
export async function api<T = any>(context: BrowserContext, path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await context.request.fetch(`${CLOUD}${path}`, {
    method,
    headers: { Origin: CLOUD, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json() as Promise<T>;
}

/** Makes the account with this name the session's current one; returns its ID. */
export async function useAccount(context: BrowserContext, name: string): Promise<string> {
  const me = await api(context, '/api/me');
  const account = me.accounts.find((a: { name: string }) => a.name === name);
  if (!account) throw new Error(`The test login isn't in an account called ${name}.`);
  await api(context, '/api/account/switch', 'POST', { id: account.id });
  return account.id;
}

/** Back to the login's own Free account, where other checks expect the session to be. */
export async function goHome(context: BrowserContext, key: LoginKey): Promise<void> {
  await api(context, '/api/account/switch', 'POST', { id: LOGINS[key].home });
}
