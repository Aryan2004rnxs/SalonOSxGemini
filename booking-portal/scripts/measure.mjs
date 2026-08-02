/** Measures the stub bar against the padding .shell reserves for it. */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_PATH ?? 'playwright');

const browser = await chromium.launch();
for (const w of [320, 390, 1280]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 844 } });
  const page = await ctx.newPage();
  await page.goto('http://localhost:3100/design-harness', { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  for (const n of [/Global colour/, /Root touch-up/, /Haircut & finish/]) {
    await page.getByRole('button', { name: n }).click();
  }
  await page.waitForTimeout(700);

  const m = await page.evaluate(() => {
    const bar = document.querySelector('.bar');
    const shell = document.querySelector('.shell');
    const stub = document.querySelector('.stub');
    const amount = document.querySelector('.stub__amount');
    const cs = getComputedStyle(document.documentElement);
    return {
      barH: bar?.getBoundingClientRect().height ?? null,
      stubH: stub?.getBoundingClientRect().height ?? null,
      amountBottom: amount?.getBoundingClientRect().bottom ?? null,
      viewportH: innerHeight,
      barTop: bar?.getBoundingClientRect().top ?? null,
      reserved: getComputedStyle(shell).paddingBottom,
      token: cs.getPropertyValue('--bar-h').trim(),
    };
  });
  console.log(w, JSON.stringify(m));
  await ctx.close();
}
await browser.close();
