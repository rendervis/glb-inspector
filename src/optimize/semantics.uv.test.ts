// ExpectedChanges.uv (Requirement 7.13, 11.2, 11.3): the comparison accepts exactly the listed affine UV change on the listed
// primitives, keeps every other attribute and every other primitive exact, and fails closed on anything unlisted.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { packGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { canDownload } from './compare';
import { compareBuffers, NO_CHANGES, type ExpectedChanges, type ExpectedUvEdit, type SemanticReport } from './semantics';
import { applyUvToArray, IDENTITY_UV, uvMatrix, type UvTransform } from './uvEdit';

const POS = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1];
const BASE_UV = [0, 0, 1, 0, 0, 1];
const OTHER_UV = [0.25, 0.25, 0.75, 0.25, 0.25, 0.75];

interface Layout { uvs: number[][]; uvOf: number[]; normals?: number[][]; normalOf?: number[] }
/** Three nodes, each with its own one-primitive mesh (keys 0/0, 1/0, 2/0). `uvOf[p]` picks the UV accessor of primitive p. */
function glb(layout: Layout): ArrayBuffer {
  const normals = layout.normals ?? [NORMALS];
  const normalOf = layout.normalOf ?? [0, 0, 0];
  const arrays = [POS, ...normals, ...layout.uvs];
  const f32 = new Float32Array(arrays.flat());
  const accessors: unknown[] = [];
  const bufferViews: unknown[] = [];
  let offset = 0;
  arrays.forEach((a, i) => {
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: a.length * 4 });
    accessors.push({ bufferView: i, componentType: 5126, count: a.length / (i >= 1 + normals.length ? 2 : 3), type: i >= 1 + normals.length ? 'VEC2' : 'VEC3', ...(i === 0 ? { min: [0, 0, 0], max: [1, 1, 0] } : {}) });
    offset += a.length * 4;
  });
  const nBase = 1, uBase = 1 + normals.length;
  const json = {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0, 1, 2] }],
    nodes: [0, 1, 2].map((m) => ({ name: `n${m}`, mesh: m })),
    meshes: [0, 1, 2].map((p) => ({ name: `m${p}`, primitives: [{ attributes: { POSITION: 0, NORMAL: nBase + normalOf[p]!, TEXCOORD_0: uBase + layout.uvOf[p]! } }] })),
    accessors, bufferViews, buffers: [{ byteLength: f32.byteLength }],
  };
  return toArrayBuffer(packGlb(json, new Uint8Array(f32.buffer)));
}

const bake = (t: UvTransform, uv: number[]): number[] => [...applyUvToArray(t, uv)!];
const EDIT: UvTransform = { ...IDENTITY_UV, scaleU: 2, scaleV: 2, offsetU: 0.25 };
const entry = (key: string, matrix: UvTransform = EDIT, splitAccessor = true): ExpectedUvEdit => ({ key, uvSet: 0, matrix: uvMatrix(matrix), toleranceUv: 1e-5, splitAccessor });
const expecting = (...uv: ExpectedUvEdit[]): ExpectedChanges => ({ ...NO_CHANGES, uv });
// Primitive 0 and 1 share the UV accessor 0 in the original; primitive 2 has accessor 1.
const original = (): ArrayBuffer => glb({ uvs: [BASE_UV, OTHER_UV], uvOf: [0, 0, 1] });
const status = (r: SemanticReport, id: string) => r.checks.find((c) => c.id === id)?.status;
const gate = (r: SemanticReport) => canDownload({ originalErrors: 0, optimizedErrors: 0, newErrorIds: [], semantics: r, outputValid: true });

describe('ExpectedChanges.uv comparison (unit)', () => {
  it('has no uv entries in NO_CHANGES and adds no check when none are listed', () => {
    expect(NO_CHANGES.uv).toEqual([]);
    const r = compareBuffers(original(), original());
    expect(r.allPreserved).toBe(true);
    expect(status(r, 'uv')).toBeUndefined();
  });

  it('accepts the listed change on the listed primitive; the sharer of the split accessor stays exact', () => {
    const copy = glb({ uvs: [BASE_UV, OTHER_UV, bake(EDIT, BASE_UV)], uvOf: [2, 0, 1] });
    const r = compareBuffers(original(), copy, expecting(entry('0/0')));
    expect(r.checks.find((c) => c.id === 'uv')?.details).toEqual(['UV mapping changed by design on 1 part (TEXCOORD_0)']);
    expect(r.allPreserved).toBe(true);
    expect(gate(r).allowed).toBe(true);
  });

  it('reports the number of parts', () => {
    const copy = glb({ uvs: [BASE_UV, OTHER_UV, bake(EDIT, BASE_UV), bake(EDIT, BASE_UV)], uvOf: [2, 3, 1] });
    const r = compareBuffers(original(), copy, expecting(entry('0/0'), entry('1/0')));
    expect(r.checks.find((c) => c.id === 'uv')?.details).toEqual(['UV mapping changed by design on 2 parts (TEXCOORD_0)']);
    expect(r.allPreserved).toBe(true);
  });

  it('blocks the same change on an unlisted primitive', () => {
    const copy = glb({ uvs: [BASE_UV, bake(EDIT, OTHER_UV), bake(EDIT, BASE_UV)], uvOf: [2, 0, 1] });
    const r = compareBuffers(original(), copy, expecting(entry('0/0')));
    expect(status(r, 'geometry')).toBe('changed');
    expect(gate(r).allowed).toBe(false);
  });

  it('blocks an unsplit shared accessor edited for a listed primitive (the unedited sharer changes)', () => {
    const copy = glb({ uvs: [bake(EDIT, BASE_UV), OTHER_UV], uvOf: [0, 0, 1] });
    const r = compareBuffers(original(), copy, expecting(entry('0/0', EDIT, false)));
    expect(status(r, 'geometry')).toBe('changed');
    expect(gate(r).allowed).toBe(false);
  });

  it('blocks a different matrix than the one listed', () => {
    const other = { ...EDIT, offsetU: 0.5 };
    const copy = glb({ uvs: [BASE_UV, OTHER_UV, bake(other, BASE_UV)], uvOf: [2, 0, 1] });
    const r = compareBuffers(original(), copy, expecting(entry('0/0')));
    expect(status(r, 'uv')).toBe('changed');
    expect(gate(r).allowed).toBe(false);
  });

  it('blocks a listed primitive whose UVs were not changed', () => {
    const r = compareBuffers(original(), original(), expecting(entry('0/0')));
    expect(status(r, 'uv')).toBe('changed');
  });

  it('blocks a change to another attribute of the listed primitive', () => {
    const tilted = [0, 1, 0, 0, 1, 0, 0, 1, 0];
    const base = { uvs: [BASE_UV, OTHER_UV], uvOf: [0, 0, 1], normals: [NORMALS, tilted] };
    const copyLayout = { uvs: [BASE_UV, OTHER_UV, bake(EDIT, BASE_UV)], uvOf: [2, 0, 1], normals: [NORMALS, tilted], normalOf: [1, 0, 0] };
    const r = compareBuffers(glb(base), glb(copyLayout), expecting(entry('0/0')));
    expect(status(r, 'uv')).toBe('preserved');
    expect(status(r, 'geometry')).toBe('changed');
    expect(gate(r).allowed).toBe(false);
  });

  it('fails closed on a listed primitive that does not exist', () => {
    const copy = glb({ uvs: [BASE_UV, OTHER_UV, bake(EDIT, BASE_UV)], uvOf: [2, 0, 1] });
    expect(status(compareBuffers(original(), copy, expecting(entry('0/0'), entry('9/0'))), 'uv')).toBe('changed');
  });

  it('fails closed when the same primitive and set are listed twice, or the part also has a geometry change', () => {
    const copy = glb({ uvs: [BASE_UV, OTHER_UV, bake(EDIT, BASE_UV)], uvOf: [2, 0, 1] });
    expect(status(compareBuffers(original(), copy, expecting(entry('0/0'), entry('0/0'))), 'uv')).toBe('changed');
    const both: ExpectedChanges = { ...expecting(entry('0/0')), geometry: new Map([['0/0', { kind: 'simplified' as const, toleranceM: 0.01 }]]) };
    // A UV edit on a geometry-changed part is no longer refused (R13.4): the geometry comparison verifies the mapped UVs.
    expect(compareBuffers(original(), copy, both).checks.find((c) => c.id === 'uv')?.details.join(' ') ?? '').not.toContain('cannot be verified');
  });
});

describe('ExpectedChanges.uv comparison (properties)', () => {
  const transform: fc.Arbitrary<UvTransform> = fc.record({
    scaleU: fc.double({ min: 0.25, max: 8, noNaN: true }), scaleV: fc.double({ min: 0.25, max: 8, noNaN: true }),
    rotationDeg: fc.double({ min: -180, max: 180, noNaN: true }), offsetU: fc.double({ min: 0.1, max: 4, noNaN: true }), offsetV: fc.double({ min: -4, max: 4, noNaN: true }),
  });
  const uvs = fc.array(fc.double({ min: -2, max: 3, noNaN: true }), { minLength: 6, maxLength: 6 });

  /** **Validates: Requirements 7.13, 11.2, 11.3** */
  it('the listed change is accepted on listed primitives; the same change on an unlisted one, or a different matrix, is blocked', () => {
    fc.assert(fc.property(transform, uvs, uvs, (t, a, b) => {
      const A = a.map((x) => Math.fround(x)), B = b.map((x) => Math.fround(x));
      const orig = glb({ uvs: [A, B], uvOf: [0, 0, 1] });
      const exact = [A, B, bake(t, A)];
      expect(compareBuffers(orig, glb({ uvs: exact, uvOf: [2, 0, 1] }), expecting(entry('0/0', t))).allPreserved).toBe(true);
      // The unedited sharer must stay exact, so editing it as well is blocked.
      const both = compareBuffers(orig, glb({ uvs: [A, B, bake(t, A)], uvOf: [2, 2, 1] }), expecting(entry('0/0', t)));
      expect(both.allPreserved).toBe(false);
      // A matrix that differs from the listed one (different offset by at least 0.1 in u) is blocked.
      const shifted = { ...t, offsetU: t.offsetU + 0.1 };
      const wrong = compareBuffers(orig, glb({ uvs: [A, B, bake(shifted, A)], uvOf: [2, 0, 1] }), expecting(entry('0/0', t)));
      expect(wrong.allPreserved).toBe(false);
    }), { numRuns: 40 });
  });
});
