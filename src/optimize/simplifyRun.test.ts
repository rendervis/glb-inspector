// Task 15.3: the triangle budget in a real run. Real glTF-Transform, real meshoptimizer and real encoders in Node.
// A dense cushion is simplified to fit a budget, then the copy goes through the full semantic comparison.
import draco3d from 'draco3dgltf';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildSkinnedGlb } from '../../scripts/fixtures.mjs';
import { packGlb } from '../../scripts/glbBuilder.mjs';
import { loadMeshopt } from '../codecs/meshopt';
import { decompressGlb } from '../decompress/decompress';
import { canDownload } from './compare';
import { withCompression } from './compressionExpected';
import { compareBuffers, NO_CHANGES, sideOf, type ExpectedChanges, type SemanticReport } from './semantics';
import type { MeshoptSimplifierLike } from './simplify';
import { makeSimplifyFunction } from './simplifyPlan';
import { describeSimplification, withSimplification } from './simplifyReport';
import { optimizeGlb } from './transform';
import { jsonOf, validatorErrors } from './transform/testKit';
import type { CompressionCodecs, SimplifyReport, TransformReport } from './transform/types';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
let simp: MeshoptSimplifierLike;
let encoder: unknown;
let decoder: unknown;
beforeAll(async () => {
  const m = await loadMeshopt();
  simp = m.MeshoptSimplifier as unknown as MeshoptSimplifierLike;
  encoder = m.MeshoptEncoder;
  decoder = m.MeshoptDecoder;
});
const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
const codecs: CompressionCodecs = { draco: () => draco3d.createEncoderModule({ locateFile }), meshopt: async () => encoder };
const decoders = { draco: () => draco3d.createDecoderModule({ locateFile }), meshopt: async () => decoder as never };
const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const status = (r: SemanticReport, id: string) => r.checks.find((c) => c.id === id)!;
const allowed = (semantics: SemanticReport) => canDownload({ originalErrors: 0, optimizedErrors: 0, newErrorIds: [], semantics, outputValid: true }).allowed;

/** A UV sphere with seams (duplicated seam vertices), normals and UVs. Triangles = 4 * seg^2. */
function sphere(radius: number, seg: number) {
  const w = seg * 2 + 1;
  const positions = new Float32Array((seg + 1) * w * 3), normals = new Float32Array((seg + 1) * w * 3), uvs = new Float32Array((seg + 1) * w * 2);
  for (let r = 0; r <= seg; r++) for (let s = 0; s < w; s++) {
    const th = (r / seg) * Math.PI, ph = (s / (seg * 2)) * Math.PI * 2;
    const n = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
    const v = r * w + s;
    for (let k = 0; k < 3; k++) { positions[v * 3 + k] = n[k]! * radius; normals[v * 3 + k] = n[k]!; }
    uvs[v * 2] = s / (seg * 2);
    uvs[v * 2 + 1] = r / seg;
  }
  const idx: number[] = [];
  for (let r = 0; r < seg; r++) for (let s = 0; s < seg * 2; s++) { const a = r * w + s; idx.push(a, a + w, a + 1, a + 1, a + w, a + w + 1); }
  return { positions, normals, uvs, indices: Uint32Array.from(idx) };
}

/** Chair-like model: a dense cushion (drawn by one or two nodes), a small frame, two materials and two material variants. */
function chairGlb({ seg = 122, twoNodes = false, scale = 1 }: { seg?: number; twoNodes?: boolean; scale?: number } = {}): Uint8Array {
  const s = sphere(0.2, seg);
  const frame = { positions: new Float32Array([-0.3, 0, -0.3, 0.3, 0, -0.3, 0.3, 0, 0.3, -0.3, 0, 0.3]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), indices: new Uint16Array([0, 2, 1, 0, 3, 2]) };
  const parts: Uint8Array[] = [];
  const views: J[] = [];
  const add = (data: ArrayBufferView, target?: number) => {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    const at = parts.reduce((n, p) => n + p.length, 0);
    parts.push(bytes, new Uint8Array(pad));
    views.push({ buffer: 0, byteOffset: at, byteLength: bytes.length, ...(target ? { target } : {}) });
    return views.length - 1;
  };
  const accessors: J[] = [];
  const acc = (view: number, componentType: number, count: number, type: string, extra: J = {}) => { accessors.push({ bufferView: view, componentType, count, type, ...extra }); return accessors.length - 1; };
  const bounds = (p: Float32Array) => { const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < p.length; i++) { mn[i % 3] = Math.min(mn[i % 3]!, p[i]!); mx[i % 3] = Math.max(mx[i % 3]!, p[i]!); } return { min: mn, max: mx }; };
  const sp = acc(add(s.positions, 34962), 5126, s.positions.length / 3, 'VEC3', bounds(s.positions));
  const sn = acc(add(s.normals, 34962), 5126, s.normals.length / 3, 'VEC3');
  const su = acc(add(s.uvs, 34962), 5126, s.uvs.length / 2, 'VEC2');
  const si = acc(add(s.indices, 34963), 5125, s.indices.length, 'SCALAR');
  const fp = acc(add(frame.positions, 34962), 5126, 4, 'VEC3', bounds(frame.positions));
  const fn = acc(add(frame.normals, 34962), 5126, 4, 'VEC3');
  const fi = acc(add(frame.indices, 34963), 5123, 6, 'SCALAR');
  const bin = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { bin.set(p, o); o += p.length; }
  const nodes: J[] = [{ name: 'Chair', children: twoNodes ? [1, 2, 3] : [1, 2], scale: [scale, scale, scale] }, { name: 'Cushion', mesh: 0, translation: [0, 0.25, 0] }, { name: 'Frame', mesh: 1 }];
  if (twoNodes) nodes.push({ name: 'Cushion copy', mesh: 0, translation: [1, 0.25, 0] });
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes,
    meshes: [
      { name: 'CushionMesh', primitives: [{ attributes: { POSITION: sp, NORMAL: sn, TEXCOORD_0: su }, indices: si, material: 0, extensions: { KHR_materials_variants: { mappings: [{ material: 2, variants: [1] }] } } }] },
      { name: 'FrameMesh', primitives: [{ attributes: { POSITION: fp, NORMAL: fn }, indices: fi, material: 1 }] },
    ],
    materials: [{ name: 'Fabric', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.2, 1], roughnessFactor: 0.9 } }, { name: 'Wood', pbrMetallicRoughness: { baseColorFactor: [0.4, 0.3, 0.2, 1] } }, { name: 'Blue fabric', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.2, 0.8, 1] } }],
    extensionsUsed: ['KHR_materials_variants'], extensions: { KHR_materials_variants: { variants: [{ name: 'Red' }, { name: 'Blue' }] } },
    accessors, bufferViews: views, buffers: [{ byteLength: bin.length }],
  };
  return new Uint8Array(packGlb(json, bin));
}

const LIMIT_M = 0.001;
async function run(input: Uint8Array, budget: number | null, extra: Partial<Parameters<typeof optimizeGlb>[1]> = {}) {
  const r = await optimizeGlb(input, { dedup: true, prune: true, simplify: makeSimplifyFunction(simp, { maxDeviationM: LIMIT_M, budget }), ...extra });
  if (!r.ok) throw new Error(r.error.message);
  return r as { ok: true; output: Uint8Array; report: TransformReport & { simplified: SimplifyReport } };
}
const verify = (input: Uint8Array, output: Uint8Array, expected: ExpectedChanges) => compareBuffers(ab(input), ab(output), expected);
const cushionPosition = (bytes: Uint8Array) => {
  const json = jsonOf(bytes);
  const acc = json.accessors as J[];
  const meshes = json.meshes as J[];
  const a = acc[meshes.find((m) => m.name === 'CushionMesh')!.primitives[0].attributes.POSITION]!;
  const view = (json.bufferViews as J[])[a.bufferView]!;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const base = 20 + jsonLen + 8 + (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const stride = view.byteStride ?? 12;
  return { count: a.count as number, set: (i: number, k: number, v: number) => dv.setFloat32(base + i * stride + k * 4, v, true), get: (i: number, k: number) => dv.getFloat32(base + i * stride + k * 4, true) };
};

describe('triangle budget in the run (Requirements 9.2, 9.4)', () => {
  it('brings a 60k-triangle cushion under a 20k budget, keeps names, materials and variants, and every check passes', async () => {
    const input = chairGlb();
    const { output, report } = await run(input, 20_000);
    const s = report.simplified;
    expect(report.applied).toContain('simplify');
    expect(s.trianglesBefore).toBe(59_536 + 2);
    expect(s.trianglesAfter).toBeLessThanOrEqual(20_000);
    expect(s.budgetReached).toBe(true);
    expect(s.message).toBeNull();
    expect(s.maxDeviationM).toBeLessThanOrEqual(LIMIT_M);
    expect(s.parts).toHaveLength(1);

    const expected = withSimplification(NO_CHANGES, s);
    expect(expected.geometry.get('0/0')).toEqual({ kind: 'simplified', toleranceM: LIMIT_M });
    const r = verify(input, output, expected);
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    expect(status(r, 'geometry').details.join(' ')).toMatch(/1 part simplified; largest shape change [\d.]+ mm \(limit 1\.00 mm\)/);
    expect(allowed(r)).toBe(true);
    expect(await validatorErrors(output)).toBe(0);

    const before = jsonOf(input), after = jsonOf(output);
    expect((after.nodes as J[]).map((n) => n.name)).toEqual((before.nodes as J[]).map((n) => n.name));
    expect((after.meshes as J[]).map((m) => m.name)).toEqual(['CushionMesh', 'FrameMesh']);
    expect((after.materials as J[]).map((m) => m.name)).toEqual(['Fabric', 'Wood', 'Blue fabric']);
    expect((after.extensions as J).KHR_materials_variants.variants).toEqual([{ name: 'Red' }, { name: 'Blue' }]);
    expect(describeSimplification(s)[0]).toMatch(/^Simplified 1 part: 59,538 \u2192 [\d,]+ triangles; largest shape change [\d.]+ mm \(limit 1 mm\)\.$/);
  }, 120000);

  it('reaches no further than the limit and says so when the budget cannot be met', async () => {
    const input = chairGlb({ seg: 60 });
    const { output, report } = await run(input, 50);
    const s = report.simplified;
    expect(s.budgetReached).toBe(false);
    expect(s.message).toMatch(/^Triangle budget not reached: [\d,]+ triangles left \(budget 50\) with every part at the shape-change limit of 1 mm\.$/);
    expect(s.trianglesAfter).toBeLessThan(s.trianglesBefore);
    const r = verify(input, output, withSimplification(NO_CHANGES, s));
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
  }, 120000);

  it('changes nothing when the model is within the budget', async () => {
    const input = chairGlb({ seg: 30 });
    const { report } = await run(input, 1_000_000);
    expect(report.applied).not.toContain('simplify');
    expect(report.simplified.parts).toEqual([]);
    expect(report.simplified.budgetReached).toBe(true);
  }, 60000);

  it('a mesh drawn by two nodes counts twice in the budget', async () => {
    const input = chairGlb({ seg: 40, twoNodes: true });
    const one = await run(chairGlb({ seg: 40 }), 1);
    const two = await run(input, 1);
    const tris = 4 * 40 * 40;
    expect(one.report.simplified.trianglesBefore).toBe(tris + 2);
    expect(two.report.simplified.trianglesBefore).toBe(2 * tris + 2);
    const removedOne = one.report.simplified.trianglesBefore - one.report.simplified.trianglesAfter;
    const removedTwo = two.report.simplified.trianglesBefore - two.report.simplified.trianglesAfter;
    expect(removedTwo).toBe(2 * removedOne);
    // both nodes still draw the one simplified mesh, and the comparison passes at every instance
    const r = verify(input, two.output, withSimplification(NO_CHANGES, two.report.simplified));
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
  }, 120000);

  it('measures the deviation in world units: a 100x larger model is held to the same millimetres', async () => {
    const input = chairGlb({ seg: 40, scale: 100 });
    const { output, report } = await run(input, 1);
    expect(report.simplified.maxDeviationM).toBeLessThanOrEqual(LIMIT_M);
    const r = verify(input, output, withSimplification(NO_CHANGES, report.simplified));
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
  }, 120000);

  it('skips a skinned mesh with a reason and leaves it untouched', async () => {
    const input = new Uint8Array(buildSkinnedGlb());
    const { report } = await run(input, 1);
    expect(report.simplified.parts).toEqual([]);
    expect(report.simplified.skipped.length).toBeGreaterThan(0);
    expect(report.simplified.skipped[0]!.reason).toMatch(/skinned/);
  }, 60000);

  it('applies an Edit mode ratio as asked, also above the limit, and verification allows exactly its measured change', async () => {
    const input = chairGlb({ seg: 60 });
    const fits = await run(input, null, { simplify: makeSimplifyFunction(simp, { maxDeviationM: LIMIT_M, budget: null, perMesh: new Map([[0, 0.5]]) }) });
    expect(fits.report.simplified.parts).toHaveLength(1);
    expect(fits.report.simplified.trianglesAfter).toBeLessThan(fits.report.simplified.trianglesBefore);
    const tooMuch = await run(input, null, { simplify: makeSimplifyFunction(simp, { maxDeviationM: 0.00001, budget: null, perMesh: new Map([[0, 0.1]]) }) });
    // the user chose 10 % in the editor, seeing the result: it is applied, marked explicit, and the copy verifies within its own measured change
    const part = tooMuch.report.simplified.parts[0]!;
    expect(part.explicit).toBe(true);
    expect(part.deviationM).toBeGreaterThan(0.00001);
    const r = verify(input, tooMuch.output, withSimplification(NO_CHANGES, tooMuch.report.simplified));
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    // a budget run (no explicit ratio) still never exceeds the limit
    const budgetRun = await run(input, 1, { simplify: makeSimplifyFunction(simp, { maxDeviationM: 0.00001, budget: 1 }) });
    expect(budgetRun.report.simplified.parts.every((p) => !p.explicit && p.deviationM <= 0.00001)).toBe(true);
  }, 120000);

  describe('verification blocks a copy that is not what was promised', () => {
    it('a kept vertex that was moved (within the limit) is "changed" and blocks export', async () => {
      const input = chairGlb({ seg: 60 });
      const { output, report } = await run(input, 5_000);
      const bad = output.slice();
      const p = cushionPosition(bad);
      p.set(p.count >> 1, 0, p.get(p.count >> 1, 0) + 0.0005); // 0.5 mm: inside the 1 mm shape limit, but kept vertices must not move
      const r = verify(input, bad, withSimplification(NO_CHANGES, report.simplified));
      expect(status(r, 'geometry').status).toBe('changed');
      expect(status(r, 'geometry').details.join(' ')).toMatch(/no original vertex within the tolerance/);
      expect(allowed(r)).toBe(false);
    }, 120000);

    it('a vertex moved by more than the limit is "changed" and blocks export', async () => {
      const input = chairGlb({ seg: 60 });
      const { output, report } = await run(input, 5_000);
      const bad = output.slice();
      const p = cushionPosition(bad);
      p.set(p.count >> 1, 1, p.get(p.count >> 1, 1) + 0.01);
      const r = verify(input, bad, withSimplification(NO_CHANGES, report.simplified));
      expect(status(r, 'geometry').status).toBe('changed');
      expect(allowed(r)).toBe(false);
    }, 120000);

    it('a simplified primitive that is not listed is "changed" (the exact comparison applies)', async () => {
      const input = chairGlb({ seg: 60 });
      const { output } = await run(input, 5_000);
      const r = verify(input, output, NO_CHANGES);
      expect(status(r, 'geometry').status).toBe('changed');
      expect(allowed(r)).toBe(false);
    }, 120000);
  });

  it('simplification and Draco together verify, with the quantization step added to the limit', async () => {
    const input = chairGlb({ seg: 60 });
    const r1 = await run(input, 5_000, { compression: 'draco', codecs });
    const plain = await decompressGlb(r1.output, decoders);
    if (!plain.ok) throw new Error(plain.message);
    const base = withSimplification(NO_CHANGES, r1.report.simplified);
    const expected = withCompression(base, sideOf(ab(input))!, 'draco', r1.report.quantization!);
    expect(expected.geometry.get('0/0')!.kind).toBe('simplified');
    expect(expected.geometry.get('0/0')!.vertexToleranceM).toBeGreaterThan(0);
    expect(expected.geometry.get('1/0')!.kind).toBe('compressed');
    const r = verify(input, plain.bytes, expected);
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    expect(allowed(r)).toBe(true);
  }, 180000);
});
