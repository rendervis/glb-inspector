// D1 (task 20.3): a run that carries a position change the USER asked for (anchor / Move / Fix units) offers its verified copy even when
// the copy is not smaller. Real transform engine and real verifier (Node); only the worker ports are in-process.
// A size-only run still keeps the original when nothing is smaller.
// **Validates: Requirements 8.3, 8.4**
import { describe, expect, it } from 'vitest';
import { buildSideTableGlb } from '../../scripts/glbBuilder.mjs';
import { resolveBuffers } from '../analysis/accessors';
import { imageBytes } from '../analysis/images';
import { measureGlb } from '../analysis/measure';
import { readSourceModel } from '../analysis/source';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { parseGlbContainer } from '../glb';
import { profileById } from '../profiles/data';
import { DEFAULT_BUDGETS } from '../settings';
import { anchorPlacement, anchorPoint, defaultSceneRoots, type PlacementChoice } from './placement';
import type { OptimizeRunner, TransformReply, TransformRequest } from './protocol';
import { planRun } from './runPlan';
import { OptimizeSession, type OptimizeStartInput } from './session';
import { FakePort, fakeTimers, flush } from './testKit';
import { listTextureRows } from './textureUsage';
import { optimizeGlb, scanGlb } from './transform';
import { createVerifier, type OriginalFacts, type VerifyResult } from './verify';

const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const realAnalysis: StartAnalysis = (buffer) => {
  let cancelled = false;
  return { result: measureGlb(buffer, { validate: runKhronosValidator, isCancelled: () => cancelled }), cancel: () => { cancelled = true; } };
};
const sideTable = (): Uint8Array => new Uint8Array(buildSideTableGlb());

const runner: OptimizeRunner = {
  transformWorker: () => {
    const port = new FakePort<TransformRequest, TransformReply>();
    const post = port.post.bind(port);
    port.post = (m) => {
      post(m);
      void (async () => {
        await Promise.resolve();
        if (m.type === 'scan') { const s = scanGlb(new Uint8Array(m.bytes)); port.emit(s.ok ? { type: 'scan-ok' } : { type: 'scan-refused', error: s.error }); return; }
        const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, ...(m.placement ? { placement: m.placement } : {}) });
        if (!r.ok) port.emit({ type: 'failed', error: r.error });
        else port.emit({ type: 'transformed', bytes: ab(r.output), report: r.report });
      })();
    };
    return port;
  },
  resizeWorker: () => { throw new Error('no resize expected'); },
};

async function runSession(input: Uint8Array, choice: PlacementChoice | null, cleanup: boolean) {
  const buffer = ab(input);
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad glb');
  const { json, binChunk } = parsed.container;
  const buffers = resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null);
  const images = readSourceModel(json).images;
  const bytesOf = (i: number) => (images[i] ? imageBytes(json, buffers, images[i]!) : null);
  const rows = listTextureRows(json, bytesOf);
  const measurements = await measureGlb(buffer, { validate: runKhronosValidator });
  const bounds = measurements.metrics!.bounds!;
  const roots = defaultSceneRoots(json)!;
  const plan = planRun({
    budgets: { ...DEFAULT_BUDGETS, maxTextureDimension: 8192 }, profile: profileById('custom'), rows, originalBytes: buffer.byteLength, renderedTriangles: 1000,
    cleanup: { dedup: cleanup, prune: cleanup }, floor: 'keep', overrides: new Map(), resizeAvailable: true, ...(choice ? { placement: choice } : {}),
  });
  const fix = choice ? anchorPlacement(bounds, choice.anchor, choice.move, choice.unitFactor)! : null;
  const facts: OriginalFacts = { bytes: buffer, fileName: 'side-table.glb', measurements };
  const verify = createVerifier({
    controller: { attachOptimized: (async () => ({})) as never }, startAnalysis: realAnalysis, original: () => facts,
    decompress: async () => ({ ok: false, message: 'not compressed' }),
  });
  const clock = fakeTimers();
  const s = new OptimizeSession<VerifyResult>({
    runner, timers: clock.timers, limits: { runDeadlineMs: 60_000, taskDeadlineMs: 30_000 },
    verify: (o, report, signal, expected, chosen) => verify(o, report, signal, expected, chosen),
    exportAllowed: (v) => v.gate.allowed && v.outputValid,
    urls: { create: () => 'blob:x', revoke: () => {} },
  });
  const start: OptimizeStartInput = {
    fileName: 'side-table.glb', bytes: buffer, dedup: cleanup, prune: cleanup, rows, perTexture: new Map(), imageBytes: bytesOf,
    estimates: { decodedTextureBytes: 100_000, vertices: 500, indices: 1500 },
    plan: { targetBytes: plan.targetBytes, candidates: plan.attempts, originalMeetsAll: plan.originalMeetsAll, floor: 'keep' },
    ...(fix ? { placement: { ...fix, roots, anchor: choice!.anchor, move: choice!.move } } : {}),
  };
  const started = s.start(start);
  for (let i = 0; i < 4000 && s.getState().status === 'running'; i++) await flush();
  return { s, started, bounds, original: buffer.byteLength };
}

describe('D1: a pivot-only run offers a verified copy even when it is not smaller', () => {
  const ceiling: PlacementChoice = { anchor: { kind: 'ceiling' }, move: [0, 0, 0], unitFactor: null };

  it('side table + Ceiling only: done, the gate allows, download is enabled, the top centre is at the origin', async () => {
    const { s, original } = await runSession(sideTable(), ceiling, true);
    const state = s.getState();
    if (state.status !== 'done') throw new Error(`expected done, got ${state.status}`);
    expect(state.result.verification.gate).toEqual({ allowed: true, reasons: [] });
    expect(state.result.output.byteLength).toBeGreaterThanOrEqual(original); // the premise: not smaller
    expect(s.createDownload()).not.toBeNull();
    const at = anchorPoint(state.result.verification.measurements!.metrics!.bounds!, ceiling.anchor)!;
    for (let i = 0; i < 3; i++) expect(Math.abs(at[i]!)).toBeLessThanOrEqual(0.01);
  }, 120000);

  it('the same run with cleanup switched off still produces the copy (a position change is never "nothing to do")', async () => {
    const { s } = await runSession(sideTable(), ceiling, false);
    expect(s.getState().status).toBe('done');
    expect(s.createDownload()).not.toBeNull();
  }, 120000);

  it('a size-only run with nothing smaller keeps the original and offers no download', async () => {
    const { s } = await runSession(sideTable(), null, true);
    const state = s.getState();
    if (state.status === 'done') expect(state.result.output.byteLength).toBeLessThan(state.result.verification.comparison.rows.find((r) => r.id === 'bytes')!.original!);
    else expect(state.status).toBe('unchanged');
    if (state.status === 'unchanged') expect(s.createDownload()).toBeNull();
  }, 120000);
});
