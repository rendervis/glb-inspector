// UV transform step of the Transform_Module, run with the real engine on a fixture whose UV accessor is shared.
import { describe, expect, it } from 'vitest';
import { compareBuffers, sideOf, NO_CHANGES } from '../semantics';
import { uvMatrix, type UvTransform } from '../uvEdit';
import { readFloatAccessor } from '../../analysis/accessors';
import { optimizeGlb } from './index';
import type { Json } from './glbIO';
import { jsonOf, patchGlb, sharedUvGlb, UV, validatorErrors } from './testKit';

const ab = (x: Uint8Array): ArrayBuffer => x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength) as ArrayBuffer;

const T: UvTransform = { scaleU: 2, scaleV: 3, rotationDeg: 0, offsetU: 0.25, offsetV: -0.5 };
const columnMajor = (t: UvTransform): number[] => { const m = uvMatrix(t); return [m.a, m.b, 0, m.c, m.d, 0, m.tx, m.ty, 1]; };
const edit = (primitive: number, matrix = columnMajor(T)) => ({ mesh: 0, primitive, uvSet: 0, matrix });

/** The TEXCOORD_0 values of a primitive, read from the written file. */
function uvsOf(bytes: Uint8Array, primitive: number): number[] {
  const side = sideOf(ab(bytes))!;
  const j = side.json as Json;
  const prim = ((j.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>)[0]!).primitives[primitive]!;
  const out = readFloatAccessor(side.json, side.buffers, prim.attributes.TEXCOORD_0!);
  return out.ok ? [...out.data] : [];
}

describe('UV edit step', () => {
  it('bakes the transform into the listed primitive, splits the shared accessor and leaves the other primitive exact', async () => {
    const r = await optimizeGlb(sharedUvGlb(), { dedup: true, prune: true, uvEdits: [edit(0)] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.uvEdited).toEqual([{ mesh: 0, primitive: 0, uvSet: 0, split: true, tangentRewritten: false }]);
    expect(r.report.applied).toEqual(['uvEdit', 'dedup', 'prune']);
    const expected = [0.25, -0.5, 4.25, -0.5, 4.25, 5.5, 0.25, 5.5];
    uvsOf(r.output, 0).forEach((x, i) => expect(x).toBeCloseTo(expected[i]!, 5));
    expect(uvsOf(r.output, 1)).toEqual(UV); // untouched, same values
    const j = jsonOf(r.output);
    expect(JSON.stringify(j)).not.toContain('KHR_texture_transform');
    const prims = (j.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>)[0]!.primitives;
    expect(prims[0]!.attributes.TEXCOORD_0).not.toBe(prims[1]!.attributes.TEXCOORD_0); // dedup did not re-merge them
    expect(await validatorErrors(r.output)).toBe(0);
  });

  it('is accepted by the semantic comparison as an expected UV change, and rejected without it', async () => {
    const input = sharedUvGlb();
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [edit(0)] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const expected = { ...NO_CHANGES, uv: [{ key: '0/0', uvSet: 0, matrix: uvMatrix(T), toleranceUv: 1e-5, splitAccessor: true }] };
    const withManifest = compareBuffers(ab(input), ab(r.output), expected);
    const without = compareBuffers(ab(input), ab(r.output), NO_CHANGES);
    expect(withManifest.allPreserved).toBe(true);
    expect(without.allPreserved).toBe(false);
  });

  it('edits in place (no split) when only the listed primitive uses the accessor', async () => {
    const input = patchGlb(sharedUvGlb(), (j) => {
      const prims = (j.meshes as Array<{ primitives: unknown[] }>)[0]!.primitives;
      prims.pop();
    });
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [edit(0)] });
    expect(r.ok && r.report.uvEdited).toEqual([{ mesh: 0, primitive: 0, uvSet: 0, split: false, tangentRewritten: false }]);
  });

  it('skips an identity transform', async () => {
    const r = await optimizeGlb(sharedUvGlb(), { dedup: true, prune: false, uvEdits: [edit(0, [1, 0, 0, 0, 1, 0, 0, 0, 1])] });
    expect(r.ok && r.report.uvEdited).toEqual([]);
    expect(r.ok && r.report.applied).toEqual(['dedup']);
  });

  it('refuses a material with KHR_texture_transform and produces no output', async () => {
    const input = patchGlb(sharedUvGlb(), (j) => {
      j.extensionsUsed = ['KHR_texture_transform'];
      const mats = j.materials as Array<{ pbrMetallicRoughness: { baseColorTexture: Json } }>;
      mats[0]!.pbrMetallicRoughness.baseColorTexture.extensions = { KHR_texture_transform: { scale: [2, 2] } };
    });
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [edit(0)] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('KHR_texture_transform');
  });

  it('refuses a material that reads another UV set', async () => {
    const input = patchGlb(sharedUvGlb(), (j) => {
      ((j.materials as Array<{ pbrMetallicRoughness: { baseColorTexture: Json } }>)[0]!).pbrMetallicRoughness.baseColorTexture.texCoord = 1;
    });
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [edit(0)] });
    expect(r.ok).toBe(false);
  });

  it('refuses normalized (quantized) UVs', async () => {
    const input = patchGlb(sharedUvGlb(), (j) => {
      const acc = (j.accessors as Array<Json>)[1]!;
      acc.componentType = 5123;
      acc.normalized = true;
    });
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [edit(0)] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('quantized');
  });

  it('refuses a transform that is not finite', async () => {
    const r = await optimizeGlb(sharedUvGlb(), { dedup: false, prune: false, uvEdits: [edit(0, [Infinity, 0, 0, 0, 1, 0, 0, 0, 1])] });
    expect(r.ok).toBe(false);
  });
});
