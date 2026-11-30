// Post-build guard: the delivered build must contain the optimized header art and must not contain the source PNG.
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const problems = [];
if (existsSync(join(dist, 'assets/haunted-lab-header.png'))) problems.push('dist/assets/haunted-lab-header.png (the 1.3 MB source) was delivered');
for (const f of ['haunted-lab-header-1x.webp', 'haunted-lab-header-2x.webp']) {
  const p = join(dist, 'assets', f);
  if (!existsSync(p)) problems.push(`${f} is missing from dist`);
  else if (statSync(p).size > 150 * 1024) problems.push(`${f} is over 150 KB`);
}
// The optimizer must not pull in the native sharp package or the canvas decoder of ndarray-pixels (stubbed on purpose).
import { readdirSync, readFileSync } from 'node:fs';
for (const f of readdirSync(join(dist, 'assets')).filter((n) => n.endsWith('.js'))) {
  const text = readFileSync(join(dist, 'assets', f), 'utf8');
  for (const marker of ['@img/sharp', 'ndarray-pixels-node', 'sharp-win32', 'sharp.node']) if (text.includes(marker)) problems.push(f + ' contains ' + marker);
}
// Draco decoder/encoder WebAssembly must be served from the app origin, and no codec may reference an external host.
for (const f of ['draco_decoder_gltf.wasm', 'draco_encoder.wasm']) if (!existsSync(join(dist, 'draco', f))) problems.push(`dist/draco/${f} is missing`);
for (const f of readdirSync(join(dist, 'assets')).filter((n) => n.endsWith('.js'))) {
  const text = readFileSync(join(dist, 'assets', f), 'utf8');
  for (const host of ['gstatic', 'unpkg', 'jsdelivr']) if (text.includes(host)) problems.push(f + ' references ' + host);
}
if (problems.length > 0) {
  console.error('check-dist failed:\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log('check-dist: header art delivered as optimized WebP; source PNG not shipped; no sharp or ndarray-pixels loader in the bundle; Draco wasm present in dist/draco; no external codec host.');