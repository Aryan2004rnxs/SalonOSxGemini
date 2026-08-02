/**
 * Element-level shots. Whole-page captures are too coarse to judge a single notice or
 * the stub bar's internal spacing, and fullPage flattens `position: fixed` into the wrong
 * place. This clips to one element at a time.
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_PATH ?? 'playwright');

const OUT = 'screenshots';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });
const page = await ctx.newPage();
// Next's dev overlay sits bottom-left, exactly on top of the stub bar. Hidden here rather
// than switched off in next.config.ts, which is shared with the real app.
await page.addStyleTag({ content: 'nextjs-portal{display:none!important}' });
await page.goto('http://localhost:3100/design-harness', { waitUntil: 'networkidle' });
await page.addStyleTag({ content: 'nextjs-portal{display:none!important}' });
await page.evaluate(() => document.fonts.ready);

for (const n of [/Global colour/, /Root touch-up/, /Haircut & finish/]) {
  await page.getByRole('button', { name: n }).click();
}
await page.waitForTimeout(2500); // let the availability request fail

// The bar, shot in place — this is the signature element, so it gets looked at alone.
await page.locator('.bar').screenshot({ path: `${OUT}/el-bar.png` });
// The failure notice that used to claim "Fully booked".
await page.locator('.notice--error').screenshot({ path: `${OUT}/el-error.png` });
// The offer note.
await page.locator('.offer').first().screenshot({ path: `${OUT}/el-offer.png` }).catch(async () => {
  await page.getByText(/RUNNING AT THIS SALON/).locator('..').screenshot({ path: `${OUT}/el-offer.png` });
});
// The crown.
await page.locator('.crown').screenshot({ path: `${OUT}/el-crown.png` });

console.log('el-bar, el-error, el-offer, el-crown');
await browser.close();
