// Task 21.1 (Requirement 13.11, 13.12): reproduction tests for the four UV flows, written against the CURRENT code.
// Real engine in Node: OptimizeSession -> optimizeGlb (real glTF-Transform and meshoptimizer) -> createVerifier (real semantic comparison
// and Khronos validator) -> gate. The editor part (what Edit mode starts from, what Apply refuses) is driven through createEditMode with a
// small fake controller, because the owner-named causes (preview built from `s.buffer`, the refusal in editDetail.ts) live there.
//   (a) UV edit starting from the Original
//   (b) create an optimized copy -> UV edit on one part -> Apply (starts from the copy; copy's changes AND the UV edit kept)
//   (c) UV edit + automatic simplification (Budgets) in the same run on the same primitive
//   (d) UV edit applied in one run -> simplification in a later run
// Failing tests are expected before tasks 23.3, 24.1 and 24.2; they must pass after them.
// **Validates: Requirements 13.1, 13.2, 13.3, 13.4, 13.5, 13.7, 13.8, 13.11, 13.12**
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { gradientPng } from '../../scripts/fixtures.mjs';
import { packGlb } from '../../scripts/glbBuilder.mjs';
import { readFloatAccessor, readIndexAccessor } from '../analysis/accessors';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { loadMeshopt } from '../codecs/meshopt';
import { decompressGlb } from '../decompress/decompress';
import { createEditMode, uvSetScale, type EditModeDeps } from '../ui/editDetail';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { sideOf } from './semantics';
import { OptimizeSession } from './session';
import type { MeshoptSimplifierLike } from './simplify';
import { makeSimplifyFunction } from './simplifyPlan';
import { fakeTimers, fixtureInput, flush, FakePort } from './testKit';
import { optimizeGlb } from './transform';
import type { UvEditOp } from './transform/types';
import { applyUv, matrixToColumnMajor, uvMatrix, type UvTransform } from './uvEdit';
import { createVerifier, type OriginalFacts } from './verify';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
let simplifier: MeshoptSimplifierLike;
beforeAll(async () => { simplifier = (await loadMeshopt()).MeshoptSimplifier as unknown as MeshoptSimplifierLike; });

const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const realAnalysis: StartAnalysis = (buffer) => {
  let cancelled = false;
  return { result: measureGlb(buffer, { validate: runKhronosValidator, isCancelled: () => cancelled }), cancel: () => { cancelled = true; } };
};

// ---- the fixture: a dense, tiled, textured top (mesh 0) and a small tiled frame (mesh 1) ------------------------------------------
const SEG = 50; // 4 * SEG^2 = 10,000 triangles
function tiledGlb(): Uint8Array {
  const w = SEG * 2 + 1;
  const positions = new Float32Array((SEG + 1) * w * 3), normals = new Float32Array((SEG + 1) * w * 3), uvs = new Float32Array((SEG + 1) * w * 2);
  for (let r = 0; r <= SEG; r++) for (let s = 0; s < w; s++) {
    const th = (r / SEG) * Math.PI, ph = (s / (SEG * 2)) * Math.PI * 2;
    const n = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
    const v = r * w + s;
    for (let k = 0; k < 3; k++) { positions[v * 3 + k] = n[k]! * 0.3; normals[v * 3 + k] = n[k]!; }
    uvs[v * 2] = (s / (SEG * 2)) * 3; // tiled: UVs run 0..3
    uvs[v * 2 + 1] = (r / SEG) * 3;
  }
  const idx: number[] = [];
  for (let r = 0; r < SEG; r++) for (let s = 0; s < SEG * 2; s++) { const a = r * w + s; idx.push(a, a + w, a + 1, a + 1, a + w, a + w + 1); }
  const frame = { positions: new Float32Array([-0.4, 0, -0.4, 0.4, 0, -0.4, 0.4, 0, 0.4, -0.4, 0, 0.4]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), uvs: new Float32Array([0, 0, 2, 0, 2, 2, 0, 2]), indices: new Uint16Array([0, 2, 1, 0, 3, 2]) };
  const png = gradientPng(8, 8);
  const parts: Uint8Array[] = [];
  const views: J[] = [];
  const add = (data: ArrayBufferView, target?: number) => {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const at = parts.reduce((n, p) => n + p.length, 0);
    parts.push(bytes, new Uint8Array((4 - (bytes.length % 4)) % 4));
    views.push({ buffer: 0, byteOffset: at, byteLength: bytes.length, ...(target ? { target } : {}) });
    return views.length - 1;
  };
  const accessors: J[] = [];
  const acc = (view: number, componentType: number, count: number, type: string, extra: J = {}) => { accessors.push({ bufferView: view, componentType, count, type, ...extra }); return accessors.length - 1; };
  const bounds = (p: Float32Array) => { const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < p.length; i++) { mn[i % 3] = Math.min(mn[i % 3]!, p[i]!); mx[i % 3] = Math.max(mx[i % 3]!, p[i]!); } return { min: mn, max: mx }; };
  const tp = acc(add(positions, 34962), 5126, positions.length / 3, 'VEC3', bounds(positions));
  const tn = acc(add(normals, 34962), 5126, normals.length / 3, 'VEC3');
  const tu = acc(add(uvs, 34962), 5126, uvs.length / 2, 'VEC2');
  const ti = acc(add(Uint32Array.from(idx), 34963), 5125, idx.length, 'SCALAR');
  const fp = acc(add(frame.positions, 34962), 5126, 4, 'VEC3', bounds(frame.positions));
  const fn = acc(add(frame.normals, 34962), 5126, 4, 'VEC3');
  const fu = acc(add(frame.uvs, 34962), 5126, 4, 'VEC2');
  const fi = acc(add(frame.indices, 34963), 5123, 6, 'SCALAR');
  const image = add(png);
  const bin = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { bin.set(p, o); o += p.length; }
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Table', children: [1, 2] }, { name: 'Top', mesh: 0, translation: [0, 0.7, 0] }, { name: 'Frame', mesh: 1 }],
    meshes: [
      { name: 'TopMesh', primitives: [{ attributes: { POSITION: tp, NORMAL: tn, TEXCOORD_0: tu }, indices: ti, material: 0 }] },
      { name: 'FrameMesh', primitives: [{ attributes: { POSITION: fp, NORMAL: fn, TEXCOORD_0: fu }, indices: fi, material: 1 }] },
    ],
    materials: [
      { name: 'TiledOak', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } },
      { name: 'DarkOak', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0 } },
    ],
    textures: [{ source: 0, sampler: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }], samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    accessors, bufferViews: views, buffers: [{ byteLength: bin.length }],
  };
  return new Uint8Array(packGlb(json, bin));
}

// A map that is not symmetric: rotation, a different scale per axis and an offset.
const T: UvTransform = { scaleU: 2, scaleV: 0.5, rotationDeg: 30, offsetU: 0.25, offsetV: -0.1 };
const opOf = (mesh: number, t: UvTransform = T): UvEditOp => ({ mesh, primitive: 0, uvSet: 0, matrix: matrixToColumnMajor(uvMatrix(t)) });
const TOL = 1e-4;

// ---- reading a primitive back from the output bytes ------------------------------------------------------------------------------
interface Prim { pos: Float32Array; uv: Float32Array; idx: Uint32Array }
function primOf(bytes: Uint8Array, mesh: number): Prim {
  const side = sideOf(ab(bytes))!;
  const p = (side.json.meshes as J[])[mesh]!.primitives[0] as J;
  const f = (a: number) => { const r = readFloatAccessor(side.json, side.buffers, a); if (!r.ok) throw new Error(r.reason); return r.data; };
  const i = readIndexAccessor(side.json, side.buffers, p.indices);
  if (!i.ok) throw new Error(i.reason);
  return { pos: f(p.attributes.POSITION), uv: f(p.attributes.TEXCOORD_0), idx: i.data };
}
const triangles = (p: Prim) => p.idx.length / 3;
const sameArray = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((v, i) => v === b[i]);

/** Every output vertex keeps the position of a source vertex and carries that vertex's UV mapped through `t` (or unchanged when `t` is null). */
function uvFollows(src: Prim, out: Prim, t: UvTransform | null): { ok: boolean; bad: number; vertices: number } {
  const bySpot = new Map<string, Array<[number, number]>>();
  for (let v = 0; v < src.pos.length / 3; v++) {
    const k = `${src.pos[v * 3]},${src.pos[v * 3 + 1]},${src.pos[v * 3 + 2]}`;
    const [u, w] = t ? applyUv(t, src.uv[v * 2]!, src.uv[v * 2 + 1]!) : [src.uv[v * 2]!, src.uv[v * 2 + 1]!];
    (bySpot.get(k) ?? bySpot.set(k, []).get(k)!).push([u, w]);
  }
  let bad = 0;
  const n = out.pos.length / 3;
  for (let v = 0; v < n; v++) {
    const list = bySpot.get(`${out.pos[v * 3]},${out.pos[v * 3 + 1]},${out.pos[v * 3 + 2]}`);
    if (!list?.some(([u, w]) => Math.abs(u - out.uv[v * 2]!) < TOL && Math.abs(w - out.uv[v * 2 + 1]!) < TOL)) bad++;
  }
  return { ok: bad === 0, bad, vertices: n };
}

// ---- the real session, transform, verification and gate (what Apply runs) -----------------------------------------------------------
async function verifyAgainst(baseline: Uint8Array, output: Uint8Array, report: Parameters<ReturnType<typeof createVerifier>>[1], expected: Parameters<ReturnType<typeof createVerifier>>[3]) {
  const measurements = await measureGlb(ab(baseline), { validate: runKhronosValidator });
  const facts: OriginalFacts = { bytes: ab(baseline), fileName: 'table.glb', measurements };
  const verify = createVerifier({
    controller: { attachOptimized: (async () => ({})) as never }, startAnalysis: realAnalysis, original: () => facts,
    decompress: async (bytes) => { const d = await decompressGlb(new Uint8Array(bytes), {} as never); return d.ok ? { ok: true, bytes: ab(d.bytes) } : { ok: false, message: d.message }; },
  });
  return verify(output, report, new AbortController().signal, expected);
}
interface RunOptions { uvEdits?: UvEditOp[]; budget?: number | null; perMesh?: Array<[number, number]> }
/** One run from `baseline` (the Run_Baseline), verified against `baseline`. Returns the session's final state. */
async function run(baseline: Uint8Array, o: RunOptions) {
  const simplifyOn = o.budget !== undefined || (o.perMesh?.length ?? 0) > 0;
  const runner: OptimizeRunner = {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      port.post = (m) => {
        void (async () => {
          if (m.type === 'scan') { port.emit({ type: 'scan-ok' }); return; }
          if (m.type !== 'transform') return;
          const simplify = m.simplify ? makeSimplifyFunction(simplifier, { maxDeviationM: m.simplify.maxDeviationM, budget: m.simplify.budget, perMesh: new Map(m.simplify.perMesh ?? []) }) : undefined;
          const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, ...(m.uvEdits ? { uvEdits: m.uvEdits } : {}), ...(simplify ? { simplify } : {}) });
          if (!r.ok) { port.emit({ type: 'failed', error: r.error }); return; }
          port.emit({ type: 'transformed', bytes: r.output.slice().buffer, report: r.report });
        })();
      };
      return port;
    },
    resizeWorker: () => new FakePort<ResizeRequest, ResizeReply>(),
  };
  const session = new OptimizeSession<Awaited<ReturnType<typeof verifyAgainst>>>({
    runner, timers: fakeTimers().timers, limits: { runDeadlineMs: 300000, taskDeadlineMs: 120000 },
    verify: async (output, report, _signal, expected) => verifyAgainst(baseline, output, report, expected),
    exportAllowed: (v) => v.gate.allowed,
  });
  const plan = simplifyOn ? { targetBytes: null, candidates: [{ label: 'Selected options', maxSide: null, perTexture: new Map<number, number>(), steps: { encode: false, simplify: true } }] } : undefined;
  const started = session.start(fixtureInput({
    bytes: ab(baseline), dedup: simplifyOn, prune: simplifyOn, rows: [], ...(o.uvEdits ? { uvEdits: o.uvEdits } : {}),
    ...(simplifyOn ? { simplify: { maxDeviationMm: 1, budget: o.budget ?? null, ...(o.perMesh ? { perMesh: new Map(o.perMesh) } : {}) } } : {}), ...(plan ? { plan } : {}),
  }));
  expect(started, JSON.stringify(started)).toMatchObject({ started: true });
  for (let i = 0; i < 20000 && session.getState().status === 'running'; i++) await flush();
  return session.getState();
}
const why = (s: Awaited<ReturnType<typeof run>>): string => {
  if (s.status === 'failed') return `failed: ${s.message}`;
  if (s.status !== 'done') return s.status;
  const v = s.result.verification;
  return `done; gate ${v.gate.allowed ? 'allows' : 'BLOCKS'} [${v.gate.reasons.join(' | ')}]; not preserved: ${v.semantics.checks.filter((c) => c.status !== 'preserved').map((c) => `${c.id}=${c.status}: ${c.details.join(' / ')}`).join(' || ')}`;
};
/** The verified copy of a state, or a failure that names why there is none. */
function verifiedOutput(s: Awaited<ReturnType<typeof run>>): Uint8Array {
  if (s.status !== 'done' || !s.result.verification.gate.allowed) throw new Error(`no verified copy: ${why(s)}`);
  return s.result.output;
}
const BUDGET = 3000;
const ORIGINAL = tiledGlb();
const originalTop = () => primOf(ORIGINAL, 0);
const originalFrame = () => primOf(ORIGINAL, 1);

// ---- the editor side (what Edit mode starts from, what Apply refuses) ---------------------------------------------------------------
const EDIT_ORIGINAL = ab(ORIGINAL);
function editHarness(o: { shownCopy?: ArrayBuffer; appliedUv?: Map<number, UvTransform>; selectMesh?: number }) {
  let optimized: { fileName: string; fileSize: number; buffer: ArrayBuffer; scene: object; model: { scene: object; index: { nodeObjects: Map<unknown, unknown>; primitives: never[]; droppedTextures: never[] }; loaderErrors: never[] } } | null = null;
  const make = (buffer: ArrayBuffer, name: string) => ({ fileName: name, fileSize: buffer.byteLength, buffer, scene: {}, model: { scene: {}, index: { nodeObjects: new Map(), primitives: [], droppedTextures: [] }, loaderErrors: [] } });
  if (o.shownCopy) optimized = make(o.shownCopy, 'table (optimized).glb');
  let variant: 'original' | 'optimized' = o.shownCopy ? 'optimized' : 'original';
  const listeners = new Set<(v: never, p: never) => void>();
  const attached: ArrayBuffer[] = [];
  const extracted: ArrayBuffer[] = [];
  const toast = vi.fn();
  const commit = vi.fn();
  const tri = (n: number) => Uint32Array.from({ length: n * 3 }, (_, i) => i % 4);
  const controller = {
    getState: () => ({ status: 'ready', fileName: 'table.glb', fileSize: EDIT_ORIGINAL.byteLength, buffer: EDIT_ORIGINAL }) as never,
    shownSource: () => (variant === 'optimized' && optimized ? { kind: 'copy', variant, bytes: optimized.buffer, fileName: optimized.fileName, fileSize: optimized.fileSize } : { kind: 'original', variant: 'original', bytes: EDIT_ORIGINAL, fileName: 'table.glb', fileSize: EDIT_ORIGINAL.byteLength }) as never,
    getOptimized: () => optimized as never,
    getVariant: () => variant,
    setVariant: (v: 'original' | 'optimized') => { variant = v; },
    attachOptimized: vi.fn(async (buffer: ArrayBuffer, name: string) => { attached.push(buffer); optimized = make(buffer, name); return optimized as never; }),
    clearOptimized: vi.fn(() => { optimized = null; variant = 'original'; }),
    subscribePreview: (l: (v: never, p: never) => void) => { listeners.add(l); return () => listeners.delete(l); },
  };
  const deps: EditModeDeps = {
    controller: controller as never,
    makePreviewer: () => ({ load: () => undefined, request: () => undefined, cancel: () => undefined, dispose: () => undefined }),
    extract: (buffer) => {
      extracted.push(buffer);
      return { ok: true, load: { type: 'load', fixedTriangles: 0, meshes: [0, 1].map((m) => ({ mesh: m, worldScale: 1, drawCount: 1, primitives: [{ prim: 0, positions: new Float32Array(12), indices: tri(10 + m) }] })) } } as never;
    },
    selectedPart: () => (o.selectMesh === undefined ? null : { mesh: o.selectMesh, label: `part ${o.selectMesh}` }),
    limitMm: () => 1,
    applied: () => new Map(),
    commit, toast, changed: () => undefined,
    uv: {
      facts: () => ({ prims: [{ prim: 0, uvSet: 0 }], worldPerUv: { u: 0.2, v: 0.2 }, baseDensity: { u: 256, v: 256 }, baked: null, blockReason: null, start: { scaleU: 1, scaleV: 1, rotationDeg: 0, offsetU: 0, offsetV: 0 } }) as never,
      applied: () => o.appliedUv ?? new Map(),
      makePreview: () => ({ begin: () => undefined, update: () => undefined, restore: () => undefined }) as never,
    },
  };
  return { edit: createEditMode(deps), attached, extracted, toast, commit };
}

// =============================================================================================================================
describe('flow (a): UV edit starting from the Original', () => {
  it('runs from the Original, is verified, the gate allows, the edited part follows the matrix, the other part is unchanged', async () => {
    const state = await run(ORIGINAL, { uvEdits: [opOf(0)] });
    const out = verifiedOutput(state);
    if (state.status !== 'done') return;
    expect(state.result.report.uvEdited).toEqual([{ mesh: 0, primitive: 0, uvSet: 0, split: false, tangentRewritten: false }]);
    const top = primOf(out, 0);
    expect(sameArray(top.idx, originalTop().idx)).toBe(true); // no simplification: same triangles
    expect(uvFollows(originalTop(), top, T)).toMatchObject({ ok: true });
    expect(top.uv).not.toEqual(originalTop().uv);
    const frame = primOf(out, 1);
    expect(sameArray(frame.uv, originalFrame().uv)).toBe(true);
    expect(sameArray(frame.pos, originalFrame().pos)).toBe(true);
  }, 300000);
});

describe('flow (b): create an optimized copy, then a UV edit on one part, then Apply', () => {
  it('engine: the run from the copy keeps the copy\'s simplification and adds the UV edit; nothing is applied twice', async () => {
    const first = await run(ORIGINAL, { budget: 6000 }); // the earlier copy: mesh 0 simplified to half
    const copy = verifiedOutput(first);
    const copyTop = primOf(copy, 0);
    expect(triangles(copyTop)).toBeLessThan(triangles(originalTop())); // the copy really has its change
    const second = await run(copy, { uvEdits: [opOf(1)] }); // UV edit on the frame, Run_Baseline = the copy
    const out = verifiedOutput(second);
    if (second.status !== 'done') return;
    expect(second.result.report.simplified?.parts ?? []).toEqual([]); // not simplified again
    const top = primOf(out, 0);
    expect(sameArray(top.idx, copyTop.idx)).toBe(true); // earlier change kept
    expect(sameArray(top.pos, copyTop.pos)).toBe(true);
    expect(sameArray(top.uv, copyTop.uv)).toBe(true);
    const frame = primOf(out, 1);
    expect(uvFollows(primOf(copy, 1), frame, T)).toMatchObject({ ok: true }); // the UV edit
    expect(frame.uv).not.toEqual(primOf(copy, 1).uv);
  }, 300000);

  it('editor: with the copy shown, Edit mode starts from the copy\'s bytes (the Shown_Source), not from the Original', async () => {
    const copy = ab(await (async () => verifiedOutput(await run(ORIGINAL, { budget: 6000 })))());
    const h = editHarness({ shownCopy: copy, selectMesh: 1 });
    await h.edit.enter();
    expect(h.extracted).toHaveLength(1);
    expect(h.extracted[0] === copy, 'extract() read the copy').toBe(true); // the geometry the editor measures
    expect(h.attached).toHaveLength(1);
    expect(h.attached[0] === copy, 'attachOptimized() got the copy').toBe(true); // the working preview the user sees and edits
    expect(h.attached[0] === EDIT_ORIGINAL).toBe(false);
  }, 300000);
});

describe('flow (c): UV edit together with the automatic simplification set in Budgets', () => {
  it('engine: one run does both, is verified, the gate allows, kept vertices carry the mapped UVs, the other part is unchanged', async () => {
    const state = await run(ORIGINAL, { uvEdits: [opOf(0)], budget: BUDGET });
    const out = verifiedOutput(state);
    if (state.status !== 'done') return;
    const report = state.result.report;
    expect(report.simplified?.parts.map((p) => p.mesh)).toEqual([0]);
    expect(report.uvEdited).toEqual([expect.objectContaining({ mesh: 0, primitive: 0, uvSet: 0 })]);
    const top = primOf(out, 0);
    expect(triangles(top)).toBeLessThan(triangles(originalTop()));
    expect(uvFollows(originalTop(), top, T)).toMatchObject({ ok: true });
    expect(sameArray(primOf(out, 1).uv, originalFrame().uv)).toBe(true);
  }, 300000);

  it('editor: Apply with a UV edit and a triangle share below 100 % on the same part runs', async () => {
    const h = editHarness({ selectMesh: 0 });
    await h.edit.enter();
    h.edit.uvEdit((s) => uvSetScale(s, 'u', 2));
    h.edit.setRatio(0.5);
    h.edit.apply();
    expect(h.commit).toHaveBeenCalledTimes(1);
    const [ratios, uv] = h.commit.mock.calls[0]!;
    expect((ratios as Map<number, number>).get(0)).toBe(0.5);
    expect((uv as { transforms: Map<number, UvTransform> }).transforms.has(0)).toBe(true);
  });
});

describe('flow (d): a UV edit applied in one run, then a simplification in a later run', () => {
  it('engine: the later run (from the copy) simplifies, is verified, keeps the baked UVs and does not bake them again', async () => {
    const first = await run(ORIGINAL, { uvEdits: [opOf(0)] });
    const copy = verifiedOutput(first);
    const second = await run(copy, { budget: BUDGET });
    const out = verifiedOutput(second);
    if (second.status !== 'done') return;
    expect(second.result.report.simplified?.parts.map((p) => p.mesh)).toEqual([0]);
    expect(second.result.report.uvEdited ?? []).toEqual([]);
    const top = primOf(out, 0);
    expect(triangles(top)).toBeLessThan(triangles(originalTop()));
    expect(uvFollows(originalTop(), top, T)).toMatchObject({ ok: true }); // T once, from the Original; not twice
  }, 300000);

  it('editor: a simplification on a part that already has a UV mapping from an earlier run is not refused', async () => {
    // What the wiring tells the editor today: the mapping applied by the earlier run is still in `uv.applied()`.
    const earlier = new Map<number, UvTransform>([[0, T]]);
    const h = editHarness({ shownCopy: ab(ORIGINAL), appliedUv: earlier, selectMesh: 0 });
    await h.edit.enter();
    h.edit.setRatio(0.5);
    h.edit.apply();
    expect(h.commit).toHaveBeenCalledTimes(1);
    expect((h.commit.mock.calls[0]![0] as Map<number, number>).get(0)).toBe(0.5);
  });
});
