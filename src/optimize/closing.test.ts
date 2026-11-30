// Closing round for 0.5.0 (review F1 and F2). The file-size budget must not trade away resolution when the original already
// meets the target, and it must work with both cleanup switches off. The first group runs the REAL transform engine in
// process (only the canvas resize is faked, because it needs a browser), so "cleanup changes nothing" is the engine's own answer.
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { encodePng } from '../../scripts/pngTools.mjs';
import { resolveBuffers } from '../analysis/accessors';
import { imageBytes } from '../analysis/images';
import { readSourceModel } from '../analysis/source';
import { parseGlbContainer } from '../glb';
import { isNoChange } from './noChange';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { profileById } from '../profiles/data';
import { DEFAULT_BUDGETS } from '../settings';
import { planRun } from './runPlan';
import { OptimizeSession, type OptimizeStartInput } from './session';
import { fitDimensions } from './resample';
import { listTextureRows } from './textureUsage';
import { optimizeGlb, scanGlb } from './transform';
import { FakePort, fakeTimers, fixtureInput, flush, STUB_REPORT } from './testKit';

const MiB = 1024 * 1024;
/** The attempts the planner makes (Custom profile, no cap on the largest side) for these textures, this file size and target. */
const planFor = (input: OptimizeStartInput, over: { targetMiB: number; floor: 512 | 1024 | 'keep'; cleanup: boolean; originalBytes?: number }) => planRun({
  budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: over.targetMiB, maxTextureDimension: 8192 }, profile: profileById('custom'), rows: input.rows, originalBytes: over.originalBytes ?? input.bytes.byteLength, renderedTriangles: 1000,
  cleanup: { dedup: over.cleanup, prune: over.cleanup }, floor: over.floor, overrides: new Map(), resizeAvailable: true,
});
interface V { size: number; ok: boolean }

/** Input for a session from any GLB's bytes (the same derivation the application does). */
function inputFor(bytes: Uint8Array, over: Partial<OptimizeStartInput> = {}): OptimizeStartInput {
  const buffer = toArrayBuffer(bytes) as ArrayBuffer;
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad glb');
  const { json, binChunk } = parsed.container;
  const buffers = resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null);
  const images = readSourceModel(json).images;
  const bytesOf = (i: number) => (images[i] ? imageBytes(json, buffers, images[i]!) : null);
  return { fileName: 'chair.glb', bytes: buffer, dedup: true, prune: true, rows: listTextureRows(json, bytesOf), perTexture: new Map(), imageBytes: bytesOf, estimates: { decodedTextureBytes: 100_000, vertices: 500, indices: 1500 }, ...over };
}

/** Real scan and transform in process; resize workers are counted and answer with a third of the bytes. */
function realRunner() {
  const resizeRequests: ResizeRequest[] = [];
  const transformRequests: TransformRequest[] = [];
  const ports: Array<FakePort<unknown, unknown>> = [];
  const runner: OptimizeRunner = {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      const post = port.post.bind(port);
      port.post = (m) => {
        post(m); transformRequests.push(m);
        void (async () => {
          await Promise.resolve();
          if (m.type === 'scan') { const s = scanGlb(new Uint8Array(m.bytes)); port.emit(s.ok ? { type: 'scan-ok' } : { type: 'scan-refused', error: s.error }); return; }
          const resizedImages = new Map(m.resized.map((r) => [r.index, { bytes: new Uint8Array(r.bytes), mimeType: r.mimeType, width: r.width, height: r.height, fromBytes: r.fromBytes }] as const));
          const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, resizedImages });
          if (!r.ok) port.emit({ type: 'failed', error: r.error });
          else { const out = r.output.slice().buffer; port.emit({ type: 'transformed', bytes: out, report: r.report }); }
        })();
      };
      ports.push(port as FakePort<unknown, unknown>);
      return port;
    },
    resizeWorker: () => {
      const port = new FakePort<ResizeRequest, ResizeReply>();
      const post = port.post.bind(port);
      port.post = (m) => {
        post(m);
        if (m.type !== 'resize') return;
        resizeRequests.push(m);
        queueMicrotask(() => {
          // a valid PNG of the size a real resize would give (the real engine checks the size of what it is handed)
          const fit = fitDimensions(m.declared.width, m.declared.height, m.maxDimension);
          const png = encodePng(fit.width, fit.height, new Uint8Array(fit.width * fit.height * 4).fill(200));
          const out = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer;
          port.emit({ type: 'decoded', id: m.id, width: m.declared.width, height: m.declared.height });
          port.emit({ type: 'result', id: m.id, imageIndex: m.imageIndex, bytes: out, mimeType: m.mimeType, width: fit.width, height: fit.height, fromBytes: m.bytes.byteLength, toBytes: out.byteLength });
        });
      };
      ports.push(port as FakePort<unknown, unknown>);
      return port;
    },
  };
  return { runner, resizeRequests, transformRequests, ports };
}

function session(runner: OptimizeRunner, verifyOk: (size: number) => boolean = () => true) {
  const clock = fakeTimers();
  const s = new OptimizeSession<V>({ runner, timers: clock.timers, limits: { runDeadlineMs: 1000, taskDeadlineMs: 500 }, verify: async (o) => ({ size: o.byteLength, ok: verifyOk(o.byteLength) }), exportAllowed: (v) => v.ok });
  return { s, clock };
}
const settle = async (s: OptimizeSession<V>) => { for (let i = 0; i < 400 && s.getState().status === 'running'; i++) await flush(); };
const cleanedLounge = async () => {
  const r = await optimizeGlb(new Uint8Array(buildLoungeChairGlb()), { dedup: true, prune: true });
  if (!r.ok) throw new Error('cleanup refused');
  return r.output;
};

describe('F1: the budget does not lose resolution when the original already meets the target', () => {
  it('reproduction input: cleaning the lounge chair a second time changes nothing (the engine says so)', async () => {
    const once = await cleanedLounge();
    const twice = await optimizeGlb(once, { dedup: true, prune: true });
    expect(twice.ok && isNoChange(twice.report)).toBe(true);
    expect(once.byteLength).toBeLessThan(buildLoungeChairGlb().byteLength);
    expect(once.byteLength).toBeLessThan(MiB);
  });

  it('cleaned lounge, target 1 MiB, lowest allowed 512 px: the original is kept and NO texture is resized', async () => {
    const cleaned = await cleanedLounge();
    const input = inputFor(cleaned);
    // A plan for a file that does NOT meet the target has the 512 px attempt (Oak is 1024 px); the session must still refuse to use it.
    const candidates = planFor(input, { targetMiB: 1, floor: 512, cleanup: true, originalBytes: 5 * MiB }).attempts;
    expect(candidates.map((c) => c.maxSide)).toEqual([null, 512]);
    const run = realRunner();
    const { s } = session(run.runner);
    expect(s.start({ ...input, plan: { targetBytes: MiB, candidates } }).started).toBe(true);
    await settle(s);
    const st = s.getState();
    expect(st.status).toBe('unchanged');
    if (st.status !== 'unchanged') return;
    expect(run.resizeRequests).toHaveLength(0); // no resize worker was asked to resize anything
    expect(st.budget).toMatchObject({ met: true, chosen: null, targetBytes: MiB });
    expect(st.budget!.attempts.map((a) => a.maxSide)).toEqual([null]); // the 512 px attempt never ran
    expect(st.reasons?.[0]).toMatch(/^Original already meets the target/);
    expect(st.kept).toBeNull();
  });
});

describe('F1: cases around "the original already meets the target" (stubbed engine sizes)', () => {
  function stubbed(sizes: number[], report = STUB_REPORT) {
    const resizeRequests: ResizeRequest[] = [];
    const transformRequests: TransformRequest[] = [];
    let n = 0;
    const runner: OptimizeRunner = {
      transformWorker: () => {
        const port = new FakePort<TransformRequest, TransformReply>();
        const post = port.post.bind(port);
        port.post = (m) => { post(m); transformRequests.push(m); queueMicrotask(() => { if (m.type === 'scan') port.emit({ type: 'scan-ok' }); else port.emit({ type: 'transformed', bytes: new ArrayBuffer(sizes[n++] ?? 1), report }); }); };
        return port;
      },
      resizeWorker: () => {
        const port = new FakePort<ResizeRequest, ResizeReply>();
        const post = port.post.bind(port);
        port.post = (m) => { post(m); if (m.type !== 'resize') return; resizeRequests.push(m); queueMicrotask(() => { port.emit({ type: 'decoded', id: m.id, width: m.declared.width, height: m.declared.height }); port.emit({ type: 'result', id: m.id, imageIndex: m.imageIndex, bytes: new ArrayBuffer(10), mimeType: m.mimeType, width: m.maxDimension, height: m.maxDimension, fromBytes: m.bytes.byteLength, toBytes: 10 }); }); };
        return port;
      },
    };
    return { runner, resizeRequests, transformRequests };
  }
  const base = fixtureInput();
  const ORIGINAL = base.bytes.byteLength;
  const cands = [{ label: 'Cleanup only', maxSide: null, perTexture: new Map<number, number>() }, { label: 'max 32', maxSide: 32, perTexture: new Map([[0, 32], [2, 32]]) }, { label: 'max 16', maxSide: 16, perTexture: new Map([[0, 16], [2, 16]]) }];

  it('serialization produces a slightly LARGER copy: the original is kept, no resize', async () => {
    const run = stubbed([ORIGINAL + 60]);
    const { s } = session(run.runner);
    s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: cands } });
    await settle(s);
    const st = s.getState();
    expect(st.status).toBe('unchanged');
    expect(run.resizeRequests).toHaveLength(0);
    if (st.status !== 'unchanged') return;
    expect(st.budget!.attempts.map((a) => [a.outcome, a.smallerThanOriginal])).toEqual([['verified', false]]);
    expect(st.reasons?.[0]).toMatch(/^Original already meets the target/);
  });

  it('cleanup makes the file SMALLER: that verified copy is the result, and still no resize', async () => {
    const run = stubbed([ORIGINAL - 40]);
    const { s } = session(run.runner);
    s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: cands } });
    await settle(s);
    const st = s.getState();
    expect(st.status).toBe('done');
    if (st.status !== 'done') return;
    expect(st.result.output.byteLength).toBe(ORIGINAL - 40);
    expect(st.result.budget).toMatchObject({ met: true, chosen: 0 });
    expect(run.resizeRequests).toHaveLength(0);
  });

  it('the cleanup copy fails verification but the original already meets the target: the original is kept, no resize', async () => {
    const run = stubbed([ORIGINAL - 40]);
    const { s } = session(run.runner, () => false);
    s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: cands } });
    await settle(s);
    const st = s.getState();
    expect(st.status).toBe('unchanged');
    expect(run.resizeRequests).toHaveLength(0);
    if (st.status === 'unchanged') expect(st.budget!.attempts.map((a) => a.outcome)).toEqual(['rejected']);
  });

  it('the engine reports no change: the original is kept, no resize', async () => {
    const run = stubbed([ORIGINAL], { ...STUB_REPORT, inputBytes: 10, outputBytes: 10 });
    const { s } = session(run.runner);
    s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: cands } });
    await settle(s);
    expect(s.getState().status).toBe('unchanged');
    expect(run.resizeRequests).toHaveLength(0);
  });

  it('the planner says the original meets everything: its only attempt (no caps) runs and nothing is resized', async () => {
    const run = stubbed([ORIGINAL - 40]);
    const { s } = session(run.runner);
    s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: [cands[0]!], originalMeetsAll: true } });
    await settle(s);
    expect(s.getState().status).toBe('done');
    expect(run.resizeRequests).toHaveLength(0);
  });

  it('the file is under the target but a texture exceeds the budget\'s largest side: the base attempt carries the cap and runs', async () => {
    const run = stubbed([ORIGINAL - 10]);
    const { s } = session(run.runner);
    const capped = { label: 'Cleanup + textures capped at 32 px (Budgets)', maxSide: 32, perTexture: new Map([[0, 32], [2, 32]]) };
    s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: [capped], originalMeetsAll: false } });
    await settle(s);
    expect(s.getState().status).toBe('done');
    expect(run.resizeRequests.length).toBeGreaterThan(0);
  });

  it('when the original does NOT meet the target, resizing is still used (unchanged behaviour)', async () => {
    const run = stubbed([ORIGINAL - 10, ORIGINAL - 100]);
    const { s } = session(run.runner);
    s.start({ ...base, plan: { targetBytes: ORIGINAL - 90, candidates: cands } });
    await settle(s);
    const st = s.getState();
    expect(st.status).toBe('done');
    expect(run.resizeRequests.length).toBeGreaterThan(0);
    if (st.status === 'done') expect(st.result.output.byteLength).toBe(ORIGINAL - 100);
  });
});

describe('F2: the budget works with both cleanup switches off', () => {
  const base = fixtureInput({ dedup: false, prune: false });
  const ORIGINAL = base.bytes.byteLength;
  const cands = [{ label: 'Cleanup only', maxSide: null, perTexture: new Map<number, number>() }, { label: 'max 32', maxSide: 32, perTexture: new Map([[0, 32], [2, 32]]) }, { label: 'max 16', maxSide: 16, perTexture: new Map([[0, 16], [2, 16]]) }];

  it('real engine: with no cleanup and no resized image it refuses with "no-operations" (this is why the old loop stopped)', async () => {
    const r = await optimizeGlb(new Uint8Array(base.bytes), { dedup: false, prune: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('no-operations');
  });

  it('the cleanup-only attempt is skipped without any operation, and the authorised resize attempt runs and is verified', async () => {
    const lounge = inputFor(await cleanedLounge(), { dedup: false, prune: false });
    const target = 700 * 1024; // below the 815 KiB original, so the resize is really needed
    expect(lounge.bytes.byteLength).toBeGreaterThan(target);
    const run = realRunner();
    const { s } = session(run.runner);
    // The planner has no cleanup-only attempt when cleanup is off; a hand-made leading one still exercises the skip path.
    const planned = planFor(lounge, { targetMiB: target / MiB, floor: 512, cleanup: false });
    expect(planned.attempts.map((a) => a.maxSide)).toEqual([512]);
    const candidates = [{ label: 'Cleanup only', maxSide: null, perTexture: new Map<number, number>() }, ...planned.attempts];
    s.start({ ...lounge, plan: { targetBytes: target, candidates, floor: 512 } });
    await settle(s);
    const st = s.getState();
    expect(st.status).toBe('done');
    if (st.status !== 'done') return;
    expect(st.result.output.byteLength).toBeLessThanOrEqual(target);
    expect(st.result.budget).toMatchObject({ met: true, chosen: 1 });
    expect(st.result.budget!.attempts.map((a) => [a.maxSide, a.outcome])).toEqual([[null, 'skipped'], [512, 'verified']]);
    expect(st.result.budget!.attempts[0]!.reason).toMatch(/cleanup is switched off/i);
    expect(run.resizeRequests.length).toBe(1); // only the 1024 px Oak texture is above 512 px
    expect(run.transformRequests.filter((m) => m.type === 'transform' && !m.dedup && !m.prune)).toHaveLength(1); // only the resize attempt reached the engine
    expect(st.result.report.applied).toEqual(['textureResize']); // cleanup was NOT silently switched back on
  });

  it('the original already meets the target: it is kept, no worker is started and nothing is resized', async () => {
    const run = realRunner();
    const { s } = session(run.runner);
    expect(s.start({ ...base, plan: { targetBytes: ORIGINAL + 5000, candidates: cands } }).started).toBe(false);
    const st = s.getState();
    expect(st.status).toBe('unchanged');
    expect(run.ports).toHaveLength(0);
    expect(run.resizeRequests).toHaveLength(0);
    if (st.status === 'unchanged') expect(st.reasons?.[0]).toMatch(/^Original already meets the target/);
  });

  it('resizing not allowed and cleanup off: refused with the right message and no work', () => {
    const run = realRunner();
    const { s } = session(run.runner);
    const r = s.start({ ...base, plan: { targetBytes: ORIGINAL - 100, candidates: [cands[0]!] } });
    expect(r.started).toBe(false);
    const st = s.getState();
    expect(st.status).toBe('refused');
    if (st.status === 'refused') { expect(st.reason).toMatch(/both cleanup switches are off/i); expect(st.reason).not.toMatch(/smaller maximum size for at least one texture/); }
    expect(run.ports).toHaveLength(0);
  });
});