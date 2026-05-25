import sharp from 'sharp';
import { mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dir = dirname(fileURLToPath(import.meta.url));
const pub = resolve(__dir, '../public');
mkdirSync(pub, { recursive: true });

// Block-letter pixel maps (1 = filled, 0 = empty) — 5 cols × 7 rows each
// Matches the thick block style of the ASCII art in the app header
const C = [
  [0,1,1,1,0],
  [1,1,0,0,0],
  [1,0,0,0,0],
  [1,0,0,0,0],
  [1,0,0,0,0],
  [1,1,0,0,0],
  [0,1,1,1,0],
];
const B = [
  [1,1,1,0,0],
  [1,0,0,1,0],
  [1,0,0,1,0],
  [1,1,1,0,0],
  [1,0,0,1,0],
  [1,0,0,1,0],
  [1,1,1,0,0],
];

function makeSvg(size) {
  const pad = Math.round(size * 0.1);       // padding around letters
  const gap = Math.round(size * 0.04);      // gap between C and B
  const cols = 5, rows = 7;
  // letter block fits within (size - 2*pad) wide, (size - 2*pad) tall
  // Two letters side by side with gap
  const totalW = size - pad * 2;
  const totalH = size - pad * 2;
  const px = Math.floor((totalW - gap) / (cols * 2));   // pixel cell size
  const py = Math.floor(totalH / rows);
  const letterW = cols * px;
  const letterH = rows * py;
  const startX = Math.floor((size - (letterW * 2 + gap)) / 2);
  const startY = Math.floor((size - letterH) / 2);

  const rects = [];
  const bx = startX + letterW + gap;

  [[C, startX], [B, bx]].forEach(([letter, ox]) => {
    letter.forEach((row, ri) =>
      row.forEach((cell, ci) => {
        if (!cell) return;
        const x = ox + ci * px;
        const y = startY + ri * py;
        // slight inset for pixel gap look
        rects.push(`<rect x="${x+1}" y="${y+1}" width="${px-2}" height="${py-2}" rx="1" fill="#00ff88"/>`);
      })
    );
  });

  const r = Math.round(size * 0.13);
  const glowRad = Math.round(size * 0.03);

  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="${glowRad}" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <radialGradient id="vg" cx="50%" cy="50%" r="70%">
      <stop offset="0%" stop-color="#0a1a1a"/>
      <stop offset="100%" stop-color="#020808"/>
    </radialGradient>
  </defs>
  <!-- background -->
  <rect width="${size}" height="${size}" rx="${r}" fill="url(#vg)"/>
  <!-- outer border -->
  <rect x="2" y="2" width="${size-4}" height="${size-4}" rx="${r}" fill="none"
    stroke="#00ff88" stroke-width="${Math.max(1.5, size*0.008)}" opacity="0.6"/>
  <!-- inner border -->
  <rect x="${size*0.07}" y="${size*0.07}" width="${size*0.86}" height="${size*0.86}"
    rx="${r*0.4}" fill="none" stroke="#00ff8822" stroke-width="${Math.max(1,size*0.004)}"/>
  <!-- pixel letters with phosphor glow -->
  <g filter="url(#glow)">
    ${rects.join('\n    ')}
  </g>
  <!-- corner pips -->
  <circle cx="${size*0.1}" cy="${size*0.1}" r="${size*0.02}" fill="#00ff8844"/>
  <circle cx="${size*0.9}" cy="${size*0.1}" r="${size*0.02}" fill="#00ff8844"/>
  <circle cx="${size*0.1}" cy="${size*0.9}" r="${size*0.02}" fill="#00ff8844"/>
  <circle cx="${size*0.9}" cy="${size*0.9}" r="${size*0.02}" fill="#00ff8844"/>
</svg>`);
}

for (const size of [192, 512]) {
  await sharp(makeSvg(size), { density: 300 })
    .resize(size, size)
    .png()
    .toFile(`${pub}/icon-${size}.png`);
  console.log(`✓ icon-${size}.png`);
}

await sharp(makeSvg(180), { density: 300 })
  .resize(180, 180)
  .png()
  .toFile(`${pub}/apple-touch-icon.png`);
console.log('✓ apple-touch-icon.png');
