/**
 * Interactive-state screenshots. The fullPage shots in shoot.mjs only catch the resting
 * page: no services chosen, so no offer note, no stub bar with anything in it, and the
 * day/time sections still in their waiting state. This drives the flow.
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_PATH ?? 'playwright');

const OUT = 'screenshots';
const URL = 'http://localhost:3100/design-harness';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();

for (const { w, h, tag } of [
  { w: 320, h: 900, tag: '320' },
  { w: 390, h: 844, tag: '390' },
  { w: 1280, h: 1000, tag: 'desk' },
]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);

  // Two colour services + a cut: puts the basket inside the 20%-off colour offer AND
  // the flat ₹300 personal offer, so bestOffer() has a real decision to make.
  await page.getByRole('button', { name: /Global colour/ }).click();
  await page.getByRole('button', { name: /Root touch-up/ }).click();
  await page.getByRole('button', { name: /Haircut & finish/ }).click();
  await page.waitForTimeout(900);

  // The offer note sits under the menu; scroll it into frame rather than shooting fullPage,
  // so the fixed stub bar lands where a customer actually sees it.
  await page.getByText(/off/).first().scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/state-offer-${tag}.png` });

  // Slots load from get_branch_availability, which needs the database — so this shows the
  // day strip active and the time section's failure/empty path, which is worth seeing too.
  await page.getByRole('button', { name: /Tuesday|Wednesday|Thursday/ }).first().click().catch(() => {});
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/state-day-${tag}.png`, fullPage: true });

  console.log(`state-offer-${tag}.png, state-day-${tag}.png`);
  await ctx.close();
}

await browser.close();
