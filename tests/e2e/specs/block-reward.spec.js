// The block reward falls about 3% a month, so a yield stated on 17 Jun 2026 is
// worth less every day. NOW in the fixtures is 14 Nov 2026: ×0.8229.
const { test, expect, openApp, REWARD_FACTOR } = require('../fixtures');

const FREE = { price: 1, diff: 1, elec: 0, fee: 0, growth: 0, trend: 0, horizon: 12, qty: { 5090: 1 }, yields: {}, cost: { 5090: 0 }, live: { price: false, diff: false, growth: false } };

test('today’s reward is on the page, with what it does to the yields', async ({ page }) => {
  await openApp(page);
  await expect(page.locator('#rewardNote')).toHaveText('Block reward: about 2,169 PRL now, 2,636 PRL when the yields were stated (17 Jun 2026), so every yield is counted 18% lower. It keeps falling about 3% a month.');
});

test('the PRL price where mining stops paying uses today’s reward too', async ({ page }) => {
  await openApp(page);
  // $1.152 of electricity ÷ (18.38 × 0.8229 ÷ 1.18 × 0.96 PRL/day) = $0.0936
  await expect(page.locator('#sumBEP')).toHaveText('$0.09');
});

test('the custom GPU form says how to enter what a card earns today', async ({ page }) => {
  await openApp(page);
  await page.click('#addGpuBtn');
  // ×1.18 difficulty ÷ 0.8229 of the reward = 1.43
  await expect(page.locator('#gfToday')).toHaveText('To enter what the GPU earns today, multiply its PRL/day by 1.43.');
  await page.fill('#gfName', 'Today');
  await page.fill('#gfPower', '300');
  await page.fill('#gfYield', String(2 * 1.18 / REWARD_FACTOR));   // earns 2 PRL/day today
  await page.click('#gfSave');
  await expect(page.locator('#rows tr.custom .yv')).toHaveText('2.00');
});

test('the inline yield editor says the same', async ({ page }) => {
  await openApp(page);
  await page.locator('#rows tr[data-id="5090"] .yieldcell').click();
  await expect(page.locator('#rows tr[data-id="5090"] .yieldedit')).toHaveAttribute('title', 'Today’s PRL/day × 1.43 = PRL/day at ×1.00');
});

test.describe('payback', () => {
  // Free power, no fee, $1 PRL and no difficulty growth: only the reward moves.
  test.use({ seedState: FREE, seedStorage: { 'pearlrate:antab': 'roi' } });

  test('the projection lets the reward keep falling', async ({ page }) => {
    await openApp(page);
    const days = Math.round(12 * 30.44);
    const flat = 18.38 * REWARD_FACTOR * days;                      // $5,521 if today's reward lasted
    await expect(page.locator('#roiTiles .tile').nth(2)).toContainText('Net after 12 mo');
    const text = await page.locator('#roiTiles .tile').nth(2).locator('.tv').textContent();
    const net = Number(text.replace(/[^0-9.]/g, ''));
    expect(net / flat).toBeGreaterThan(0.80);
    expect(net / flat).toBeLessThan(0.87);
  });
});
