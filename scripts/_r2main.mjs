// TEMPORARY (task 30.1): interactive verification driver. Usage: node scripts/_r2main.mjs <phase>[,<phase>...]
import { resolve } from 'node:path';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { runHarness } from './browserHarness.mjs';
import { MODEL, OUT, summarize, brief, join, sha, IDENT, applyUv, uvVsSource, near, fmtV } from './_r2lib.mjs';
import { helpers, sleep } from './_r2common.mjs';
import { phases } from './_r2phases.mjs';

const root = resolve(import.meta.dirname, '..');
const wanted = (process.argv[2] ?? 'A').split(',');
const srcBytes = new Uint8Array(readFileSync(MODEL));
const src = summarize(srcBytes);
await runHarness({ mode: 'preview', noCsp: false, root, globalTimeoutMs: 40 * 60 * 1000, body: async (ctx) => {
  const h = helpers(ctx);
  ctx.listeners.push((m) => { if (m.method === 'Inspector.targetCrashed' || m.method === 'Inspector.detached') console.log('CDP EVENT', m.method, JSON.stringify(m.params ?? {})); });
  const rec = (id, status, method, shot, detail) => {
    const line = JSON.stringify({ id, status, method, shot, detail });
    appendFileSync(join(OUT, 'results.jsonl'), line + '\n');
    console.log(`REC ${status.toUpperCase()} ${id} | ${method} | ${shot ?? '-'} | ${detail}`);
    ctx.check(id, status !== 'fail', detail);
  };
  const env = { ctx, h, rec, src, srcBytes, MODEL, OUT, summarize, brief, join, sha, IDENT, applyUv, uvVsSource, near, fmtV, sleep, writeFileSync, readFileSync };
  for (const name of wanted) {
    console.log(`\n===== PHASE ${name} =====`);
    try { await phases[name](env); } catch (e) { rec(`phase ${name} aborted`, 'blocked', 'driver', null, String(e.stack ?? e).slice(0, 600)); }
  }
} });
