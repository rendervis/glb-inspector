import { describe, expect, it } from 'vitest';
import { buildDataUriImageGlb, buildLoungeChairGlb, buildOptimizeFixtureGlb, buildVariantOnlyMaterialGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { measureGlb } from '../analysis/measure';
import type { Bounds, Metrics } from '../analysis/types';
import { parseGlbContainer } from '../glb';
import { factsOf } from './facts';

async function fixture(glb: Uint8Array) {
  const bytes = toArrayBuffer(glb) as ArrayBuffer;
  const parsed = parseGlbContainer(bytes);
  if (!parsed.ok) throw new Error(parsed.errors.join(';'));
  const m = await measureGlb(bytes);
  return { json: parsed.container.json, metrics: m.metrics };
}

const bounds = (min: [number, number, number], max: [number, number, number], approximate = false): Bounds => ({
  min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]], approximate, units: 'm',
});
const metricsOf = (over: Partial<Metrics>): Metrics => ({
  counts: { nodes: 0, reachableNodes: 0, meshes: 0, primitives: 0, materials: 0, materialsUsed: 0, textures: 0, images: 0, instancedNodes: 0 },
  triangles: { authored: 0, rendered: 0, byMode: {}, nonTrianglePrimitives: 0, complete: true },
  vertices: 0, bounds: null, textures: [], materials: [], estimatedTextureGpuBytes: null, encodedTextureBytes: null, ...over,
});
const tex = (image: number, width: number | null, height: number | null) => ({
  texture: image, image, name: `t${image}`, mimeType: 'image/png', sniffedMimeType: null, encodedBytes: 1, width, height,
  sizeSource: 'decoded' as const, decode: 'ok' as const, decodeError: null, usedByMaterials: [], estimatedGpuBytes: null,
});

describe('factsOf on bundled fixtures', () => {
  it('lounge chair: materials, placement and no animation/camera/light', async () => {
    const { json, metrics } = await fixture(buildLoungeChairGlb());
    const f = factsOf(json, metrics);
    expect(f.materials.length).toBeGreaterThan(0);
    expect(f.cameras).toBe(0);
    expect(f.lights).toBe(0);
    expect(f.placement).not.toBeNull();
    expect(f.longestSide).toBeGreaterThan(0);
    expect(f.textures.every((t) => t.dataUri === false)).toBe(true);
  });

  it('optimize fixture has a second UV set and its extensions', async () => {
    const { json, metrics } = await fixture(buildOptimizeFixtureGlb());
    const f = factsOf(json, metrics);
    expect(f.maxUvSets).toBeGreaterThanOrEqual(2);
    expect(f.extensionsUsed).toContain('KHR_texture_transform');
    expect(f.animations).toBe(1);
    expect(f.extensionsUsed).toEqual([...f.extensionsUsed].sort());
  });

  it('data: URI image is flagged and its size comes from the metrics', async () => {
    const { json, metrics } = await fixture(buildDataUriImageGlb());
    const f = factsOf(json, metrics);
    expect(f.textures).toHaveLength(1);
    expect(f.textures[0]!.dataUri).toBe(true);
    expect(f.textures[0]!.square).toBe(true);
    expect(f.textures[0]!.powerOfTwo).toBe(true);
    expect(f.textures[0]!.mimeType).toBe('image/png');
  });

  it('variant-only fixture reports the variants extension even if it were undeclared', async () => {
    const { json, metrics } = await fixture(buildVariantOnlyMaterialGlb());
    const stripped = { ...json, extensionsUsed: [] };
    expect(factsOf(stripped, metrics).extensionsUsed).toContain('KHR_materials_variants');
  });

  it('metrics missing gives unknown sizes and no placement', async () => {
    const { json } = await fixture(buildDataUriImageGlb());
    const f = factsOf(json, null);
    expect(f.textures[0]!.width).toBeNull();
    expect(f.textures[0]!.square).toBeNull();
    expect(f.textures[0]!.powerOfTwo).toBeNull();
    expect(f.placement).toBeNull();
    expect(f.longestSide).toBeNull();
  });
});

describe('factsOf on crafted JSON', () => {
  const json = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_materials_variants'],
    extensions: { KHR_lights_punctual: { lights: [{ type: 'point' }, { type: 'spot' }] } },
    cameras: [{}],
    animations: [{}, {}, {}],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 2 } }, { attributes: { POSITION: 0, TEXCOORD_0: 1 } }] }],
    materials: [
      { name: 'full', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 1 } } },
      { name: 'noMR', doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
    ],
    textures: [{ source: 0 }, { source: 1 }],
    images: [{ uri: 'data:image/png;base64,AAAA' }, { mimeType: 'image/jpeg', bufferView: 0 }],
    nodes: [{ extensions: { EXT_mesh_gpu_instancing: { attributes: {} } } }],
  };
  const metrics = metricsOf({ textures: [tex(0, 1000, 512), tex(1, 1024, 1024)] });
  const f = factsOf(json, metrics);

  it('texture shape facts', () => {
    expect(f.textures[0]).toMatchObject({ width: 1000, height: 512, square: false, powerOfTwo: false, smallestSide: 512, dataUri: true });
    expect(f.textures[1]).toMatchObject({ square: true, powerOfTwo: true, smallestSide: 1024, mimeType: 'image/jpeg', dataUri: false });
  });

  it('material facts', () => {
    expect(f.materials[0]).toMatchObject({ hasBaseColorTexture: true, hasMetallicRoughnessTexture: true, doubleSided: false });
    expect(f.materials[1]).toMatchObject({ hasBaseColorTexture: true, hasMetallicRoughnessTexture: false, doubleSided: true });
  });

  it('counts, UV sets and extensions present but undeclared', () => {
    expect(f.animations).toBe(3);
    expect(f.cameras).toBe(1);
    expect(f.lights).toBe(2);
    expect(f.maxUvSets).toBe(2);
    expect(f.extensionsUsed).toEqual(['EXT_mesh_gpu_instancing', 'KHR_lights_punctual', 'KHR_materials_variants']);
  });

  it('placement on and off the floor', () => {
    const on = factsOf({}, metricsOf({ bounds: bounds([-0.5, 0.005, -0.25], [0.5, 1, 0.25]) })).placement!;
    expect(on).toMatchObject({ minY: 0.005, cx: 0, cz: 0, restsOnFloor: true, centred: true });
    const off = factsOf({}, metricsOf({ bounds: bounds([1, 0.2, -1], [3, 2, 1]) }));
    expect(off.placement).toMatchObject({ restsOnFloor: false, centred: false, cx: 2, cz: 0 });
    expect(off.longestSide).toBe(2);
  });

  it('approximate bounds report numbers but leave the judgements unknown', () => {
    const p = factsOf({}, metricsOf({ bounds: bounds([0, 0, 0], [1, 1, 1], true) })).placement!;
    expect(p.approximate).toBe(true);
    expect(p.restsOnFloor).toBeNull();
    expect(p.centred).toBeNull();
    expect(p.cx).toBe(0.5);
  });
});
