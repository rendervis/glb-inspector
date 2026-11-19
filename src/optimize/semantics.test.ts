import { describe, expect, it } from 'vitest';
import { optimizeGlb } from './transform';
import { fixture, gradientPng, imageBytesOf, patchGlb } from './transform/testKit';
import { compareSemantics, sideOf, unreadableReport, type SemanticReport } from './semantics';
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
    const manifest = [{ imageIndex: 0, digest: digestBytes(png), width: 32, height: 32, byteLength: png.byteLength }];
    expect(compareSemantics(side(fixture()), side(out.output), manifest).allPreserved).toBe(true);
    // without the manifest, or with a manifest for a different size, the new image is a change
    expect(status(compareSemantics(side(fixture()), side(out.output)), 'materials').status).toBe('changed');
    expect(status(compareSemantics(side(fixture()), side(out.output), [{ ...manifest[0]!, width: 16 }]), 'materials').status).toBe('changed');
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
});

describe('unreadable input', () => {
  it('claims nothing as preserved', () => {
    const r = unreadableReport('The copy could not be read.');
    expect(r.allPreserved).toBe(false);
    expect(r.checks[0]).toMatchObject({ status: 'not-checked', details: ['The copy could not be read.'] });
    expect(sideOf(new ArrayBuffer(4))).toBeNull();
  });
});