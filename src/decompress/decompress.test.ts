import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, KHRDracoMeshCompression } from '@gltf-transform/extensions';
import draco3d from 'draco3dgltf';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildLoungeChairGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import { compressionOf, decompressGlb, needsDecompression, type DecompressCodecs } from './decompress';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
let io: NodeIO;
let codecs: DecompressCodecs;
let source: Uint8Array;

beforeAll(async () => {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const decoder = await draco3d.createDecoderModule({ locateFile });
  io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'draco3d.encoder': await draco3d.createEncoderModule({ locateFile }),
    'draco3d.decoder': decoder,
    'meshopt.encoder': MeshoptEncoder,
    'meshopt.decoder': MeshoptDecoder,
  });
  codecs = { draco: async () => decoder, meshopt: async () => MeshoptDecoder };
  source = new Uint8Array(buildLoungeChairGlb());
}, 60000);

async function encode(kind: 'draco' | 'meshopt'): Promise<Uint8Array> {
  const doc = await io.readBinary(source.slice());
  if (kind === 'draco') doc.createExtension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions({ method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER });
  else doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  return io.writeBinary(doc);
}

const jsonOf = async (bytes: Uint8Array): Promise<Json> => (await io.binaryToJSON(bytes)).json as Json;
/** The node, mesh, primitive and material structure the JSON declares. */
const structure = (j: Json) => ({
  nodes: (j.nodes ?? []).map((n: Json) => ({ name: n.name, mesh: n.mesh, children: n.children })),
  meshes: (j.meshes ?? []).map((m: Json) => ({ name: m.name, primitives: m.primitives.map((p: Json) => ({ attributes: Object.keys(p.attributes).sort(), material: p.material, mode: p.mode ?? 4, indexed: p.indices !== undefined })) })),
  materials: (j.materials ?? []).map((m: Json) => m.name),
  scenes: j.scenes,
});

describe('needsDecompression', () => {
  it('is true for either codec, declared or present, and false otherwise', () => {
    expect(needsDecompression({ extensionsUsed: ['KHR_draco_mesh_compression'] })).toBe(true);
    expect(needsDecompression({ extensionsRequired: ['EXT_meshopt_compression'] })).toBe(true);
    expect(needsDecompression({ meshes: [{ primitives: [{ extensions: { KHR_draco_mesh_compression: {} } }] }] })).toBe(true);
    expect(needsDecompression({ bufferViews: [{ extensions: { EXT_meshopt_compression: {} } }] })).toBe(true);
    expect(compressionOf({ extensionsUsed: ['KHR_draco_mesh_compression', 'EXT_meshopt_compression'] })).toBe('both');
    expect(needsDecompression({ extensionsUsed: ['KHR_mesh_quantization'] })).toBe(false);
    expect(needsDecompression({})).toBe(false);
    expect(needsDecompression(null)).toBe(false);
  });
});

describe('decompressGlb with real encoded fixtures', () => {
  for (const kind of ['draco', 'meshopt'] as const) {
    it(`${kind}: writes a plain, valid GLB with the same structure and positions within the quantization tolerance`, async () => {
      const compressed = await encode(kind);
      const compressedJson = await jsonOf(compressed);
      expect(compressionOf(compressedJson)).toBe(kind);

      const result = await decompressGlb(compressed, codecs);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.codec).toBe(kind);

      const plainJson = await jsonOf(result.bytes);
      expect(JSON.stringify(plainJson)).not.toMatch(/KHR_draco_mesh_compression|EXT_meshopt_compression/);
      expect(needsDecompression(plainJson)).toBe(false);
      // Property 7 (second part): the plain GLB has the structure the compressed JSON declares
      expect(structure(plainJson)).toEqual(structure(compressedJson));
      expect((plainJson.extensionsUsed ?? []).includes('KHR_mesh_quantization')).toBe((compressedJson.extensionsUsed ?? []).includes('KHR_mesh_quantization'));

      const measured = await measureGlb(toArrayBuffer(result.bytes), { validate: runKhronosValidator });
      expect(measured.validator!.numErrors).toBe(0);

      const reference = await measureGlb(toArrayBuffer(source), { validate: runKhronosValidator });
      const a = reference.metrics!, b = measured.metrics!;
      expect(b.triangles.authored).toBe(a.triangles.authored);
      const diagonal = Math.hypot(...a.bounds!.size);
      const tolerance = diagonal * 2 ** -13;
      for (let i = 0; i < 3; i++) {
        expect(Math.abs(b.bounds!.min[i]! - a.bounds!.min[i]!)).toBeLessThanOrEqual(tolerance);
        expect(Math.abs(b.bounds!.max[i]! - a.bounds!.max[i]!)).toBeLessThanOrEqual(tolerance);
      }
    }, 60000);
  }

  it('draco: every decoded vertex is within the tolerance of a source vertex', async () => {
    const result = await decompressGlb(await encode('draco'), codecs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const original = (await io.readBinary(source.slice())).getRoot().listMeshes();
    const plain = (await io.readBinary(result.bytes)).getRoot().listMeshes();
    expect(plain.length).toBe(original.length);
    let worst = 0;
    plain.forEach((mesh, m) => mesh.listPrimitives().forEach((prim, p) => {
      const ref = original[m]!.listPrimitives()[p]!.getAttribute('POSITION')!.getArray()!;
      const got = prim.getAttribute('POSITION')!.getArray()!;
      for (let i = 0; i < got.length; i += 3) {
        let best = Infinity;
        for (let j = 0; j < ref.length; j += 3) best = Math.min(best, Math.hypot(got[i]! - ref[j]!, got[i + 1]! - ref[j + 1]!, got[i + 2]! - ref[j + 2]!));
        worst = Math.max(worst, best);
      }
    }));
    expect(worst).toBeLessThan(0.001); // the chair is under a metre: 14-bit positions are well inside a millimetre
  }, 60000);

  it('keeps texture names and extras', async () => {
    const doc = await io.readBinary(source.slice());
    doc.createExtension(KHRDracoMeshCompression).setRequired(true);
    const j = await jsonOf(await io.writeBinary(doc));
    // the fixture's own texture identity (if any) is what the plain file must repeat
    const result = await decompressGlb(await io.writeBinary(doc), codecs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const plain = await jsonOf(result.bytes);
    expect((plain.textures ?? []).map((t: Json) => [t.name, t.extras])).toEqual((j.textures ?? []).map((t: Json) => [t.name, t.extras]));
  }, 60000);

  it('reports a reason instead of bytes when the data cannot be decoded', async () => {
    const compressed = await encode('draco');
    const broken = await decompressGlb(compressed, { draco: async () => { throw new Error('decoder failed to start'); }, meshopt: codecs.meshopt });
    expect(broken).toEqual({ ok: false, message: 'decoder failed to start' });
    const plain = await decompressGlb(source, codecs);
    expect(plain.ok).toBe(false);
    const garbage = await decompressGlb(new Uint8Array(40), codecs);
    expect(garbage.ok).toBe(false);
  }, 60000);
});
