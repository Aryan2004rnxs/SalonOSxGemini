// Renders a minimal ink/brass monogram logo for a salon, matching the booking portal's
// "Mirror & Brass" design tokens (booking-portal/DESIGN.md). No photography, no gradients —
// brand_color stays unused per that doc, so this is the one non-photo asset per salon.
const path = require('path');
const sharp = require(path.join(__dirname, '..', 'booking-portal', 'node_modules', 'sharp'));

const INK = '#17130F';
const PAPER = '#F7F5F2';
const BRASS = '#B0813F';

function svg(letter) {
  return `
<svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
  <rect width="512" height="512" fill="${INK}"/>
  <rect x="40" y="40" width="432" height="432" fill="none" stroke="${BRASS}" stroke-width="2"/>
  <text x="256" y="300" font-family="Georgia, 'Times New Roman', serif" font-size="220"
        fill="${PAPER}" text-anchor="middle" font-weight="400">${letter}</text>
  <line x1="176" y1="356" x2="336" y2="356" stroke="${BRASS}" stroke-width="3"/>
</svg>`;
}

async function main() {
  const [, , letter, outPath] = process.argv;
  if (!letter || !outPath) {
    console.error('usage: node generate_logo.cjs <letter> <outPath>');
    process.exit(1);
  }
  await sharp(Buffer.from(svg(letter)))
    .png()
    .toFile(outPath);
  console.log('wrote', outPath);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
