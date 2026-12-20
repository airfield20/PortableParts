/**
 * Stock planning, step 1 (owner, 2026-12-20): the Stock tab shows the part in a plate, block or
 * round bar, turns it to fit, and gives the room on every side and the volumes. The maths is checked
 * in tests/unit/stock.test.ts; this checks the tab end to end on the 60 × 40 × 10 plate with R5 corners.
 */
import { expect, openApp, openSample, targets, test } from './fixtures';

const plan = (page: import('@playwright/test').Page) => page.evaluate(() => (globalThis as any).__csvStore.getState().manifest.stock);

for (const target of targets) {
  test.describe(`${target.name} build · stock`, () => {
    test('the Stock tab fits the part in a block or a bar', async ({ page }) => {
      await openApp(page, target.url());
      await openSample(page, 'rounded_plate_mm.step');
      await page.getByTestId('tab-stock').click();
      await expect(page.getByTestId('stock-pane')).toBeVisible();
      await expect(page.getByTestId('stock-view').locator('canvas')).toBeVisible();

      // It starts from the leanest block with 1 mm to face a side, and nothing is saved until a change.
      await expect(page.getByTestId('stock-size-0')).toHaveValue('62');
      await expect(page.getByTestId('stock-size-1')).toHaveValue('42');
      await expect(page.getByTestId('stock-size-2')).toHaveValue('12');
      await expect(page.getByTestId('stock-status')).toHaveText('Fits, with room to face every side.');
      await expect(page.getByTestId('stock-room-2')).toHaveText('1.000 mm');
      // 60 × 40 × 10 less four R5 corners: 23,785 mm³ (the mesh's straight segments shave a little off).
      await expect(page.getByTestId('stock-part-volume')).toHaveText(/^23,7[6-8]\d mm³$/);
      await expect(page.getByTestId('stock-volume')).toHaveText('31,248 mm³');
      expect(await plan(page)).toBeUndefined();

      // Thinner stock: it fits, but there's not enough to face.
      await page.getByTestId('stock-size-2').fill('10.5');
      await expect(page.getByTestId('stock-status')).toContainText('less than the facing allowance');
      expect(await plan(page)).toEqual({ shape: 'box', size: [62, 42, 10.5], turn: 0, facing: 1, kerf: 2, grip: 0 });
      await page.getByTestId('stock-size-2').blur();
      await expect(page.getByTestId('stock-recent-size').first()).toHaveText('62 × 42 × 10.5 mm');

      // Stock 12 × 64 × 44: the part has to stand on its side, and Best fit turns it.
      await page.getByTestId('stock-size-0').fill('12');
      await page.getByTestId('stock-size-1').fill('64');
      await page.getByTestId('stock-size-2').fill('44');
      await expect(page.getByTestId('stock-status')).toContainText("Doesn't fit");
      await page.getByTestId('stock-best').click();
      await expect(page.getByTestId('stock-status')).toHaveText('Fits, with room to face every side.');
      await expect(page.getByTestId('stock-turn')).toHaveValue('3');
      await expect(page.getByTestId('stock-best')).toBeDisabled();

      // A round bar: the leanest is along Z, around the rounded corners (Ø 68.31 + 2 mm, rounded up).
      await page.getByTestId('stock-shape-round').click();
      await expect(page.getByTestId('stock-size-0')).toHaveValue('71');
      await expect(page.getByTestId('stock-size-1')).toHaveValue('12');
      await expect(page.getByTestId('stock-turn')).toHaveValue('2');
      await page.getByTestId('stock-size-0').fill('60');
      await expect(page.getByTestId('stock-status')).toContainText("Doesn't fit: the diameter is 8.310 mm short.");
      await page.getByTestId('stock-smallest-use').click();
      await expect(page.getByTestId('stock-size-0')).toHaveValue('71');

      // Back to the model, and the tab is there for the machinist too.
      await page.getByTestId('tab-model').click();
      await expect(page.getByTestId('stock-pane')).toHaveCount(0);
      await page.evaluate(() => (globalThis as any).__csvStore.dispatch({ type: 'mode/set', mode: 'view' }));
      await expect(page.getByTestId('tab-stock')).toBeVisible();
    });

    test('How many: parts from one piece, the cut list, a quantity and sizes compared', async ({ page }) => {
      await openApp(page, target.url());
      await openSample(page, 'rounded_plate_mm.step');
      await page.getByTestId('tab-stock').click();
      await page.getByTestId('stock-size-0').fill('300');
      await page.getByTestId('stock-size-1').fill('100');
      await page.getByTestId('stock-view-yield').click();

      // 62 × 42 × 12 blanks with 2 mm cuts: 4 along 300, 2 across 100.
      await expect(page.getByTestId('stock-count')).toHaveText('8');
      await expect(page.getByTestId('stock-grid')).toContainText('4 × 2 × 1 (length × width × thickness)');
      const cuts = page.getByTestId('stock-cuts').locator('li');
      await expect(cuts).toHaveCount(2);
      await expect(cuts.first()).toHaveText('Cut the stock across its length into 4 blanks 62 mm long: 62 × 100 × 12 mm (4 cuts).');
      await expect(cuts.nth(1)).toHaveText('Cut each of the 4 pieces across its width into 2 blanks 42 mm wide: 62 × 42 × 12 mm (8 cuts).');
      await expect(page.getByTestId('stock-left').locator('li')).toHaveText(['44 × 100 × 12 mm', '4 × 62 × 12 × 12 mm']);
      await expect(page.getByTestId('stock-drawing').locator('.yd-num')).toHaveCount(8);

      // A 50 mm grip at one end costs a column.
      await page.getByTestId('stock-grip').fill('50');
      await expect(page.getByTestId('stock-count')).toHaveText('6');
      await page.getByTestId('stock-grip').fill('0');

      // 130 × 62: two parts lengthwise, three turned; Most parts turns it.
      await page.getByTestId('stock-size-0').fill('130');
      await page.getByTestId('stock-size-1').fill('62');
      await expect(page.getByTestId('stock-count')).toHaveText('2');
      await page.getByTestId('stock-most').click();
      await expect(page.getByTestId('stock-count')).toHaveText('3');
      await expect(page.getByTestId('stock-turn')).toHaveValue('1');

      await page.getByTestId('stock-need').fill('40');
      await expect(page.getByTestId('stock-pieces')).toHaveText('40 parts: 14 pieces of 130 × 62 × 12 mm, 2 spare.');
      const rows = page.getByTestId('stock-compare').locator('tbody tr');
      await expect(rows).toHaveCount(2);
      await expect(rows.first()).toContainText('300 × 100 × 12 mm');
      await expect(rows.first().locator('td')).toHaveText(['8', '53%', '5']);
      await rows.first().getByTestId('stock-compare-use').click();
      await expect(page.getByTestId('stock-count')).toHaveText('8');
      expect(await plan(page)).toMatchObject({ size: [300, 100, 12], kerf: 2, grip: 0, need: 40 });

      // A bar: Ø71 × 12 blanks along Z, 7 from 100 mm.
      await page.getByTestId('stock-shape-round').click();
      await expect(page.getByTestId('stock-count')).toHaveText('1');
      await page.getByTestId('stock-size-1').fill('100');
      await expect(page.getByTestId('stock-count')).toHaveText('7');
      await expect(page.getByTestId('stock-grid')).toContainText('in a row along the bar');
      await expect(page.getByTestId('stock-pieces')).toHaveText('40 parts: 6 pieces of Ø 71 × 100 mm, 2 spare, 600 mm of bar in all.');
    });
  });
}
