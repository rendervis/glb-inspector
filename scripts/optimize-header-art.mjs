// Builds the delivery images for the header artwork from the supplied transparent PNG.
//   node scripts/optimize-header-art.mjs [--check]
// Output: public/assets/haunted-lab-header-1x.webp and -2x.webp (transparent WebP, trimmed, a few KB each).
// The 1.3 MB source PNG stays in the repository but is removed from dist/ at build time (see vite.config.ts).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'public/assets/haunted-lab-header.png');
const SLOT_HEIGHT = 48; // css px, must match .header-art in src/style.css
const MAX_BYTES = 150 * 1024;
const QUALITY = { quality: 82, alphaQuality: 90, effort: 6 };
const check = process.argv.includes('--check');

if (!existsSync(source)) {
  console.error(`Source artwork not found: ${source}`);
  process.exit(2);
}

// Trim the transparent margin first so the slot is not wasted on empty pixels.
const trimmed = await sharp(source).ensureAlpha().trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 1 }).png().toBuffer();
const meta = await sharp(trimmed).metadata();
const ratio = meta.width / meta.height;
const outputs = [];
for (const scale of [1, 2]) {
  const height = SLOT_HEIGHT * scale;
  const width = Math.round(height * ratio);
  const file = join(root, `public/assets/haunted-lab-header-${scale}x.webp`);
  const buffer = await sharp(trimmed).resize({ width, height, fit: 'fill', kernel: 'lanczos3' }).webp(QUALITY).toBuffer();
  const info = await sharp(buffer).metadata();
  const stats = await sharp(buffer).stats();
  const alphaChannel = stats.channels[3];
  const hasTransparency = info.hasAlpha && alphaChannel && alphaChannel.min < 255;
  if (!hasTransparency) throw new Error(`${file}: the optimized image lost its transparency`);
  if (buffer.length > MAX_BYTES) throw new Error(`${file}: ${buffer.length} bytes is over the ${MAX_BYTES} byte budget`);
  outputs.push({ file, buffer, width, height, scale });
}
for (const o of outputs) {
  if (check) {
    const current = existsSync(o.file) ? readFileSync(o.file) : null;
    if (!current) throw new Error(`${o.file} is missing`);
  } else {
    mkdirSync(dirname(o.file), { recursive: true });
    writeFileSync(o.file, o.buffer);
  }
  console.log(`${o.scale}x  ${o.width} x ${o.height}  ${o.buffer.length} bytes  ${statSync(source).size} bytes source`);
}
console.log(`ratio ${ratio.toFixed(4)}  (use width="${outputs[0].width}" height="${outputs[0].height}")`);