import { describe, expect, it } from 'vitest';
import { buildUnsupportedOptimizeGlb } from '../../../scripts/fixtures.mjs';
import pkg from '../../../package.json';
import { EXTENSION_CLASSES, LIBRARY_VERSION } from './apply';
import { optimizeGlb, scanGlb, SUPPORTED_EXTENSIONS } from './index';
import { fixture, gradientPng, imageBytesOf, jsonOf, patchGlb, sha256, validatorErrors } from './testKit';
import type { Json } from './glbIO';

type Node = { name?: string; children?: number[]; mesh?: number; translation?: number[]; rotation?: number[]; scale?: number[]; matrix?: number[]; extras?: unknown };
const names = (j: Json, key: string) => ((j[key] as Array<{ name?: string }>) ?? []).map((x) => x.name);

describe('each allowed transform on the fixture', () => {
  it('dedup alone merges exact duplicate data and nothing else', async () => {
    const r = await optimizeGlb(fixture(), { dedup: true, prune: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.applied).toEqual(['dedup']);
    expect(r.report.after.accessors).toBeLessThan(r.report.before.accessors); // TopMesh/TopMeshCopy geometry merged
    expect(r.report.after.materials).toBe(r.report.before.materials); // Oak and OakCopy are NOT merged
    expect(r.report.after.meshes).toBe(r.report.before.meshes); // differently named meshes are kept
    expect(r.report.after.nodes).toBe(r.report.before.nodes);
    expect(names(jsonOf(r.output), 'materials')).toEqual(['Oak', 'OakCopy', 'Leather', 'Shared', 'Unused']);
  });

  it('prune alone removes only unreferenced data', async () => {
    const r = await optimizeGlb(fixture(), { dedup: false, prune: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.applied).toEqual(['prune']);
    const j = jsonOf(r.output);
    expect(names(j, 'meshes')).toEqual(['TopMesh', 'TopMeshCopy', 'LegMesh', 'CushionMesh']); // UnusedMesh gone
    expect(names(j, 'materials')).toEqual(['Oak', 'OakCopy', 'Leather', 'Shared']); // Unused gone, OakCopy kept (variant)
    expect((j.textures as unknown[]).length).toBe(3); // the unreferenced texture is gone
    expect((j.images as unknown[]).length).toBe(2); // and so is its image
    expect(names(j, 'nodes')).toEqual(['Root', 'TableTop', 'TableTopCopy', 'Leg', 'Cushion', 'EmptyLeaf']); // empty leaf kept
  });

  it('dedup and prune combined run in the fixed order and the output is smaller', async () => {
    const input = fixture();
    const r = await optimizeGlb(input, { dedup: true, prune: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.applied).toEqual(['dedup', 'prune']);
    expect(r.output.byteLength).toBeLessThan(input.byteLength);
    expect(r.report.outputBytes).toBe(r.output.byteLength);
    expect(r.report.inputBytes).toBe(input.byteLength);
  });

  it('resizing replaces only the chosen image and leaves the others byte-identical', async () => {
    const input = fixture();
    const original0 = imageBytesOf(input, 0);
    const small = gradientPng(32, 32);
    const r = await optimizeGlb(input, { dedup: false, prune: false, resizedImages: new Map([[0, { bytes: new Uint8Array(small), mimeType: 'image/png', width: 32, height: 32, fromBytes: original0.byteLength }]]) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.applied).toEqual(['textureResize']);
    expect(r.report.resizedImages).toEqual([{ index: 0, fromBytes: original0.byteLength, toBytes: small.length, toSize: [32, 32], fromMime: 'image/png', toMime: 'image/png' }]);
    expect(Array.from(imageBytesOf(r.output, 0))).toEqual(Array.from(small));
    expect(Array.from(imageBytesOf(r.output, 1))).toEqual(Array.from(imageBytesOf(input, 1))); // unselected image unchanged
    expect(Array.from(imageBytesOf(r.output, 2))).toEqual(Array.from(imageBytesOf(input, 2)));
  });

  it('refuses to replace an image whose size differs from the one that was resized, and returns no output', async () => {
    const r = await optimizeGlb(fixture(), { dedup: false, prune: false, resizedImages: new Map([[0, { bytes: new Uint8Array(gradientPng(8, 8)), mimeType: 'image/png', width: 8, height: 8, fromBytes: 1 }]]) });
    expect(r.ok).toBe(false);
    expect('output' in r).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('transform-failed');
  });
});

describe('the fixtures themselves are valid', () => {
  it('the optimize fixture and the demo sample have no Khronos validator errors, so they can be shown as examples', async () => {
    expect(await validatorErrors(fixture())).toBe(0);
    const { buildOptimizeDemoGlb } = await import('../../../scripts/fixtures.mjs');
    expect(await validatorErrors(new Uint8Array(buildOptimizeDemoGlb()))).toBe(0);
  });
});

describe('what cleanup must preserve', () => {
  it('keeps names, hierarchy, transforms, extras, variants, UV sets, tangents and the animation', async () => {
    const input = fixture();
    const r = await optimizeGlb(input, { dedup: true, prune: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const before = jsonOf(input), after = jsonOf(r.output);
    const nodesBefore = before.nodes as Node[], nodesAfter = after.nodes as Node[];
    expect(nodesAfter.map((n) => n.name)).toEqual(nodesBefore.map((n) => n.name));
    expect(nodesAfter[0]!.translation).toEqual(nodesBefore[0]!.translation);
    expect(nodesAfter[0]!.rotation!.map((v) => Math.round(v * 1e6))).toEqual(nodesBefore[0]!.rotation!.map((v) => Math.round(v * 1e6)));
    expect(nodesAfter[3]!.translation ?? nodesAfter[3]!.matrix).toBeDefined(); // the matrix node still places the leg
    expect(nodesAfter[4]!.extras).toEqual({ sku: 'C-1' });
    expect(((after.scenes as Array<{ extras?: unknown }>)[0]!).extras).toEqual({ room: 'demo' });
    const mats = after.materials as Array<{ name: string; extras?: unknown }>;
    expect(mats.find((m) => m.name === 'Oak')!.extras).toEqual({ finish: 'oiled' });
    expect((after.extensions as Json).KHR_materials_variants).toEqual({ variants: [{ name: 'Oak' }, { name: 'OakCopy' }] });
    const prims = (after.meshes as Array<{ primitives: Array<{ attributes: Record<string, number>; extensions?: Json }> }>);
    expect(Object.keys(prims[2]!.primitives[0]!.attributes).sort()).toEqual(['NORMAL', 'POSITION', 'TANGENT', 'TEXCOORD_0', 'TEXCOORD_1']);
    expect(prims[0]!.primitives[0]!.extensions?.KHR_materials_variants).toBeDefined();
    expect((after.animations as Array<{ name: string }>).map((a) => a.name)).toEqual(['Slide']);
    const leather = mats.find((m) => m.name === 'Leather') as unknown as { pbrMetallicRoughness: { baseColorTexture: { extensions: Json } } };
    expect(leather.pbrMetallicRoughness.baseColorTexture.extensions.KHR_texture_transform).toMatchObject({ offset: [0.25, 0], scale: [2, 2] });
  });

  it('produces files the Khronos validator accepts with no errors', async () => {
    for (const opts of [{ dedup: true, prune: false }, { dedup: false, prune: true }, { dedup: true, prune: true }]) {
      const r = await optimizeGlb(fixture(), opts);
      expect(r.ok).toBe(true);
      if (r.ok) expect(await validatorErrors(r.output)).toBe(0);
    }
  });
});

describe('refusing unsupported content before rewriting', () => {
  it.each([
    ['draco', 'KHR_draco_mesh_compression'],
    ['nested-unknown-extension', 'VENDOR_unknown_shine'],
    ['avif-image', 'image/avif'],
    ['external-uri', 'textures/wood.png'],
    ['required-unknown', 'VENDOR_required_thing'],
    ['instancing', 'EXT_mesh_gpu_instancing'],
  ])('%s is refused by name, with no output', async (kind, name) => {
    const bytes = new Uint8Array(buildUnsupportedOptimizeGlb(kind));
    const scan = scanGlb(bytes);
    expect(scan.ok).toBe(false);
    const r = await optimizeGlb(bytes, { dedup: true, prune: true });
    expect(r.ok).toBe(false);
    expect('output' in r).toBe(false);
    if (!r.ok && r.error.kind === 'unsupported-content') {
      expect(r.error.message).toContain(name);
      expect(r.error.message).toContain('Nothing was rewritten');
      expect(r.error.items.some((i) => i.name === name)).toBe(true);
      expect(r.error.items.every((i) => i.where.startsWith('/'))).toBe(true);
    } else throw new Error(`expected unsupported-content, got ${JSON.stringify(r)}`);
  });

  it('a file that is not a GLB is an invalid-glb error with no output', async () => {
    const r = await optimizeGlb(new Uint8Array(buildUnsupportedOptimizeGlb('not-glb')), { dedup: true, prune: true });
    expect(r.ok).toBe(false);
    expect('output' in r).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('invalid-glb');
  });

  it('selecting nothing is a no-operations error', async () => {
    const r = await optimizeGlb(fixture(), { dedup: false, prune: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe('no-operations');
  });
});

describe('every allow-listed extension round-trips', () => {
  const materialExtensions: Record<string, Json> = {
    KHR_materials_unlit: {},
    KHR_materials_emissive_strength: { emissiveStrength: 2.5 },
    KHR_materials_ior: { ior: 1.4 },
    KHR_materials_specular: { specularFactor: 0.5 },
    KHR_materials_clearcoat: { clearcoatFactor: 0.7, clearcoatRoughnessFactor: 0.2 },
    KHR_materials_sheen: { sheenColorFactor: [0.2, 0.3, 0.4], sheenRoughnessFactor: 0.5 },
    KHR_materials_transmission: { transmissionFactor: 0.6 },
    KHR_materials_volume: { thicknessFactor: 0.3, attenuationDistance: 2 },
  };
  it.each(Object.entries(materialExtensions))('%s survives dedup and prune with its values', async (name, value) => {
    const input = patchGlb(fixture(), (j) => {
      (j.extensionsUsed as string[]).push(name);
      const oak = (j.materials as Array<{ name: string; extensions?: Json }>)[0]!;
      oak.extensions = { [name]: value };
    });
    expect(scanGlb(input).ok).toBe(true);
    const r = await optimizeGlb(input, { dedup: true, prune: true });
    expect(r.ok, name).toBe(true);
    if (!r.ok) return;
    const oak = (jsonOf(r.output).materials as Array<{ name: string; extensions?: Json }>).find((m) => m.name === 'Oak')!;
    expect(oak.extensions?.[name], name).toMatchObject(value);
  });

  it('KHR_lights_punctual survives', async () => {
    const input = patchGlb(fixture(), (j) => {
      (j.extensionsUsed as string[]).push('KHR_lights_punctual');
      j.extensions = { ...(j.extensions as Json), KHR_lights_punctual: { lights: [{ name: 'Lamp', type: 'point', intensity: 3, color: [1, 0.9, 0.8] }] } };
      (j.nodes as Array<Json>)[5]!.extensions = { KHR_lights_punctual: { light: 0 } };
    });
    const r = await optimizeGlb(input, { dedup: true, prune: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const after = jsonOf(r.output);
    expect(((after.extensions as Json).KHR_lights_punctual as { lights: Array<{ name: string; intensity: number }> }).lights[0]).toMatchObject({ name: 'Lamp', intensity: 3 });
    expect(((after.nodes as Array<{ name: string; extensions?: Json }>).find((n) => n.name === 'EmptyLeaf')!).extensions?.KHR_lights_punctual).toEqual({ light: 0 });
  });

  it('KHR_mesh_quantization is accepted', () => {
    const input = patchGlb(fixture(), (j) => { (j.extensionsUsed as string[]).push('KHR_mesh_quantization'); });
    expect(scanGlb(input).ok).toBe(true);
  });

  it('every allow-listed name has a registered extension class, and no class is registered without being allow-listed', () => {
    const registered = EXTENSION_CLASSES.map((c) => (c as unknown as { EXTENSION_NAME: string }).EXTENSION_NAME).sort();
    expect(registered).toEqual([...SUPPORTED_EXTENSIONS].sort());
  });
});

describe('determinism and input safety', () => {
  it('two runs on the same input and options give byte-identical output and leave the input unmodified', async () => {
    const input = fixture();
    const before = await sha256(input);
    const a = await optimizeGlb(input, { dedup: true, prune: true });
    const b = await optimizeGlb(input, { dedup: true, prune: true });
    expect(await sha256(input)).toBe(before);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(await sha256(a.output)).toBe(await sha256(b.output));
  });
});

describe('dependencies', () => {
  it('pins @gltf-transform packages to one exact version', () => {
    const deps = pkg.dependencies as Record<string, string>;
    for (const name of ['@gltf-transform/core', '@gltf-transform/extensions', '@gltf-transform/functions']) {
      expect(deps[name], name).toMatch(/^\d+\.\d+\.\d+$/);
      expect(deps[name]).toBe(LIBRARY_VERSION);
    }
  });
});