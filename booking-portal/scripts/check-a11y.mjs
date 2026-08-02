/**
 * Quality-floor checks the design plan promised but that a screenshot cannot prove:
 * visible keyboard focus, reduced motion resolving to the FINAL state (not the from-state),
 * and no horizontal overflow at 320px.
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_PATH ?? 'playwright');

const URL = 'http://localhost:3100/design-harness';
const browser = await chromium.launch();
let failures = 0;
const fail = (m) => { console.log('FAIL ' + m); failures++; };
const pass = (m) => console.log('ok   ' + m);

// ---- 1. No horizontal overflow at the 320px floor -------------------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 320, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  const o = await page.evaluate(() => {
    // An element wider than the viewport is only a bug if nothing between it and the body
    // scrolls horizontally. The date strip and the gallery are deliberate scrollers, and
    // flagging their children would report the design working as intended.
    const inScroller = (el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if ((ox === 'auto' || ox === 'scroll') && p.scrollWidth > p.clientWidth) return true;
      }
      return false;
    };
    return {
      doc: document.documentElement.scrollWidth,
      win: innerWidth,
      wide: [...document.querySelectorAll('.wrap *')]
        .filter((el) => el.getBoundingClientRect().right > innerWidth + 1 && !inScroller(el))
        .map((el) => el.className + ' @ ' + Math.round(el.getBoundingClientRect().right))
        .slice(0, 6),
    };
  });
  if (o.doc > o.win + 1) fail(`page scrolls sideways at 320px (${o.doc} > ${o.win})`);
  else pass('no horizontal scroll at 320px');
  if (o.wide.length) fail('elements past the right edge inside .wrap: ' + JSON.stringify(o.wide));
  else pass('nothing overflows .wrap at 320px');
  await ctx.close();
}

// ---- 2. Visible keyboard focus on every interactive primitive -------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  /*
   * Focus is reached by pressing Tab, not by calling .focus().
   *
   * :focus-visible is a heuristic the browser applies from HOW focus arrived — a
   * script-driven .focus() after a mouse click does not necessarily qualify, so testing it
   * that way measures the harness rather than the stylesheet. Tabbing is what a keyboard
   * user actually does.
   */
  const checked = [];
  for (const sel of ['.service', '.day', '.crown__action']) {
    const el = page.locator(sel).first();
    if (!(await el.count())) continue;

    // Walk Tab forward until focus lands on this element (bounded, so a missing element
    // cannot hang the run).
    let landed = false;
    await page.evaluate(() => document.body.focus());
    for (let i = 0; i < 60 && !landed; i++) {
      await page.keyboard.press('Tab');
      landed = await el.evaluate((node) => node === document.activeElement);
    }
    if (!landed) { fail(`${sel} is not reachable by Tab`); continue; }

    const vis = await el.evaluate((node) => {
      const s = getComputedStyle(node);
      const w = parseFloat(s.outlineWidth) || 0;
      return {
        outline: w > 0 && s.outlineStyle !== 'none',
        shadow: s.boxShadow !== 'none',
        matches: node.matches(':focus-visible'),
      };
    });
    checked.push([sel, vis]);
    if (!vis.outline && !vis.shadow) fail(`${sel} has no visible focus ring (tabbed)`);
    else pass(`${sel} shows focus on Tab (outline=${vis.outline} focus-visible=${vis.matches})`);
  }
  if (!checked.length) fail('no interactive elements found to test');
  await ctx.close();
}

// ---- 3. Reduced motion lands on the FINAL state ---------------------------------------
// A .rise that animates from opacity:0 must end visible, not stay hidden, when animations
// are suppressed. This is the one reduced-motion bug that makes a page unusable.
{
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  });
  const page = await ctx.newPage();
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);

  const hidden = await page.evaluate(() =>
    [...document.querySelectorAll('.rise, .stub__line, .stub__amount')]
      .filter((el) => {
        const s = getComputedStyle(el);
        return parseFloat(s.opacity) < 0.9 || s.visibility === 'hidden';
      })
      .map((el) => el.className + ' opacity=' + getComputedStyle(el).opacity)
  );
  if (hidden.length) fail('invisible under reduced motion: ' + JSON.stringify(hidden));
  else pass('reduced motion resolves to the final state');

  // The salon name must actually be readable, not just technically present.
  const nameVisible = await page.locator('.crown__name').first().isVisible();
  if (!nameVisible) fail('salon name not visible under reduced motion');
  else pass('salon name visible under reduced motion');
  await ctx.close();
}

await browser.close();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
