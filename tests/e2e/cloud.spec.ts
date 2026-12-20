/**
 * Portable Parts Cloud in the app (owner, 2026-12-14), against a mocked cloud API:
 * - signed in: "Upload to Cloud" in the header packs the open part and uploads package bytes,
 *   then the button becomes "In your Cloud";
 * - signed out: the Share panel ends with the cloud advert (free and Pro);
 * - off our sites the app never contacts the cloud.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync, deflateRawSync } from 'node:zlib';
import type { Page, Route } from '@playwright/test';
import { expect, openApp, openStep, SINGLE_FILE_URL, TEST_FILES, test } from './fixtures';

const CLOUD = 'https://cloud.test';
/** /api/me's account fields (owner, 2026-12-19): a login using its own Free account. */
const OWN = { id: 'A'.repeat(22), name: 'Ana Lima', plan: 'free', role: 'admin' };
const ACCOUNT = { account: { ...OWN, seats: 1 }, accounts: [OWN], invites: [] };
const PAGE_ORIGIN = 'http://127.0.0.1:4174';
const PART_ID = 'AbCdEfGhIjKlMnOpQrStUv';

interface Upload {
  body: Buffer;
  headers: Record<string, string>;
}

async function mockCloud(page: Page, signedIn: boolean): Promise<{ uploads: Upload[]; requests: string[] }> {
  const uploads: Upload[] = [];
  const requests: string[] = [];
  const cors = {
    'Access-Control-Allow-Origin': PAGE_ORIGIN,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, X-Title, X-Visibility, X-Content-Key',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  };
  await page.route(`${CLOUD}/**`, async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    requests.push(`${req.method()} ${url.pathname}`);
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/api/me') {
      return signedIn
        ? route.fulfill({ status: 200, headers: cors, json: { signedIn: true, ...ACCOUNT, username: 'ana', plan: 'free', used: 0, limit: 1e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: { title: 'Default workshop', theme: { id: 'blueprint' } } } })
        : route.fulfill({ status: 401, headers: cors, json: { signedIn: false } });
    }
    if (url.pathname === '/api/parts/lookup') {
      return uploads.length
        ? route.fulfill({ status: 200, headers: cors, json: { id: PART_ID, link: `${CLOUD}/p/${PART_ID}` } })
        : route.fulfill({ status: 404, headers: cors, json: { error: 'Not in your cloud.' } });
    }
    if (url.pathname === '/api/parts' && req.method() === 'POST') {
      uploads.push({ body: req.postDataBuffer() ?? Buffer.alloc(0), headers: req.headers() });
      return route.fulfill({ status: 201, headers: cors, json: { id: PART_ID, link: `${CLOUD}/p/${PART_ID}` } });
    }
    return route.fulfill({ status: 404, headers: cors, json: { error: 'Not found.' } });
  });
  return { uploads, requests };
}

const withCloud = `${SINGLE_FILE_URL}?cloudapi=${encodeURIComponent(CLOUD)}`;

test('a Cloud part shares its edits and exports a self-contained offline viewer', async ({ page, context, browser }, testInfo) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'viewer.html')), 'Build the Cloud screens with npm run build:cloud first.');
  test.setTimeout(90_000);
  const origin = 'https://cloud.portable.parts';
  const part = `${origin}/p/${PART_ID}`;
  const cube = readFileSync(resolve(TEST_FILES, 'golden/v1-brotli-cube.txt'), 'utf8').trim();
  // Serve the built Pages assets locally, including the /p/* rewrite. Mock only the API.
  await context.route(`${origin}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/me') return route.fulfill({ status: 401, json: { signedIn: false } });
    if (pathname === `/api/parts/${PART_ID}`) return route.fulfill({ json: { mine: false } });
    if (pathname === `/api/parts/${PART_ID}/package`) return route.fulfill({ body: Buffer.from(cube.slice(2), 'base64url') });
    const file = pathname.startsWith('/p/') || pathname === '/viewer' ? 'viewer.html' : pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });

  await openApp(page, part);
  await expect(page.getByTestId('my-parts')).toHaveCount(0); // not the visitor's part
  await page.getByTestId('author-mode').click();
  await page.getByTestId('share-open').click();
  const first = await page.getByTestId('share-link').inputValue();
  await page.getByTestId('share-title').fill('Revision C');
  await expect.poll(() => page.getByTestId('share-link').inputValue()).not.toBe(first);
  const link = new URL(await page.getByTestId('share-link').inputValue());
  expect(link.pathname).toBe('/viewer');
  const pending = page.waitForEvent('download');
  await page.getByTestId('share-html').click();
  const output = testInfo.outputPath('Revision C.ppart.html');
  await (await pending).saveAs(output);

  const reader = await context.newPage();
  for (const url of [link.href, part + link.hash]) {
    await openApp(reader, url);
    await expect(reader.getByTestId('file-detected')).toBeVisible();
    expect(await reader.evaluate(() => (window as any).__csvStore.getState().manifest.title)).toBe('Revision C');
  }
  const offline = await browser.newContext({ offline: true });
  try {
    const copy = await offline.newPage();
    await openApp(copy, pathToFileURL(output).href);
    await expect(copy.getByTestId('file-detected')).toBeVisible();
    await copy.getByTestId('tool-box').click();
    await expect(copy.getByTestId('result-value')).toBeVisible();
  } finally {
    await offline.close();
  }
});

test('the owner\'s edits to a Cloud part autosave under the same link; the tab reads Project - Part', async ({ page, context }) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'viewer.html')), 'Build the Cloud screens with npm run build:cloud first.');
  test.setTimeout(90_000);
  const origin = 'https://cloud.portable.parts';
  const cube = readFileSync(resolve(TEST_FILES, 'golden/v1-brotli-cube.txt'), 'utf8').trim();
  const info = { id: PART_ID, title: 'Housing', visibility: 'private', mine: true, bytes: 1000, updatedAt: 1, folderTitle: 'Gearbox', brand: { title: 'Gearbox Co' } };
  const saves: { body: Buffer; headers: Record<string, string> }[] = [];
  await context.route(`${origin}/**`, (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    if (pathname === '/api/me') return route.fulfill({ json: { signedIn: true, ...ACCOUNT, username: 'ana', plan: 'free', used: 1000, limit: 1e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: null } });
    if (pathname === `/api/parts/${PART_ID}` && req.method() === 'PUT') {
      saves.push({ body: req.postDataBuffer() ?? Buffer.alloc(0), headers: req.headers() });
      return route.fulfill({ json: { id: PART_ID, version: 2, link: `${origin}/p/${PART_ID}?v=1` } });
    }
    if (pathname === `/api/parts/${PART_ID}`) return route.fulfill({ json: info });
    if (pathname === `/api/parts/${PART_ID}/package`) return route.fulfill({ body: Buffer.from(cube.slice(2), 'base64url') });
    if (pathname === '/api/parts/lookup') return route.fulfill({ json: { id: PART_ID, link: `${origin}/p/${PART_ID}` } });
    if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
    const file = pathname.startsWith('/p/') || pathname === '/viewer' ? 'viewer.html' : pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });

  await openApp(page, `${origin}/p/${PART_ID}?author`);
  await expect(page.getByTestId('file-detected')).toBeVisible();
  await expect(page).toHaveTitle('Gearbox - Housing');
  // Back to My parts, beside the logo, on the owner's own part.
  await expect(page.getByTestId('my-parts')).toHaveAttribute('href', '/');
  const status = page.getByTestId('cloud-save');
  await expect(status).toHaveText(/Saved/);
  // An edit autosaves 10 seconds later.
  await page.evaluate(() => (window as any).__csvStore.dispatch({ type: 'note/add', note: { id: 'n1', text: 'Deburr all edges.' } }));
  await expect(status).toHaveText(/Unsaved changes/);
  await expect(status).toHaveText(/Saved/, { timeout: 20_000 });
  expect(saves).toHaveLength(1);
  // Hiding the tab saves at once, in the same editing session, without another thumbnail.
  await page.evaluate(() => (window as any).__csvStore.dispatch({ type: 'note/add', note: { id: 'n2', text: 'Break sharp corners.' } }));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => saves.length, { timeout: 5_000 }).toBe(2);
  expect(saves[1].headers['x-save-session']).toBe(saves[0].headers['x-save-session']);
  expect(saves[0].headers['x-save-session']).toMatch(/^[0-9A-Za-z-]{8,64}$/);
  expect(saves[1].headers['content-type']).toBe('application/octet-stream');
  const form = await new Response(new Uint8Array(saves[0].body), { headers: { 'Content-Type': saves[0].headers['content-type'] } }).formData();
  const bytes = new Uint8Array(await (form.get('package') as File).arrayBuffer());
  const container = brotliDecompressSync(bytes.subarray(2));
  const manifest = JSON.parse(container.subarray(4, 4 + container.readUInt32LE()).toString('utf8'));
  expect(manifest.notes).toEqual([{ id: 'n1', text: 'Deburr all edges.' }]);
  // The project's branding is shown, not saved into the part.
  expect(manifest.brand?.title).not.toBe('Gearbox Co');
  expect((form.get('thumbnail') as File).type).toBe('image/jpeg');
});

test('My parts searches and sorts; Account settings downloads all parts as a zip and deletes the login', async ({ page, context }, testInfo) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'viewer.html')), 'Build the Cloud screens with npm run build:cloud first.');
  test.setTimeout(120_000);
  const origin = 'https://cloud.portable.parts';
  const cube = Buffer.from(readFileSync(resolve(TEST_FILES, 'golden/v1-brotli-cube.txt'), 'utf8').trim().slice(2), 'base64url');
  const id = (n: number) => String(n).padStart(22, 'P');
  const folders = [{ id: 'F'.repeat(22), title: 'Gearbox', brand: null }];
  const parts = [
    { id: id(1), title: 'Housing', visibility: 'private', mine: true, bytes: 3000, updatedAt: 3, folderId: folders[0].id },
    { id: id(2), title: 'Bracket', visibility: 'public', mine: true, bytes: 9000, updatedAt: 2, folderId: null },
    { id: id(3), title: 'Axle', visibility: 'public', mine: true, bytes: 1000, updatedAt: 1, folderId: null, expiresAt: Date.now() + 2.5 * 86_400_000 },
  ];
  let deleted = false;
  await context.route(`${origin}/**`, (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    if (pathname === '/api/me' && req.method() === 'DELETE') {
      const { email } = JSON.parse(req.postData() ?? '{}');
      if (email !== 'ana@example.com') return route.fulfill({ status: 403, json: { error: "That email doesn't match this account." } });
      deleted = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (pathname === '/api/me') return route.fulfill({ json: { signedIn: true, ...ACCOUNT, username: 'Ana Lima', email: 'ana@example.com', plan: 'free', used: 13000, limit: 1e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: null } });
    if (pathname === '/api/parts') return route.fulfill({ json: { parts, folders, used: 13000, limit: 1e9 } });
    if (pathname === '/api/account') return route.fulfill({ json: { ...ACCOUNT.account, minSeats: 2, maxSeats: 10, used: 13000, limit: 1e9, brand: null, members: [{ id: OWN.id, name: 'Ana Lima', email: 'ana@example.com', role: 'admin', joinedAt: 1, you: true }], invites: [], link: null } });
    const m = /^\/api\/parts\/(\w{22})(\/package)?$/.exec(pathname);
    if (m && m[2]) return route.fulfill({ body: cube });
    if (m) return route.fulfill({ json: { ...parts.find((p) => p.id === m[1]), sha: 'c'.repeat(64) } });
    if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    const file = pathname === '/' ? 'index.html' : pathname.startsWith('/p/') || pathname === '/viewer' ? 'viewer.html' : /^\/(login|settings|accounts)$/.test(pathname) ? pathname.slice(1) + '.html' : pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });
  await page.goto(origin + '/');
  const titles = () => page.getByTestId('part-row').locator('.part-title > span:last-child').allTextContents();
  await expect.poll(titles).toEqual(['Housing', 'Bracket', 'Axle']);

  // A free file due for deletion within a week: a warning with its date, and a download (owner: no email).
  const warning = page.getByTestId('expiry-warning');
  await expect(warning).toContainText('A part will be deleted within 7 days.');
  await expect(warning).toContainText('Axle');
  await expect(warning).toContainText('(in 3 days)');
  await expect(page.getByTestId('expiring-date')).toHaveCount(1);
  await expect(page.getByTestId('expiring-date')).toContainText('in 3 days');
  const saving = page.waitForEvent('download');
  await page.getByTestId('download-expiring').click();
  expect((await saving).suggestedFilename()).toBe('Axle.ppart.html');
  // Sort by name (projects stay on top), then by size.
  await page.getByTestId('parts-sort').selectOption('name');
  await expect.poll(titles).toEqual(['Housing', 'Axle', 'Bracket']);
  await page.getByTestId('parts-sort').selectOption('size');
  await expect.poll(titles).toEqual(['Housing', 'Bracket', 'Axle']);
  // Search by part name, and by project name.
  await page.getByTestId('parts-search').fill('brack');
  await expect.poll(titles).toEqual(['Bracket']);
  await expect(page.getByTestId('folder-row')).toHaveCount(0);
  await page.getByTestId('parts-search').fill('hous'); // a part inside a project, by its own name
  await expect.poll(titles).toEqual(['Housing']);
  await expect(page.getByTestId('folder-row')).toHaveCount(1);
  await page.getByTestId('parts-search').fill('gearbox');
  await expect.poll(titles).toEqual(['Housing']);
  await page.getByTestId('parts-search').fill('zzz');
  await expect(page.getByTestId('no-match')).toBeVisible();
  await page.getByTestId('parts-search').fill('');

  // Account settings, from the side card: download all parts, a zip with a folder per project.
  await page.getByTestId('settings-card').click();
  await page.waitForURL(origin + '/settings');
  await expect(page.getByTestId('settings-account')).toContainText('Free plan');
  await expect(page.getByTestId('settings-members')).toHaveCount(0); // Free: no members section
  const waiting = page.waitForEvent('download');
  await page.getByTestId('download-all').click();
  const zipPath = testInfo.outputPath('all.zip');
  await (await waiting).saveAs(zipPath);
  const listing = JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({n: z.getinfo(n).file_size for n in z.namelist()}))', zipPath], { encoding: 'utf8' }));
  expect(Object.keys(listing).sort()).toEqual(['Axle.ppart.html', 'Bracket.ppart.html', 'Gearbox/Housing.ppart.html']);
  for (const size of Object.values(listing) as number[]) expect(size).toBeGreaterThan(1_000_000);

  // Delete my login: another email is refused; the login's email signs out to the sign-in page.
  await expect(page.getByTestId('settings-login')).toContainText('ana@example.com');
  await page.getByTestId('delete-login').click();
  await expect(page.getByRole('dialog')).toContainText('Type your email, ana@example.com, to confirm');
  await page.getByTestId('confirm-typed').fill('someone@example.com');
  await page.getByTestId('confirm-delete').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText("That email doesn't match this account.");
  await page.getByTestId('confirm-typed').fill('ana@example.com');
  await page.getByTestId('confirm-delete').click();
  await page.waitForURL(origin + '/login');
  expect(deleted).toBe(true);
});

test('sign-in and Create account go through WorkOS', async ({ page, context }) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'login.html')), 'Build the Cloud screens with npm run build:cloud first.');
  const origin = 'https://cloud.portable.parts';
  const starts: { body: string; origin: string | undefined }[] = [];
  let signedIn = false;
  // The Worker answers with 303 redirects. Playwright doesn't intercept the request that follows a
  // redirect it fulfilled (it would reach the live site), so the stand-in forwards with a refresh.
  const go = (route: Route, to: string) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta http-equiv="refresh" content="0;url=${to}">` });
  await context.route(`${origin}/**`, (route) => {
    const req = route.request();
    const url = new URL(req.url());
    // The Worker's side, simulated: start → (WorkOS) → callback. The first attempt comes back expired.
    if (url.pathname === '/api/auth/start' && req.method() === 'POST') {
      starts.push({ body: req.postData() ?? '', origin: req.headers()['origin'] });
      return go(route, starts.length === 1 ? '/login?error=expired' : '/api/auth/callback?code=c&state=s');
    }
    if (url.pathname === '/api/auth/callback') {
      signedIn = true;
      return go(route, '/');
    }
    if (url.pathname === '/api/me') {
      return signedIn
        ? route.fulfill({ json: { signedIn: true, ...ACCOUNT, username: 'Ana Lima', email: 'ana@example.com', plan: 'free', used: 0, limit: 1e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: null } })
        : route.fulfill({ status: 401, json: { signedIn: false } });
    }
    if (url.pathname === '/api/parts') return route.fulfill({ json: { parts: [], folders: [], used: 0, limit: 1e9 } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    const file = url.pathname === '/' ? 'index.html' : url.pathname === '/login' ? 'login.html' : url.pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });

  // The real page's CSP must let the form's redirect reach WorkOS: Chrome applies form-action to every
  // redirect after a submit (the stand-in above forwards with a refresh, which form-action doesn't cover).
  const headers = readFileSync(resolve(site, '_headers'), 'utf8');
  const loginCsp = headers.split(/\n(?=\S)/).find((block) => block.startsWith('/login'))!;
  expect(loginCsp).toMatch(/form-action 'self' https:\/\/api\.workos\.com https:\/\/portable-parts\.authkit\.app;/);

  await page.goto(origin + '/login');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
  await expect(page.locator('input')).toHaveCount(0); // no password, no invitation code
  await expect(page.getByTestId('signin-continue')).toBeVisible();
  await expect(page.getByTestId('signup-continue')).toBeVisible();

  // A problem comes back to this page with a plain message.
  await page.getByTestId('signin-continue').click();
  await page.waitForURL(origin + '/login?error=expired');
  await expect(page.getByTestId('auth-error')).toContainText('took too long');
  expect(starts[0]).toEqual({ body: '', origin });

  // Create account asks WorkOS for its sign-up screen, then lands in My parts.
  await page.getByTestId('signup-continue').click();
  await page.waitForURL(origin + '/');
  expect(starts[1].body).toBe('signup=1');
  await expect(page.getByTestId('account-switcher')).toHaveText('Ana Lima');
});

test('My parts opens the author view and shares a complete viewer file from a legacy package', async ({ page, context, browser }, testInfo) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'viewer.html')), 'Build the Cloud screens with npm run build:cloud first.');
  test.setTimeout(90_000);
  const origin = 'https://cloud.portable.parts';
  const part = { id: PART_ID, title: 'Shared cube', visibility: 'public', mine: true, bytes: 1000, updatedAt: 1 };
  const step = readFileSync(resolve(TEST_FILES, 'cube_hole_AP214IS.step'));
  const pdf = readFileSync(resolve(TEST_FILES, 'prints/flange_drawing.pdf'));
  const printUrl = origin + '/attached-print.pdf';
  const manifest = Buffer.from(JSON.stringify({
    v: 1, title: part.title, units: { display: 'mm', decimals: 3 },
    files: [
      { id: 'step', name: 'cube.step', type: 'step', bytes: step.length },
      { id: 'print', name: 'attached-print.pdf', type: 'pdf', bytes: pdf.length, url: printUrl },
    ],
  }));
  const container = Buffer.concat([manifest, step].flatMap((block) => {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(block.length);
    return [length, block];
  }));
  const bytes = Buffer.concat([Buffer.from([1, 0]), deflateRawSync(container)]);
  await context.route(`${origin}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/me') return route.fulfill({ json: { signedIn: true, ...ACCOUNT, username: 'ana', plan: 'free', used: 1000, limit: 1e9 } });
    if (pathname === '/api/parts') return route.fulfill({ json: { parts: [part], folders: [] } });
    if (pathname === `/api/parts/${PART_ID}`) return route.fulfill({ json: part });
    if (pathname === `/api/parts/${PART_ID}/package`) return route.fulfill({ body: bytes });
    if (pathname === '/attached-print.pdf') return route.fulfill({ body: pdf, contentType: 'application/pdf' });
    if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
    const file = pathname === '/' ? 'index.html' : pathname.startsWith('/p/') ? 'viewer.html' : pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });

  await page.goto(origin);
  await page.getByRole('link', { name: part.title }).click();
  await expect(page.getByTestId('file-detected')).toBeVisible();
  await expect(page.getByTestId('open-files')).toBeVisible();

  await page.goto(origin);
  await page.getByRole('button', { name: 'Share ' + part.title }).click();
  const link = await page.getByLabel('Viewer link').inputValue();
  expect(link).toBe(`${origin}/p/${PART_ID}?v=0`); // tagged with updatedAt (1 ms here)
  const waiting = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Complete file' }).click();
  const filename = testInfo.outputPath('Shared cube.ppart.html');
  await (await waiting).saveAs(filename);

  await openApp(page, link);
  await expect(page.getByTestId('author-mode')).toBeVisible();
  const offline = await browser.newContext({ offline: true });
  try {
    const view = await offline.newPage();
    await openApp(view, pathToFileURL(filename).href);
    await expect(view.getByTestId('author-mode')).toBeVisible();
    await view.getByTestId('tab-attached-print.pdf').click();
    await expect(view.locator('[data-testid=pdf-page][data-rendered="1"]')).toBeVisible();
  } finally {
    await offline.close();
  }
});

test('accounts: the chooser, the switcher, Account settings, a new Team account, and joining by link', async ({ page, context }) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'accounts.html')), 'Build the Cloud screens with npm run build:cloud first.');
  test.setTimeout(90_000);
  const origin = 'https://cloud.portable.parts';
  const id = (c: string) => c.repeat(22);
  const TOKEN = 'T'.repeat(32);
  type Acct = { id: string; name: string; plan: string; role: string; seats: number };
  // The Worker, simulated: one login in two accounts, an invitation, and an invite link to a third.
  const state = {
    signedIn: true,
    current: null as string | null,
    accounts: [
      { id: id('A'), name: 'Ana Lima', plan: 'free', role: 'admin', seats: 1 },
      { id: id('B'), name: 'Acme Machining', plan: 'team', role: 'member', seats: 3 },
    ] as Acct[],
    invites: [{ id: id('I'), account: 'Bolt Works', invitedBy: 'Bo' }],
    pending: [] as { id: string; email: string; expiresAt: number }[],
    link: null as { expiresAt: number } | null,
  };
  const acct = () => state.accounts.find((a) => a.id === state.current) ?? null;
  const list = (a: Acct) => ({ id: a.id, name: a.name, plan: a.plan, role: a.role });
  const me = () => {
    const a = acct();
    const base = { signedIn: true, username: 'Ana Lima', email: 'ana@example.com', account: a, accounts: state.accounts.map(list), invites: state.invites };
    return a ? { ...base, plan: a.plan, used: 2000, limit: a.seats * 1e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: null } : base;
  };
  const settings = () => {
    const a = acct()!;
    return { ...a, minSeats: 2, maxSeats: 10, used: 2000, limit: a.seats * 1e9, brand: null, link: state.link, invites: state.pending,
      members: [{ id: id('L'), name: 'Ana Lima', email: 'ana@example.com', role: a.role, joinedAt: 1, you: true }] };
  };
  const use = (accountId: string) => { state.current = accountId; };
  await context.route(`${origin}/**`, (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    const data = () => JSON.parse(req.postData() ?? '{}');
    if (pathname === '/api/me') return state.signedIn ? route.fulfill({ json: me() }) : route.fulfill({ status: 401, json: { signedIn: false } });
    if (pathname === '/api/account/switch') { use(data().id); return route.fulfill({ json: { id: data().id } }); }
    if (pathname === '/api/parts') {
      const team = acct()?.plan === 'team';
      return route.fulfill({ json: { parts: team ? [{ id: id('P'), title: 'Spindle', visibility: 'private', mine: true, bytes: 2000, updatedAt: 1, expiresAt: Date.now() + 80 * 86_400_000, uploadedBy: 'Ben Ortiz' }] : [], folders: [], used: 2000, limit: 1e9, plan: acct()?.plan } });
    }
    if (pathname === '/api/account') return route.fulfill({ json: settings() });
    if (pathname === '/api/accounts') {
      const made = { id: id('N'), name: data().name, plan: 'team', role: 'admin', seats: data().seats };
      state.accounts.push(made);
      use(made.id);
      return route.fulfill({ status: 201, json: { id: made.id } });
    }
    if (pathname === '/api/account/invites') { state.pending.push({ id: id('V'), email: data().email, expiresAt: Date.now() + 7 * 86_400_000 }); return route.fulfill({ status: 201, json: { id: id('V') } }); }
    if (pathname === '/api/account/link') { state.link = { expiresAt: Date.now() + 7 * 86_400_000 }; return route.fulfill({ status: 201, json: { link: `${origin}/join#${'K'.repeat(32)}`, ...state.link } }); }
    if (pathname === '/api/join/preview') return data().token === TOKEN ? route.fulfill({ json: { account: 'Gear Co', member: false } }) : route.fulfill({ status: 404, json: { error: 'This invite link has expired or was turned off. Ask for a new one.' } });
    if (pathname === '/api/join') {
      state.accounts.push({ id: id('G'), name: 'Gear Co', plan: 'team', role: 'member', seats: 4 });
      use(id('G'));
      return route.fulfill({ json: { id: id('G') } });
    }
    if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
    const file = pathname === '/' ? 'index.html' : pathname === '/join' ? 'accounts.html' : /^\/(login|settings|accounts)$/.test(pathname) ? pathname.slice(1) + '.html' : pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });

  // No account chosen yet: My parts sends you to Which account?, with the invitation on top.
  await page.goto(origin + '/');
  await page.waitForURL(origin + '/accounts');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Which account?');
  await expect(page.getByTestId('invite')).toContainText('Bolt Works');
  await expect(page.getByTestId('invite')).toContainText('Bo invited you');
  await expect(page.getByTestId('choose-account')).toHaveText([/Ana Lima.*Free plan/, /Acme Machining.*Team plan · Member/]);
  await page.getByTestId('choose-account').filter({ hasText: 'Acme Machining' }).click();
  await page.waitForURL(origin + '/');

  // My parts for the Team account: who uploaded each part, and the Team storage line.
  const switcher = page.getByTestId('account-switcher');
  await expect(switcher).toHaveText('Acme Machining');
  await expect(page.getByTestId('uploaded-by')).toHaveText('Uploaded by Ben Ortiz');
  await expect(page.getByRole('region', { name: 'Storage' })).toContainText('Team plan: 3 seats, 1 GB each during the preview.');

  // The switcher: the accounts, Account settings, Sign out. Switching reloads My parts.
  await switcher.click();
  const menu = page.getByTestId('account-menu');
  await expect(menu).toContainText('Signed in as ana@example.com');
  await expect(menu.getByTestId('switch-account')).toHaveCount(2);
  await expect(menu.getByTestId('sign-out')).toBeVisible();
  await menu.getByTestId('switch-account').filter({ hasText: 'Ana Lima' }).click();
  await expect(switcher).toHaveText('Ana Lima');
  await expect(page.getByText('No parts yet')).toBeVisible();

  // Account settings: create a Team account; its Members section invites by email and makes a link.
  await switcher.click();
  await page.getByTestId('open-settings').click();
  await page.waitForURL(origin + '/settings');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Account settings');
  await page.getByTestId('create-team').click();
  await page.getByTestId('team-name').fill('Night Shift');
  await page.getByTestId('team-seats').fill('4');
  await page.getByTestId('team-create').click();
  await expect(switcher).toHaveText('Night Shift');
  const members = page.getByTestId('settings-members');
  await expect(members).toContainText('1 of 4 seats in use');
  await page.getByTestId('invite-email').fill('cy@example.com');
  await page.getByTestId('invite-send').click();
  await expect(members.getByTestId('pending-invite')).toContainText('cy@example.com');
  await expect(members).toContainText('2 of 4 seats in use');
  await page.getByTestId('make-link').click();
  await expect(page.getByTestId('invite-link')).toHaveValue(`${origin}/join#${'K'.repeat(32)}`);

  // An invite link opened signed out: sign in first, then it comes back to the question.
  state.signedIn = false;
  await page.goto(`${origin}/join#${TOKEN}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Join Gear Co?');
  await page.getByTestId('join-signin').click();
  await page.waitForURL(origin + '/login');
  state.signedIn = true;
  // My parts sends the browser on to the waiting invite link, which can cut this navigation short.
  await page.goto(origin + '/').catch(() => undefined);
  await page.waitForURL(`${origin}/join#${TOKEN}`);
  await page.getByTestId('join-confirm').click();
  await page.waitForURL(origin + '/');
  await expect(switcher).toHaveText('Gear Co');
  // The link was used: My parts no longer sends you back to it.
  await page.reload();
  await expect(switcher).toHaveText('Gear Co');
  await expect(page).toHaveURL(origin + '/');
});

test('Move to another account: a part moves keeping its link, or is copied', async ({ page, context }) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'index.html')), 'Build the Cloud screens with npm run build:cloud first.');
  const origin = 'https://cloud.portable.parts';
  const team = { id: 'T'.repeat(22), name: 'Acme Machining', plan: 'team', role: 'member' };
  const transfers: { path: string; body: unknown }[] = [];
  let parts = [{ id: 'P'.repeat(22), title: 'Housing', visibility: 'private', mine: true, bytes: 3000, updatedAt: 3, folderId: null, expiresAt: Date.now() + 80 * 86_400_000 }];
  await context.route(`${origin}/**`, (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    if (pathname === '/api/me') return route.fulfill({ json: { signedIn: true, ...ACCOUNT, accounts: [OWN, team], username: 'Ana Lima', email: 'ana@example.com', plan: 'free', used: 3000, limit: 1e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: null } });
    if (pathname === '/api/parts') return route.fulfill({ json: { parts, folders: [], used: 3000, limit: 1e9 } });
    if (pathname.endsWith('/transfer')) {
      transfers.push({ path: pathname, body: JSON.parse(req.postData() ?? '{}') });
      parts = [];
      return route.fulfill({ json: { id: 'P'.repeat(22), account: team.id } });
    }
    if (pathname.endsWith('/versions')) return route.fulfill({ json: { current: 1, keeps: 1, versions: [] } });
    if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ path: resolve(site, pathname === '/' ? 'index.html' : pathname.slice(1)) });
  });
  await page.goto(origin + '/');
  await page.getByRole('button', { name: 'Edit Housing' }).click();
  await page.getByTestId('move-account').locator('summary').click();
  await expect(page.getByTestId('move-target')).toHaveValue(team.id);
  await expect(page.getByTestId('move-start')).toHaveText('Move to Acme Machining');
  await page.getByTestId('move-keep').check();
  await expect(page.getByTestId('move-start')).toHaveText('Copy to Acme Machining');
  await page.getByTestId('move-delete').check();
  await page.getByTestId('move-start').click();
  await expect(page.getByRole('dialog')).toContainText('moves to Acme Machining and leaves this account. Links, saved versions and privacy stay the same');
  await page.getByTestId('transfer-confirm').click();
  await expect(page.getByText('No parts yet')).toBeVisible();
  expect(transfers).toEqual([{ path: `/api/parts/${'P'.repeat(22)}/transfer`, body: { to: team.id, keep: false } }]);
});

test('live editing in a Team account: who else has the part open, and their callout and note changes', async ({ page, context }) => {
  const site = resolve('dist-cloud-site');
  test.skip(!existsSync(resolve(site, 'viewer.html')), 'Build the Cloud screens with npm run build:cloud first.');
  test.setTimeout(90_000);
  const origin = 'https://cloud.portable.parts';
  const cube = readFileSync(resolve(TEST_FILES, 'golden/v1-brotli-cube.txt'), 'utf8').trim();
  const team = { id: 'T'.repeat(22), name: 'Acme Machining', plan: 'team', role: 'member' };
  const info = { id: PART_ID, title: 'Housing', visibility: 'private', mine: true, bytes: 1000, updatedAt: 1 };
  await context.route(`${origin}/**`, (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    if (pathname === '/api/me') return route.fulfill({ json: { signedIn: true, account: { ...team, seats: 3 }, accounts: [team], invites: [], username: 'Ana Lima', email: 'ana@example.com', plan: 'team', used: 1000, limit: 3e9, maxPart: 5e7, limits: { step: 5e7, pdf: 2.5e7, dxf: 2.5e7, image: 1e7 }, brand: null } });
    if (pathname === `/api/parts/${PART_ID}` && req.method() === 'PUT') return route.fulfill({ json: { id: PART_ID, version: 2, link: `${origin}/p/${PART_ID}?v=1` } });
    if (pathname === `/api/parts/${PART_ID}`) return route.fulfill({ json: info });
    if (pathname === `/api/parts/${PART_ID}/package`) return route.fulfill({ body: Buffer.from(cube.slice(2), 'base64url') });
    if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
    const file = pathname.startsWith('/p/') || pathname === '/viewer' ? 'viewer.html' : pathname.slice(1);
    return route.fulfill({ path: resolve(site, file) });
  });
  // The part's room (cloud/src/room.ts), played by the test: Ben already has the part open and has added a callout.
  const fromAna: Record<string, any>[] = [];
  let room!: import('@playwright/test').WebSocketRoute;
  const benCallout = { id: 'ben1', n: 1, kind: 'note', refs: [], anchor: [0, 0, 12], note: 'Check the bore', name: 'Check the bore', severity: 'info', view: { cam: [1, 1, 1], target: [0, 0, 0], ortho: true }, by: 'author' };
  await page.routeWebSocket(`wss://cloud.portable.parts/api/parts/${PART_ID}/live`, (ws) => {
    room = ws;
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m));
      fromAna.push(msg);
      ws.send(JSON.stringify({ t: 'ack', id: msg.id, seq: 10 + fromAna.length }));
    });
    ws.send(JSON.stringify({ t: 'log', epoch: 'e1', you: 'ana', ops: [{ seq: 1, from: 'ben', op: { type: 'callout/add', callout: benCallout } }] }));
    ws.send(JSON.stringify({ t: 'people', people: [{ id: 'ana', name: 'Ana Lima' }, { id: 'ben', name: 'Ben Ortiz' }] }));
  });

  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openApp(page, `${origin}/p/${PART_ID}?author`);
  await expect(page.getByTestId('file-detected')).toBeVisible();
  const chip = page.getByTestId('live-chip');
  await expect(chip).toHaveAttribute('title', /Also open by Ben Ortiz/);
  await expect(chip).toHaveClass(/live/);
  // Ben's callout from before Ana joined.
  await expect.poll(() => page.evaluate(() => (window as any).__csvStore.getState().manifest.callouts?.map((c: any) => c.name))).toEqual(['Check the bore']);

  // Ana's note goes to the room: added through the Notes list; quick edits of one note go as one change.
  if (!(await page.getByTestId('note-add').isVisible())) await page.getByTestId('notes-toggle').click();
  await page.getByTestId('note-add').click();
  await page.getByTestId('note-input').fill('Deburr');
  await page.getByTestId('note-input').press('Enter');
  await expect.poll(() => fromAna.length).toBe(1);
  expect(fromAna[0]).toMatchObject({ t: 'op', op: { type: 'note/add', note: { text: 'Deburr' } } });
  const noteId = fromAna[0].op.note.id;
  await page.evaluate((id) => {
    const store = (window as any).__csvStore;
    for (const text of ['Deburr a', 'Deburr all', 'Deburr all edges.']) store.dispatch({ type: 'note/update', id, text });
  }, noteId);
  await expect.poll(() => fromAna.length).toBe(2);
  expect(fromAna[1]).toMatchObject({ t: 'op', op: { type: 'note/update', id: noteId, text: 'Deburr all edges.' } });
  // Moving the zero waits while someone else has the part open.
  const openPanel = async () => {
    if (!(await page.getByTestId('author-panel').isVisible())) await page.getByTestId('callouts-panel-toggle').click();
  };
  await openPanel();
  await expect(page.getByTestId('zero-box')).toBeDisabled();
  await expect(page.getByTestId('zero-pick')).toBeDisabled();
  await expect(page.getByTestId('zero-blocked')).toHaveText(/^Ben Ortiz also has this part open/);
  // Personal actions stay in this browser.
  await page.evaluate(() => (window as any).__csvStore.dispatch({ type: 'callout/ui', ui: { selected: 'ben1' } }));

  // A broken change from another browser is dropped instead of breaking the page.
  room.send(JSON.stringify({ t: 'op', seq: 19, from: 'ben', op: { type: 'callout/add', callout: { id: 'bad', name: 'No kind or refs' } } }));
  room.send(JSON.stringify({ t: 'op', seq: 20, from: 'ben', op: { type: 'callout/update', id: 'ben1', patch: { refs: null } } }));

  // Ben renames his callout and leaves.
  room.send(JSON.stringify({ t: 'op', seq: 21, from: 'ben', op: { type: 'callout/update', id: 'ben1', patch: { name: 'Check the bore twice' } } }));
  await expect.poll(() => page.evaluate(() => (window as any).__csvStore.getState().manifest.callouts?.[0]?.name)).toBe('Check the bore twice');
  room.send(JSON.stringify({ t: 'people', people: [{ id: 'ana', name: 'Ana Lima' }] }));
  await expect(chip).toHaveText('Live');
  expect(fromAna.length).toBe(2);
  // Ben's change came from the room: it isn't sent back.
  await page.waitForTimeout(400);
  expect(fromAna.length).toBe(2);
  // Alone again: the zero can move.
  await openPanel();
  await expect(page.getByTestId('zero-box')).toBeEnabled();
  await expect(page.getByTestId('zero-blocked')).toHaveCount(0);
  await expect(page.getByTestId('callout-list').locator('li')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test.describe('Portable Parts Cloud in the app', () => {
  test('signed in: Upload to Cloud uploads the package bytes, then shows In your Cloud', async ({ page }) => {
    const cloud = await mockCloud(page, true);
    await openApp(page, withCloud);
    await openStep(page, 'cube_hole_AP214IS.step');
    const background = () => page.evaluate(() => (window as any).__csvViewer.scene.background.getHexString());
    const before = await background();
    await page.getByTestId('cloud-upload').click();
    await expect(page.getByTestId('cloud-dialog')).toContainText('Free plan');
    await page.getByTestId('cloud-title').fill('Cube with hole');
    await page.getByTestId('cloud-public').check();
    await page.getByTestId('cloud-go').click();
    await expect(page.getByTestId('cloud-done')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('cloud-link')).toHaveValue(`${CLOUD}/p/${PART_ID}`);

    expect(cloud.uploads).toHaveLength(1);
    const up = cloud.uploads[0];
    const form = await new Response(new Uint8Array(up.body), { headers: { 'Content-Type': up.headers['content-type'] } }).formData();
    const pkg = form.get('package') as File;
    const thumb = form.get('thumbnail') as File;
    const bytes = new Uint8Array(await pkg.arrayBuffer());
    expect(bytes[0]).toBe(1);
    expect(bytes[1] & 0x0f).toBe(1);
    const container = brotliDecompressSync(bytes.subarray(2));
    const manifest = JSON.parse(container.subarray(4, 4 + container.readUInt32LE()).toString('utf8'));
    expect(manifest.brand).toEqual({ title: 'Default workshop', theme: { id: 'blueprint' } });
    expect(thumb.type).toBe('image/jpeg');
    expect(thumb.size).toBeGreaterThan(100);
    expect(thumb.size).toBeLessThanOrEqual(48 * 1024);
    const dimensions = await page.evaluate(async (data) => {
      const img = await createImageBitmap(new Blob([Uint8Array.from(data)], { type: 'image/jpeg' }));
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
      const result = { width: img.width, height: img.height, corner: [pixels[0], pixels[1], pixels[2]], rendered: pixels.some((channel, i) => i % 4 !== 3 && Math.abs(channel - pixels[i % 4]) > 20) };
      img.close();
      return result;
    }, Array.from(new Uint8Array(await thumb.arrayBuffer())));
    expect(Math.max(dimensions.width, dimensions.height)).toBeLessThanOrEqual(512);
    expect(dimensions.rendered).toBe(true);
    // White background with a blue grid (owner); the open part keeps its own colours.
    for (const channel of dimensions.corner) expect(channel).toBeGreaterThan(235);
    expect(await background()).toBe(before);
    if (process.env.THUMB_OUT) writeFileSync(process.env.THUMB_OUT, new Uint8Array(await thumb.arrayBuffer()));
    expect(up.headers['x-visibility']).toBe('public');
    expect(decodeURIComponent(up.headers['x-title'])).toBe('Cube with hole');
    expect(up.headers['x-content-key']).toMatch(/^[0-9a-f]{64}$/);

    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByTestId('cloud-in')).toBeVisible();
    await expect(page.getByTestId('cloud-upload')).toHaveCount(0);
  });

  test('signed out: no upload button, and the Share panel ends with the cloud advert', async ({ page }) => {
    await mockCloud(page, false);
    await openApp(page, withCloud);
    await openStep(page, 'cube_hole_AP214IS.step');
    await expect(page.getByTestId('cloud-upload')).toHaveCount(0);
    await page.getByTestId('share-open').click();
    const advert = page.getByTestId('cloud-advert');
    await expect(advert).toBeVisible();
    await expect(advert).toContainText('1 GB');
    await expect(advert).toContainText('$3.99 a month or $36 a year');
    await expect(page.getByTestId('cloud-advert-link')).toHaveAttribute('href', 'https://cloud.portable.parts/login');
  });

  test('off our sites the app never contacts the cloud', async ({ page }) => {
    const cloud = await mockCloud(page, true);
    await openApp(page, SINGLE_FILE_URL);
    await openStep(page, 'cube_hole_AP214IS.step');
    await page.getByTestId('share-open').click();
    await expect(page.getByTestId('cloud-advert')).toBeVisible();
    expect(cloud.requests).toEqual([]);
  });
});
