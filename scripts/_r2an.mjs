import { readFileSync } from 'node:fs';
import { MODEL, OUT, summarize, uvVsSource, IDENT } from './_r2lib.mjs';
const src = summarize(new Uint8Array(readFileSync(MODEL)));
const f = process.argv[2];
const o = summarize(new Uint8Array(readFileSync(OUT + '\\' + f)));
for (const p of o.prims) { const s = src.prims.find((q) => q.node === p.node); if (p.tris === s.tris) continue;
  const r = uvVsSource(p, s, IDENT);
  // distribution
  console.log(p.node, 'tris', s.tris, '->', p.tris, 'verts', s.verts, '->', p.verts, 'worst', r.worst.toExponential(2), 'unmatched', r.unmatched, 'uvRange src', JSON.stringify(s.uvRange), 'out', JSON.stringify(p.uvRange));
}

