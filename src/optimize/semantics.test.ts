import { describe, expect, it } from 'vitest';
import { optimizeGlb } from './transform';
import { fixture, gradientPng, imageBytesOf, jsonOf, patchGlb } from './transform/testKit';
import { compareSemantics, expectedFromResizeManifest, NO_CHANGES, placedMatrix, sideOf, unreadableReport, type SemanticReport } from './semantics';
import { digestBytes } from './digest';

type Json = Record<string, unknown>;
const buf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const side = (b: Uint8Array) => sideOf(buf(b))!;
const status = (r: SemanticReport, id: string) => r.checks.find((c) => c.id === id)!;
async function cleaned() {
  const out = await optimizeGlb(fixture(), { dedup: true, prune: true });
  if (!out.ok) throw new Error(out.error.message);
  return out.output;
}
/** The real optimized output with one deliberate change. */
async function damaged(edit: (j: Json) => void) {
  return compareSemantics(side(fixture()), side(patchGlb(await cleaned(), edit)));
}
const nodes = (j: Json) => j.nodes as Array<Json>;
const mats = (j: Json) => j.materials as Array<Json>;

describe('the real cleanup preserves everything', () => {
  it('dedup + prune: every check is preserved, and only unreferenced items are reported removed', async () => {
    const r = compareSemantics(side(fixture()), side(await cleaned()));
    expect(r.checks.map((c) => [c.id, c.status, c.details])).toEqual(r.checks.map((c) => [c.id, 'preserved', []]));
    expect(r.allPreserved).toBe(true);
    expect(r.removed.meshes).toBe(1); // UnusedMesh
    expect(r.removed.materials).toBe(1); // Unused
    expect(r.removed.textures).toBe(1);
    expect(r.removed.images).toBe(1);
    expect(r.removed.accessors).toBeGreaterThan(0);
  });
  it('dedup alone and prune alone also preserve everything', async () => {
    for (const opts of [{ dedup: true, prune: false }, { dedup: false, prune: true }]) {
      const out = await optimizeGlb(fixture(), opts);
      if (!out.ok) throw new Error('x');
      expect(compareSemantics(side(fixture()), side(out.output)).allPreserved).toBe(true);
    }
  });
  it('resizing an image is accepted only as listed in the resize manifest', async () => {
    const png = new Uint8Array(gradientPng(32, 32));
    const out = await optimizeGlb(fixture(), { dedup: false, prune: false, resizedImages: new Map([[0, { bytes: png, mimeType: 'image/png', width: 32, height: 32, fromBytes: imageBytesOf(fixture(), 0).byteLength }]]) });
    if (!out.ok) throw new Error('x');
    const manifest = [{ imageIndex: 0, digest: digestBytes(png), width: 32, height: 32, byteLength: png.byteLength, mimeType: 'image/png' }];
    expect(compareSemantics(side(fixture()), side(out.output), expectedFromResizeManifest(manifest)).allPreserved).toBe(true);
    // without the manifest, or with a manifest for a different size, the new image is a change
    expect(status(compareSemantics(side(fixture()), side(out.output)), 'materials').status).toBe('changed');
    expect(status(compareSemantics(side(fixture()), side(out.output), expectedFromResizeManifest([{ ...manifest[0]!, width: 16 }])), 'materials').status).toBe('changed');
  });
  it('a file compared with itself is preserved', () => {
    expect(compareSemantics(side(fixture()), side(fixture())).allPreserved).toBe(true);
  });
});

describe('every kind of damage is detected', () => {
  it('renamed node', async () => { expect(status(await damaged((j) => { nodes(j)[3]!.name = 'Leg2'; }), 'hierarchy').status).toBe('changed'); });
  it('moved node (children reordered)', async () => { expect(status(await damaged((j) => { (nodes(j)[0]!.children as number[]).reverse(); }), 'hierarchy').status).toBe('changed'); });
  it('changed translation', async () => { expect(status(await damaged((j) => { nodes(j)[1]!.translation = [0, 0.9, 0]; }), 'transforms').status).toBe('changed'); });
  it('swapped material on a primitive', async () => {
    const r = await damaged((j) => { ((j.meshes as Array<{ primitives: Array<Json> }>)[2]!.primitives[0]!).material = 0; });
    expect(status(r, 'materials').status).toBe('changed');
  });
  it('renamed material', async () => { expect(status(await damaged((j) => { mats(j)[0]!.name = 'Pine'; }), 'materials').status).toBe('changed'); });
  it('changed material value', async () => { expect(status(await damaged((j) => { ((mats(j)[2]!.pbrMetallicRoughness as Json).roughnessFactor) = 0.1; }), 'materials').status).toBe('changed'); });
  it('dropped extras on a node', async () => { expect(status(await damaged((j) => { delete nodes(j)[4]!.extras; }), 'extras').status).toBe('changed'); });
  it('dropped extras on a material', async () => { expect(status(await damaged((j) => { delete mats(j)[0]!.extras; }), 'extras').status).toBe('changed'); });
  it('renamed variant', async () => { expect(status(await damaged((j) => { ((j.extensions as Json).KHR_materials_variants as { variants: Array<{ name: string }> }).variants[1]!.name = 'Walnut'; }), 'variants').status).toBe('changed'); });
  it('dropped variant mappings', async () => {
    const r = await damaged((j) => { delete ((j.meshes as Array<{ primitives: Array<Json> }>)[0]!.primitives[0]!).extensions; });
    expect(status(r, 'variants').status).toBe('changed');
  });
  it('dropped a UV set', async () => {
    const r = await damaged((j) => { delete (((j.meshes as Array<{ primitives: Array<{ attributes: Json }> }>)[2]!.primitives[0]!).attributes).TEXCOORD_1; });
    expect(status(r, 'attributes').status).toBe('changed');
  });
  it('dropped tangents', async () => {
    const r = await damaged((j) => { delete (((j.meshes as Array<{ primitives: Array<{ attributes: Json }> }>)[2]!.primitives[0]!).attributes).TANGENT; });
    expect(status(r, 'attributes').status).toBe('changed');
  });
  it('geometry replaced by other vertex data', async () => {
    const r = await damaged((j) => {
      const a = ((j.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>)[0]!.primitives[0]!).attributes;
      a.POSITION = a.NORMAL!; // same shape, different values
    });
    expect(status(r, 'geometry').status).toBe('changed');
  });
  it('removed extension declaration', async () => { expect(status(await damaged((j) => { j.extensionsUsed = []; }), 'extensions').status).toBe('changed'); });
  it('changed animation interpolation', async () => { expect(status(await damaged((j) => { ((j.animations as Array<{ samplers: Array<Json> }>)[0]!.samplers[0]!).interpolation = 'STEP'; }), 'animation').status).toBe('changed'); });
  it('removed animation', async () => { expect(status(await damaged((j) => { j.animations = []; }), 'animation').status).toBe('changed'); });
  it('each detected change is explained', async () => {
    const r = await damaged((j) => { nodes(j)[3]!.name = 'Leg2'; });
    expect(status(r, 'hierarchy').details.join(' ')).toContain('Leg2');
    expect(r.allPreserved).toBe(false);
  });
});

describe('equivalent representations are not flagged', () => {
  it('explicit glTF defaults compare equal to omitted ones', async () => {
    const out = await cleaned();
    const r = compareSemantics(side(fixture()), side(patchGlb(out, (j) => {
      const m = mats(j)[0]!;
      m.alphaMode = 'OPAQUE'; m.doubleSided = false;
      (m.pbrMetallicRoughness as Json).metallicFactor = 0; // not a default (1), already present
      m.emissiveFactor = [0, 0, 0];
    })));
    expect(status(r, 'materials').status).toBe('preserved');
  });
  it('an explicit normalTexture.scale 1 and occlusionTexture.strength 1 equal the omitted defaults; other values are still a change', async () => {
    const withTex = (normal: Json, occlusion: Json) => (j: Json) => { const m = mats(j)[0]!; m.normalTexture = { index: 0, ...normal }; m.occlusionTexture = { index: 0, ...occlusion }; };
    const orig = patchGlb(fixture(), withTex({ scale: 1 }, { strength: 1 }));
    const out = await optimizeGlb(orig, { dedup: true, prune: true });
    if (!out.ok) throw new Error(out.error.message);
    expect(status(compareSemantics(side(orig), side(out.output)), 'materials').status).toBe('preserved');
    expect(status(compareSemantics(side(orig), side(patchGlb(out.output, withTex({ scale: 0.5 }, {})))), 'materials').status).toBe('changed');
    expect(status(compareSemantics(side(orig), side(patchGlb(out.output, withTex({}, { strength: 0.5 })))), 'materials').status).toBe('changed');
  });
});

describe('unreadable input', () => {
  it('claims nothing as preserved', () => {
    const r = unreadableReport('The copy could not be read.');
    expect(r.allPreserved).toBe(false);
    expect(r.checks[0]).toMatchObject({ status: 'not-checked', details: ['The copy could not be read.'] });
    expect(sideOf(new ArrayBuffer(4))).toBeNull();
  });
});
describe('ExpectedChanges beyond images', () => {
  const rootsOf = (j: Json) => (((j.scenes as Array<Json>)[0]!.nodes) as number[]);
  const placementCopy = (factor: number, offset: number[], moveOther = false) => {
    const orig = patchGlb(fixture(), (j) => { const n = nodes(j)[rootsOf(j)[0]!]!; delete n.matrix; n.translation = [1, 2, 3]; n.scale = [1, 1, 1]; });
    const copy = patchGlb(orig, (j) => {
      const n = nodes(j)[rootsOf(j)[0]!]!;
      n.translation = [factor + offset[0]!, 2 * factor + offset[1]!, 3 * factor + offset[2]!];
      n.scale = [factor, factor, factor];
      if (moveOther) { const child = nodes(j).find((x, i) => !rootsOf(j).includes(i) && x.translation !== undefined) ?? nodes(j).find((_x, i) => !rootsOf(j).includes(i))!; child.translation = [9, 9, 9]; }
    });
    return { orig, copy, root: rootsOf(jsonOf(orig))[0]! };
  };
  it('placedMatrix equals T(offset)*S(factor)*M for a translation/scale matrix', () => {
    const m = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 2, 3, 1];
    expect(placedMatrix(m, 3, [10, 20, 30])).toEqual([6, 0, 0, 0, 0, 6, 0, 0, 0, 0, 6, 0, 13, 26, 39, 1]);
  });
  it('a placed TRS root is accepted when it matches t\' = f*t + offset, s\' = f*s; without the placement it moved', () => {
    const { orig, copy, root } = placementCopy(2, [5, 0, -1]);
    const expected = { ...NO_CHANGES, placement: { factor: 2, offset: [5, 0, -1] as [number, number, number], roots: [root] } };
    expect(status(compareSemantics(side(orig), side(copy), expected), 'transforms').status).toBe('preserved');
    expect(status(compareSemantics(side(orig), side(copy)), 'transforms').status).toBe('changed');
    expect(status(compareSemantics(side(orig), side(copy), { ...expected, placement: { ...expected.placement, offset: [5, 0, 0] } }), 'transforms').status).toBe('changed');
  });
  it('a placed matrix root is accepted, and a moved non-root node is still a change', () => {
    const orig = patchGlb(fixture(), (j) => { const n = nodes(j)[rootsOf(j)[0]!]!; delete n.translation; delete n.rotation; delete n.scale; n.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1]; });
    const root = rootsOf(jsonOf(orig))[0]!;
    const copy = patchGlb(orig, (j) => { nodes(j)[root]!.matrix = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 7, 4, 6, 1]; });
    const expected = { ...NO_CHANGES, placement: { factor: 2, offset: [5, 0, 0] as [number, number, number], roots: [root] } };
    expect(status(compareSemantics(side(orig), side(copy), expected), 'transforms').status).toBe('preserved');
    const moved = placementCopy(2, [0, 0, 0], true);
    const e2 = { ...NO_CHANGES, placement: { factor: 2, offset: [0, 0, 0] as [number, number, number], roots: [moved.root] } };
    expect(status(compareSemantics(side(moved.orig), side(moved.copy), e2), 'transforms').status).toBe('changed');
  });
  it('a primitive listed as simplified is compared by shape (an unchanged copy passes); unlisted primitives stay exact', () => {
    const j = jsonOf(fixture());
    const mesh = (j.nodes as Array<Json>).find((n) => typeof n.mesh === 'number')!.mesh as number;
    const listed = { ...NO_CHANGES, geometry: new Map([[`${mesh}/0`, { kind: 'simplified' as const, toleranceM: 0.001 }]]) };
    const r = compareSemantics(side(fixture()), side(fixture()), listed);
    expect(status(r, 'geometry').status).toBe('preserved');
    expect(status(r, 'geometry').details[0]).toMatch(/^1 part simplified; largest shape change [\d.]+ mm \(limit 1\.00 mm\)$/);
    expect(JSON.stringify(r)).not.toContain('not implemented');
    const other = { ...NO_CHANGES, geometry: new Map([['999/0', { kind: 'compressed' as const, toleranceM: 0 }]]) };
    expect(compareSemantics(side(fixture()), side(fixture()), other).allPreserved).toBe(true);
  });
  it('an added extension is accepted only when listed', () => {
    const copy = patchGlb(fixture(), (j) => { j.extensionsUsed = [...((j.extensionsUsed as string[] | undefined) ?? []), 'EXT_texture_webp']; j.extensionsRequired = [...((j.extensionsRequired as string[] | undefined) ?? []), 'EXT_texture_webp']; });
    expect(status(compareSemantics(side(fixture()), side(copy)), 'extensions').status).toBe('changed');
    expect(status(compareSemantics(side(fixture()), side(copy), { ...NO_CHANGES, addedExtensions: ['EXT_texture_webp'] }), 'extensions').status).toBe('preserved');
    expect(status(compareSemantics(side(fixture()), side(copy), { ...NO_CHANGES, addedExtensions: ['KHR_other'] }), 'extensions').status).toBe('changed');
  });
});