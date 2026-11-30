// Task 12.5: the tolerant comparison of a decompressed Draco / Meshopt copy with the original, with the real encoders and
// decoders (Node). The lounge chair must pass for both codecs; crafted copies must be caught.
import draco3d from 'draco3dgltf';
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb } from '../../scripts/fixtures.mjs';
import { loadMeshopt } from '../codecs/meshopt';
import { decompressGlb } from '../decompress/decompress';
import { canDownload } from './compare';
import { withCompression } from './compressionExpected';
import { compareBuffers, NO_CHANGES, type ExpectedChanges, type SemanticReport } from './semantics';
import { optimizeGlb } from './transform';
import { patchGlb } from './transform/testKit';
import type { CompressionCodecs } from './transform/types';
import { sideOf } from './semantics';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
const codecs: CompressionCodecs = { draco: () => draco3d.createEncoderModule({ locateFile }), meshopt: async () => (await loadMeshopt()).MeshoptEncoder };
const decoders = { draco: () => draco3d.createDecoderModule({ locateFile }), meshopt: async () => (await loadMeshopt()).MeshoptDecoder };
const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const chair = () => new Uint8Array(buildLoungeChairGlb());
const status = (r: SemanticReport, id: string) => r.checks.find((c) => c.id === id)!;
const allowed = (semantics: SemanticReport) => canDownload({ originalErrors: 0, optimizedErrors: 0, newErrorIds: [], semantics, outputValid: true }).allowed;

async function roundTrip(kind: 'draco' | 'meshopt', input: Uint8Array) {
  const r = await optimizeGlb(input, { dedup: false, prune: false, compression: kind, codecs });
  if (!r.ok) throw new Error(r.error.message);
  const plain = await decompressGlb(r.output, decoders);
  if (!plain.ok) throw new Error(plain.message);
  const expected = withCompression(NO_CHANGES, sideOf(ab(input))!, kind, r.report.quantization!);
  return { copy: plain.bytes, expected };
}
const compare = (original: Uint8Array, copy: Uint8Array, expected: ExpectedChanges) => compareBuffers(ab(original), ab(copy), expected);

/** Edits binary data of a GLB: `edit` gets the JSON and the BIN chunk. */
function editBin(bytes: Uint8Array, edit: (json: J, bin: Uint8Array) => void): Uint8Array {
  const out = bytes.slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(out.subarray(20, 20 + jsonLength))) as J;
  const binStart = 20 + jsonLength + 8;
  edit(json, out.subarray(binStart, binStart + view.getUint32(20 + jsonLength, true)));
  return out;
}
/** The first float32 attribute `name` of the first primitive: element access that honours an interleaved byteStride. */
function attributeView(json: J, bin: Uint8Array, name: string) {
  const accessor = json.accessors[json.meshes[0].primitives[0].attributes[name]];
  if (accessor.componentType !== 5126) throw new Error('expected float data');
  const view = json.bufferViews[accessor.bufferView];
  const comps = ({ VEC2: 2, VEC3: 3, VEC4: 4 } as J)[accessor.type] as number;
  const stride = view.byteStride ?? comps * 4;
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const at = (i: number, k: number) => (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0) + i * stride + k * 4;
  return { count: accessor.count as number, get: (i: number, k: number) => dv.getFloat32(at(i, k), true), set: (i: number, k: number, v: number) => dv.setFloat32(at(i, k), v, true) };
}

describe('verifying a decompressed compressed copy', () => {
  it('a Draco copy of the lounge chair passes every check, with the measured values recorded, and export is allowed', async () => {
    const input = chair();
    const { copy, expected } = await roundTrip('draco', input);
    const r = compare(input, copy, expected);
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    expect(allowed(r)).toBe(true);
    const detail = status(r, 'geometry').details.join(' ');
    expect(detail).toMatch(/primitives? compressed \(Draco\); largest shape change [\d.]+ mm, within [\d.]+ mm/);
    expect(detail).toContain('largest UV difference');
  }, 120000);

  it('a Meshopt copy passes, including the node transforms that quantization changes', async () => {
    const input = chair();
    const { copy, expected } = await roundTrip('meshopt', input);
    expect(expected.quantizedNodes!.length).toBeGreaterThan(0);
    const r = compare(input, copy, expected);
    expect(r.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    expect(allowed(r)).toBe(true);
    expect(status(r, 'geometry').details.join(' ')).toContain('(Meshopt)');
  }, 120000);

  it('a vertex moved by ten times the tolerance is "changed" and blocks export', async () => {
    const input = chair();
    const { copy, expected } = await roundTrip('draco', input);
    const tolerance = expected.geometry.get('0/0')!.toleranceM;
    const bad = editBin(copy, (json, bin) => { const p = attributeView(json, bin, 'POSITION'); p.set(0, 0, p.get(0, 0) + 10 * tolerance); });
    const r = compare(input, bad, expected);
    expect(status(r, 'geometry').status).toBe('changed');
    expect(status(r, 'geometry').details.join(' ')).toMatch(/no original vertex within the tolerance|deviates by/);
    expect(allowed(r)).toBe(false);
  }, 120000);

  it('UVs shifted beyond the quantization step are "changed"', async () => {
    const input = chair();
    const { copy, expected } = await roundTrip('draco', input);
    const bad = editBin(copy, (json, bin) => { const uv = attributeView(json, bin, 'TEXCOORD_0'); for (let i = 0; i < uv.count; i++) uv.set(i, 0, uv.get(i, 0) + 0.01); });
    const r = compare(input, bad, expected);
    expect(status(r, 'geometry').status).toBe('changed');
    expect(status(r, 'geometry').details.join(' ')).toContain('UV differs');
    expect(allowed(r)).toBe(false);
  }, 120000);

  it('normals turned beyond the step are "changed"', async () => {
    const input = chair();
    const { copy, expected } = await roundTrip('draco', input);
    const bad = editBin(copy, (json, bin) => { const n = attributeView(json, bin, 'NORMAL'); for (let i = 0; i < n.count; i++) { const v = [n.get(i, 0) + 0.05, n.get(i, 1), n.get(i, 2)]; const l = Math.hypot(...(v as [number, number, number])); v.forEach((x, k) => n.set(i, k, x / l)); } });
    expect(status(compare(input, bad, expected), 'geometry').status).toBe('changed');
  }, 120000);

  it('a primitive that is not listed is still compared exactly', async () => {
    const input = chair();
    const { copy, expected } = await roundTrip('draco', input);
    const geometry = new Map(expected.geometry);
    geometry.delete('0/0');
    const r = compare(input, copy, { ...expected, geometry });
    expect(status(r, 'geometry').status).toBe('changed');
    expect(allowed(r)).toBe(false);
  }, 120000);

  it('a Meshopt copy whose child of a quantized node was moved is "changed" in the transforms', async () => {
    // give a mesh node a child, so quantize() adds its own extra child instead of changing the node's matrix
    const parented = patchGlb(chair(), (json) => {
      const nodes = json.nodes as J[];
      const host = nodes.find((n) => typeof n.mesh === 'number')!;
      nodes.push({ name: 'tag', translation: [0.1, 0.2, 0.3] });
      host.children = [...((host.children as number[] | undefined) ?? []), nodes.length - 1];
    });
    const { copy, expected } = await roundTrip('meshopt', parented);
    const ok = compare(parented, copy, expected);
    expect(ok.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    const moved = patchGlb(copy, (json) => { const tag = (json.nodes as J[]).find((n) => n.name === 'tag')!; tag.translation = [0.1, 0.2, 0.35]; });
    const r = compare(parented, moved, expected);
    expect(status(r, 'transforms').status).toBe('changed');
    expect(allowed(r)).toBe(false);
  }, 120000);
});
