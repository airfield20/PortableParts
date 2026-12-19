import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { resolve } from 'node:path';
import { api, goHome, hasSession, signedIn, useAccount, TEAM_NAME, LOGINS } from './session';

/**
 * Live editing on the live Cloud, with two real browsers signed in as two people in the same Team
 * account ("Claude test" and "Claude test 2" in "Claude test team"). It edits only the team's test part.
 */
const PART_TITLE = 'Live check part';
const STEP = resolve('test-files/measure/rounded_plate_mm.step');

const store = (page: Page, read: string) => page.evaluate(`(() => { const s = window.__csvStore.getState(); return ${read}; })()`);

async function openPart(page: Page, id: string) {
  await page.goto(`/p/${id}?author`);
  await page.locator('html[data-ready="true"]').waitFor({ timeout: 60_000 });
  await expect(page.getByTestId('live-chip')).toHaveClass(/\blive\b/, { timeout: 60_000 });
}

/** The team's test part: a real STEP, uploaded through My parts the first time. */
async function testPart(context: BrowserContext): Promise<string> {
  const find = async () => (await api(context, '/api/parts')).parts.find((p: { title: string }) => p.title === PART_TITLE)?.id as string | undefined;
  const found = await find();
  if (found) return found;
  const page = await context.newPage();
  await page.goto('/');
  await page.getByTestId('upload-input').setInputFiles(STEP);
  await page.getByTestId('upload-title').fill(PART_TITLE);
  await page.getByTestId('upload-go').click();
  await expect.poll(find, { timeout: 90_000 }).toBeTruthy();
  await page.close();
  return (await find())!;
}

test.skip(!hasSession('a') || !hasSession('b'), 'The test logins\' session files are missing (tests/live/session.ts).');

test('two people in a Team account see each other and each other\'s note and callout changes', async ({ browser }, info) => {
  const device = info.project.use;
  const a = await signedIn(browser, 'a', device);
  const b = await signedIn(browser, 'b', device);
  try {
    await useAccount(a, TEAM_NAME);
    await useAccount(b, TEAM_NAME);
    const id = await testPart(a);

    const pageA = await a.newPage();
    const pageB = await b.newPage();
    await openPart(pageA, id);
    await openPart(pageB, id);

    // Each sees the other.
    await expect(pageA.getByTestId('live-chip')).toHaveAttribute('title', `Also open by ${LOGINS.b.name}. You see each other's callout and note changes as they happen.`);
    await expect(pageB.getByTestId('live-chip')).toHaveAttribute('title', `Also open by ${LOGINS.a.name}. You see each other's callout and note changes as they happen.`);

    // A types a note; it reaches B.
    const note = `Live check ${new Date().toISOString()}`;
    await pageA.getByTestId('callouts-panel-toggle').click();
    await pageA.getByTestId('notepad-edit').fill(note);
    await expect.poll(() => store(pageB, 's.manifest.notepad'), { timeout: 10_000 }).toBe(note);

    // B adds a callout, renames it, then removes it; A sees each change.
    const cid = `live${Date.now()}`;
    await pageB.evaluate((cid) => (window as any).__csvStore.dispatch({ type: 'callout/add', callout: { id: cid, n: 99, type: 'note', name: 'From the second browser', text: 'From the second browser', value: '', anchor: null, pin: null } }), cid);
    await expect.poll(() => store(pageA, `s.manifest.callouts.find((c) => c.id === ${JSON.stringify(cid)})?.name`), { timeout: 10_000 }).toBe('From the second browser');
    await pageB.evaluate((cid) => (window as any).__csvStore.dispatch({ type: 'callout/update', id: cid, patch: { name: 'Renamed in the second browser' } }), cid);
    await expect.poll(() => store(pageA, `s.manifest.callouts.find((c) => c.id === ${JSON.stringify(cid)})?.name`), { timeout: 10_000 }).toBe('Renamed in the second browser');
    await pageB.evaluate((cid) => (window as any).__csvStore.dispatch({ type: 'callout/remove', id: cid }), cid);
    await expect.poll(() => store(pageA, `s.manifest.callouts.some((c) => c.id === ${JSON.stringify(cid)})`), { timeout: 10_000 }).toBe(false);

    // B leaves; A is alone again.
    await pageB.close();
    await expect(pageA.getByTestId('live-chip')).toHaveAttribute('title', /^Nobody else has this part open/, { timeout: 15_000 });
  } finally {
    await goHome(a, 'a').catch(() => undefined);
    await goHome(b, 'b').catch(() => undefined);
    await a.close();
    await b.close();
  }
});
