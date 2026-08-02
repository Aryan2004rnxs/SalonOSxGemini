/**
 * Design-review screenshots. Not part of the build; run by hand:
 *   node scripts/shoot.mjs
 *
 * Shoots the harness and the two routes that render without a database at the three
 * widths that matter: 320 (the quality floor), 390 (an actual phone), 1280 (desktop).
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

// Resolved from wherever playwright happens to live rather than added to package.json:
// a screenshot script is not a dependency of the product, and the portal's lockfile is
// pinned deliberately (jose@5, next 16) — nothing goes into it for a review tool.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_PATH ?? 'playwright');

const OUT = 'screenshots';
const BASE = 'http://localhost:3100';

const SHOTS = [
  { path: '/design-harness', name: 'salon' },
  { path: '/', name: 'home' },
  { path: '/no-such-salon', name: '404' },
];

const WIDTHS = [
  { w: 320, h: 900, tag: '320' },
  { w: 390, h: 844, tag: '390' },
  { w: 1280, h: 1000, tag: 'desk' },
];

mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();

for (const { w, h, tag } of WIDTHS) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();

  for (const { path, name } of SHOTS) {
    await page.goto(BASE + path, { waitUntil: 'networkidle', timeout: 60000 });
    // Fonts are display:swap — without this the shot can catch the fallback face.
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1200); // let the .rise stagger finish
    await page.screenshot({ path: `${OUT}/${name}-${tag}.png`, fullPage: true });
    console.log(`${name}-${tag}.png`);
  }

  await ctx.close();
}

await browser.close();
