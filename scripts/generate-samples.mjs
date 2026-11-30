// Generates the two original sample GLBs into public/samples (served by `npm run dev` and copied by `npm run build`).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSideTableGlb, buildDenseSideTableGlb } from './glbBuilder.mjs';
import { buildCentimetreTableGlb, buildDefectsDemoGlb, buildLoungeChairGlb, buildOptimizeDemoGlb, buildTiledTableGlb } from './fixtures.mjs';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'samples');
mkdirSync(outDir, { recursive: true });

const samples = [
  ['side-table.glb', buildSideTableGlb()],
  ['side-table-dense.glb', buildDenseSideTableGlb()],
  ['defects-demo.glb', buildDefectsDemoGlb()],
  ['optimize-demo.glb', buildOptimizeDemoGlb()],
  ['lounge-chair.glb', buildLoungeChairGlb()],
  ['table-centimetres-lifted.glb', buildCentimetreTableGlb()],
  ['table-tiled-wood.glb', buildTiledTableGlb()],
];
for (const [name, data] of samples) {
  writeFileSync(join(outDir, name), data);
  console.log(`${name}: ${data.length} bytes (${(data.length / 1048576).toFixed(2)} MiB)`);
}
