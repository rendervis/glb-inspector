// TEMPORARY (task 30.1): exploration run.
import { resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { runHarness } from './browserHarness.mjs';
import { MODEL, OUT, summarize, brief, join } from './_r2lib.mjs';
import { helpers, sleep } from './_r2common.mjs';

const root = resolve(import.meta.dirname, '..');
const src = summarize(new Uint8Array(readFileSync(MODEL)));
console.log('SRC', JSON.stringify(brief(src)));
console.log('PARTS', JSON.stringify(src.prims.map((p) => [p.node, p.tris, p.material, p.uvRange, p.hasTangent, p.err])));
await runHarness({ mode: 'preview', noCsp: false, root, globalTimeoutMs: 15 * 60 * 1000, body: async (ctx) => {
  const h = helpers(ctx);
  await h.loadPage();
  await h.setView(1280, 720);
  const t0 = Date.now();
  await h.openFile(MODEL);
  console.log('loaded in', Date.now() - t0, 'ms');
  console.log('TREE', JSON.stringify(await h.tree()));
  console.log('STRIP', (await h.text('#strip-body')).replace(/\s+/g, ' ').slice(0, 800));
  console.log('EDIT enabled', await ctx.evalJs(`!document.getElementById('opt-edit-detail').disabled`), await ctx.evalJs(`document.getElementById('opt-edit-detail').title`));
  console.log('LAYOUT', JSON.stringify(await h.layout()));
  console.log('SHOT', await h.shot('00-explore-1280'));
  ctx.check('explore done', true);
} });
