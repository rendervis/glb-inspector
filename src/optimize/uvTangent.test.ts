// Requirement 15 end to end: a rotated, mirrored or offset UV set on a normal-mapped primitive. The real transform rewrites TANGENT,
// the manifest lists the rewrite (withUvEdits + withTangentRewrites) and the semantic comparison verifies the copy. The Working_Preview
// writes the same tangent values as the exported file. Real glTF-Transform and meshoptimizer in Node.
import { BufferAttribute, BufferGeometry, Mesh } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { packGlb } from '../../scripts/glbBuilder.mjs';
import { readFloatAccessor, readIndexAccessor } from '../analysis/accessors';
import { loadMeshopt } from '../codecs/meshopt';
import { compareBuffers, NO_CHANGES, sideOf, type ExpectedChanges, type SemanticReport } from './semantics';
import type { MeshoptSimplifierLike } from './simplify';
import { makeSimplifyFunction } from './simplifyPlan';
import { withSimplification } from './simplifyReport';
import { optimizeGlb } from './transform';
import { gradientPng, validatorErrors } from './transform/testKit';
import type { TransformReport, UvEditOp } from './transform/types';
import { IDENTITY_UV, matrixToColumnMajor, uvMatrix, type UvMatrix, type UvTransform } from './uvEdit';
import { createUvPreview } from './uvPreview';
import { withTangentRewrites, withUvEdits } from './uvExpected';

let simp: MeshoptSimplifierLike;
beforeAll(async () => { simp = (await loadMeshopt()).MeshoptSimplifier as unknown as MeshoptSimplifierLike; });

const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const check = (r: SemanticReport, id: string) => r.checks.find((c) => c.id === id);

/** A flat n x n quad grid in the XY plane (1 m wide), normal +Z, UV = (x, y), tangent +X with the given w; one normal-mapped material. */
function planeGlb({ n = 1, tangent = true, w = 1, width = 1, flipV = false }: { n?: number; tangent?: boolean; w?: number; width?: number; flipV?: boolean } = {}): Uint8Array {
  const verts = (n + 1) * (n + 1);
  const pos = new Float32Array(verts * 3), nrm = new Float32Array(verts * 3), uv = new Float32Array(verts * 2), tan = new Float32Array(verts * 4);
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const v = j * (n + 1) + i;
    pos.set([(i / n) * width, j / n, 0], v * 3);
    nrm.set([0, 0, 1], v * 3);
    uv.set([i / n, flipV ? 1 - j / n : j / n], v * 2);
    tan.set([1, 0, 0, w], v * 4);
  }
  const idx: number[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1; idx.push(a, b, d, a, d, c); }
  const indices = Uint16Array.from(idx);
  const png = gradientPng(4, 4);
  const arrays: ArrayBufferView[] = [pos, nrm, uv, ...(tangent ? [tan] : []), indices];
  const parts: Uint8Array[] = [];
  const views: Array<Record<string, number>> = [];
  let at = 0;
  for (const a of [...arrays, png]) {
    const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    views.push({ buffer: 0, byteOffset: at, byteLength: bytes.length });
    parts.push(bytes, new Uint8Array(pad));
    at += bytes.length + pad;
  }
  const bin = new Uint8Array(at);
  let o = 0;
  for (const p of parts) { bin.set(p, o); o += p.length; }
  const accessors: unknown[] = [
    { bufferView: 0, componentType: 5126, count: verts, type: 'VEC3', min: [0, 0, 0], max: [width, 1, 0] },
    { bufferView: 1, componentType: 5126, count: verts, type: 'VEC3' },
    { bufferView: 2, componentType: 5126, count: verts, type: 'VEC2' },
  ];
  const attributes: Record<string, number> = { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 };
  if (tangent) { accessors.push({ bufferView: 3, componentType: 5126, count: verts, type: 'VEC4' }); attributes.TANGENT = 3; }
  accessors.push({ bufferView: tangent ? 4 : 3, componentType: 5123, count: idx.length, type: 'SCALAR' });
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Plane', mesh: 0 }],
    meshes: [{ name: 'PlaneMesh', primitives: [{ attributes, indices: accessors.length - 1, material: 0 }] }],
    materials: [{ name: 'Normal mapped', pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 0 } }],
    textures: [{ source: 0, sampler: 0 }], samplers: [{ wrapS: 10497, wrapT: 10497 }],
    images: [{ bufferView: views.length - 1, mimeType: 'image/png' }],
    accessors, bufferViews: views, buffers: [{ byteLength: bin.length }],
  };
  return new Uint8Array(packGlb(json, bin));
}

/** The values of one attribute of mesh 0 primitive 0, or null when the primitive has no such attribute. */
function attributeOf(bytes: Uint8Array, name: string): Float32Array | null {
  const side = sideOf(ab(bytes))!;
  const prim = ((side.json.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>)[0]!).primitives[0]!;
  const index = prim.attributes[name];
  if (index === undefined) return null;
  const r = readFloatAccessor(side.json, side.buffers, index);
  if (!r.ok) throw new Error(r.reason);
  return r.data;
}

function indicesOf(bytes: Uint8Array): Uint32Array {
  const side = sideOf(ab(bytes))!;
  const prim = ((side.json.meshes as Array<{ primitives: Array<{ indices: number }> }>)[0]!).primitives[0]!;
  const r = readIndexAccessor(side.json, side.buffers, prim.indices);
  if (!r.ok) throw new Error(r.reason);
  return r.data;
}

const tf = (t: Partial<UvTransform>): UvTransform => ({ ...IDENTITY_UV, ...t });
const opFor = (m: UvMatrix): UvEditOp => ({ mesh: 0, primitive: 0, uvSet: 0, matrix: matrixToColumnMajor(m) });
const ROTATE = uvMatrix(tf({ rotationDeg: 30 }));
const MIRROR = uvMatrix(tf({ scaleV: -1 }));
const OFFSET = uvMatrix(tf({ offsetU: 0.3, offsetV: -0.2 }));
const LIMIT = 0.001;

/**
 * Independent reference (not the app's code): planeGlb is P(u, v) = (width u, s v, 0) with s = -1 when V is flipped, so after the
 * map the direction of increasing u' is dP/du' = (width * d/det, s * -b/det, 0), normalised; w flips with det < 0.
 */
function expectedTangent(m: UvMatrix, w: number, width = 1, flipV = false): number[] {
  const det = m.a * m.d - m.b * m.c;
  const raw = [width * (m.d / det), (flipV ? -1 : 1) * (-m.b / det), 0];
  const len = Math.hypot(...raw);
  return [...raw.map((x) => x / len), det < 0 ? -w : w];
}

interface Run { input: Uint8Array; output: Uint8Array; report: TransformReport; expected: ExpectedChanges; edits: UvEditOp[] }
async function run(input: Uint8Array, matrix: UvMatrix, extra: Partial<Parameters<typeof optimizeGlb>[1]> = {}): Promise<Run> {
  const edits = [opFor(matrix)];
  const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: edits, ...extra });
  if (!r.ok) throw new Error(r.error.message);
  let expected = withUvEdits(NO_CHANGES, edits, r.report.uvEdited);
  expected = withTangentRewrites(expected, edits, r.report.uvEdited);
  return { input, output: r.output, report: r.report, expected, edits };
}
const verify = (r: Run, expected = r.expected) => compareBuffers(ab(r.input), ab(r.output), expected);

describe('rotated UV on a normal-mapped primitive (R15)', () => {
  it('TANGENT present: values are rewritten, listed in the manifest, and the copy verifies', async () => {
    const r = await run(planeGlb({ n: 2 }), ROTATE);
    expect(r.report.uvEdited).toEqual([{ mesh: 0, primitive: 0, uvSet: 0, split: false, tangentRewritten: true }]);
    const want = expectedTangent(ROTATE, 1);
    expect(want[0]).toBeCloseTo(Math.cos(Math.PI / 6), 6); // a real rotation: not the original +X
    const got = attributeOf(r.output, 'TANGENT')!;
    expect(got.length).toBe(9 * 4);
    for (let v = 0; v < 9; v++) want.forEach((x, k) => expect(got[v * 4 + k]).toBeCloseTo(x, 5));
    expect(r.expected.tangents).toEqual([{ key: '0/0', uvSet: 0, matrix: ROTATE, toleranceTangent: 1e-5 }]);
    const report = verify(r);
    expect(check(report, 'tangents')?.status).toBe('preserved');
    expect(report.allPreserved).toBe(true);
    expect(await validatorErrors(r.output)).toBe(0);
  });

  it('2 x 1 m plane, UV 0-1 (V flipped as in glTF), rotated 30 degrees: exports (0.961, -0.277), not (0.866, -0.500), and verifies', async () => {
    const r = await run(planeGlb({ n: 2, width: 2, flipV: true }), ROTATE);
    const want = expectedTangent(ROTATE, 1, 2, true);
    expect(Math.abs(want[0]!)).toBeCloseTo(0.961, 3);
    expect(Math.abs(want[1]!)).toBeCloseTo(0.277, 3);
    const got = attributeOf(r.output, 'TANGENT')!;
    for (let v = 0; v < 9; v++) want.forEach((x, k) => expect(got[v * 4 + k]).toBeCloseTo(x, 5));
    expect(Math.abs(got[0]!)).not.toBeCloseTo(0.866, 2);
    expect(verify(r).allPreserved).toBe(true);
  });

  it('TANGENT absent: still absent after the edit, nothing is listed, and the copy verifies', async () => {
    const r = await run(planeGlb({ n: 2, tangent: false }), ROTATE);
    expect(r.report.uvEdited![0]!.tangentRewritten).toBe(false);
    expect(attributeOf(r.output, 'TANGENT')).toBeNull();
    expect(r.expected.tangents).toEqual([]);
    const report = verify(r);
    expect(report.allPreserved).toBe(true);
    expect(check(report, 'uv')?.status).toBe('preserved');
  });

  it('a mirrored map flips w and the copy verifies', async () => {
    const r = await run(planeGlb({ n: 1, w: 1 }), MIRROR);
    const got = attributeOf(r.output, 'TANGENT')!;
    expect(got[3]).toBe(-1);
    const want = expectedTangent(MIRROR, 1);
    want.forEach((x, k) => expect(got[k]).toBeCloseTo(x, 5));
    expect(verify(r).allPreserved).toBe(true);
    // a mirrored map on a left-handed (w = -1) tangent flips it back to +1
    const back = await run(planeGlb({ n: 1, w: -1 }), MIRROR);
    expect(attributeOf(back.output, 'TANGENT')![3]).toBe(1);
    expect(verify(back).allPreserved).toBe(true);
  });

  it('a pure offset leaves TANGENT byte-identical, lists nothing, and the copy verifies', async () => {
    const input = planeGlb({ n: 2 });
    const r = await run(input, OFFSET);
    expect(r.report.uvEdited![0]!.tangentRewritten).toBe(false);
    expect(r.expected.tangents).toEqual([]);
    expect(Array.from(attributeOf(r.output, 'TANGENT')!)).toEqual(Array.from(attributeOf(input, 'TANGENT')!));
    const report = verify(r);
    expect(report.allPreserved).toBe(true);
    expect(check(report, 'tangents')).toBeUndefined();
  });

  it('blocks a TANGENT rewrite that is not listed, and one listed with a different map', async () => {
    const r = await run(planeGlb({ n: 2 }), ROTATE);
    const unlisted = withUvEdits(NO_CHANGES, r.edits, r.report.uvEdited); // UV listed, TANGENT not
    const a = verify(r, unlisted);
    expect(a.allPreserved).toBe(false);
    const wrongMap = withTangentRewrites(withUvEdits(NO_CHANGES, r.edits, r.report.uvEdited), [opFor(uvMatrix(tf({ rotationDeg: 60 })))], r.report.uvEdited);
    const b = verify(r, wrongMap);
    expect(check(b, 'tangents')?.status).toBe('changed');
    expect(b.allPreserved).toBe(false);
  });
});

describe('UV edit with simplification on a primitive with TANGENT (R15.4, R15.8)', () => {
  const LIMIT_M = 0.001;
  const simplify = () => makeSimplifyFunction(simp, { maxDeviationM: LIMIT_M, budget: 40 });

  it('rotation plus triangle reduction: the rewritten tangents are verified by the geometry comparison', async () => {
    const input = planeGlb({ n: 16 }); // 512 triangles, flat, so it reduces within the limit
    const r = await run(input, ROTATE, { simplify: simplify() });
    const s = r.report.simplified!;
    expect(s.trianglesAfter).toBeLessThan(s.trianglesBefore);
    expect(r.report.uvEdited![0]!.tangentRewritten).toBe(true);
    const got = attributeOf(r.output, 'TANGENT')!;
    const want = expectedTangent(ROTATE, 1);
    for (let v = 0; v < got.length / 4; v++) want.forEach((x, k) => expect(got[v * 4 + k]).toBeCloseTo(x, 5));
    const expected = withSimplification(r.expected, s);
    expect(expected.tangents).toHaveLength(1);
    const report = verify(r, expected);
    expect(report.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    expect(report.allPreserved).toBe(true);
  }, 60000);

  it('the simplified copy is still blocked when its tangents were not rewritten as listed', async () => {
    const input = planeGlb({ n: 16 });
    const r = await run(input, ROTATE, { simplify: simplify() });
    const wrong = withTangentRewrites(withUvEdits(withSimplification(NO_CHANGES, r.report.simplified!), r.edits, r.report.uvEdited), [opFor(uvMatrix(tf({ rotationDeg: 75 })))], r.report.uvEdited);
    expect(verify(r, wrong).allPreserved).toBe(false);
  }, 60000);
});

describe('Working_Preview matches the exported file (R15.3, R15.5)', () => {
  /** The preview geometry built from a file's own attributes, edited with `t`; returns its tangent array. */
  function previewTangent(file: Uint8Array, t: UvTransform): Float32Array {
    const g = new BufferGeometry();
    const position = attributeOf(file, 'POSITION')!;
    g.setAttribute('position', new BufferAttribute(position, 3));
    g.setAttribute('normal', new BufferAttribute(attributeOf(file, 'NORMAL')!, 3));
    g.setAttribute('uv', new BufferAttribute(attributeOf(file, 'TEXCOORD_0')!, 2));
    g.setAttribute('tangent', new BufferAttribute(attributeOf(file, 'TANGENT')!, 4));
    g.setIndex(Array.from(indicesOf(file))); // as GLTFLoader builds it
    const p = createUvPreview();
    expect(p.begin([new Mesh(g)])).toBe(1);
    expect(p.update(t)).toBe(true);
    return Float32Array.from((g.getAttribute('tangent') as BufferAttribute).array);
  }
  const cases: Array<[string, UvTransform]> = [
    ['rotation', tf({ rotationDeg: 30 })],
    ['mirror', tf({ scaleV: -1 })],
    ['rotation, scale and offset', tf({ rotationDeg: -50, scaleU: 2, scaleV: 3, offsetU: 0.1, offsetV: 0.4 })],
    ['pure offset', tf({ offsetU: 0.3, offsetV: -0.2 })],
  ];
  it.each(cases)('same tangent values for %s', async (_name, t) => {
    const input = planeGlb({ n: 2 });
    const exported = (await run(input, uvMatrix(t))).output;
    const preview = previewTangent(input, t);
    const file = attributeOf(exported, 'TANGENT')!;
    expect(preview.length).toBe(file.length);
    file.forEach((x, i) => expect(preview[i]).toBeCloseTo(x, 6));
  });

  it('same tangent values on the simplified geometry', async () => {
    const simplified = await optimizeGlb(planeGlb({ n: 16 }), { dedup: false, prune: true, simplify: makeSimplifyFunction(simp, { maxDeviationM: LIMIT, budget: 40 }) });
    if (!simplified.ok) throw new Error(simplified.error.message);
    const t = tf({ rotationDeg: 30 });
    const exported = (await run(simplified.output, uvMatrix(t))).output;
    const preview = previewTangent(simplified.output, t);
    const file = attributeOf(exported, 'TANGENT')!;
    expect(file.length).toBeLessThan(17 * 17 * 4); // fewer vertices than the original grid
    expect(preview.length).toBe(file.length);
    file.forEach((x, i) => expect(preview[i]).toBeCloseTo(x, 6));
  }, 60000);
});
