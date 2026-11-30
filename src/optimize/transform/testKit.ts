// Shared helpers for Transform_Module tests.
import { buildOptimizeFixtureGlb, gradientPng } from '../../../scripts/fixtures.mjs';
import { packGlb } from '../../../scripts/glbBuilder.mjs';
import { runKhronosValidator } from '../../analysis/validatorAdapter';
import { parseGlbContainer } from '../../glb';
import type { Json } from './glbIO';
import { readGlbJson } from './glbIO';

export const fixture = (): Uint8Array => new Uint8Array(buildOptimizeFixtureGlb());
export { gradientPng };

export function jsonOf(bytes: Uint8Array): Json {
  const r = readGlbJson(bytes);
  if (!r.ok) throw new Error(r.message);
  return r.json;
}

/** Repack a GLB after editing its JSON (the BIN chunk is kept as is). */
export function patchGlb(bytes: Uint8Array, edit: (json: Json) => void): Uint8Array {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error(parsed.errors.join(' '));
  const json = structuredClone(parsed.container.json) as Json;
  edit(json);
  const bin = parsed.container.binChunk ? new Uint8Array(buffer, parsed.container.binChunk.offset, parsed.container.binChunk.length) : null;
  return new Uint8Array(packGlb(json, bin));
}

/** The embedded bytes of image `index`, read straight from the container (no library involved). */
export function imageBytesOf(bytes: Uint8Array, index: number): Uint8Array {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad glb');
  const json = parsed.container.json as { images: Array<{ bufferView: number }>; bufferViews: Array<{ byteOffset?: number; byteLength: number }> };
  const view = json.bufferViews[json.images[index]!.bufferView]!;
  const start = parsed.container.binChunk!.offset + (view.byteOffset ?? 0);
  return new Uint8Array(buffer, start, view.byteLength).slice();
}

export async function validatorErrors(bytes: Uint8Array): Promise<number> {
  const run = await runKhronosValidator(bytes);
  return run.report.issues.numErrors;
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export const UV = [0, 0, 2, 0, 2, 2, 0, 2]; // tiled: outside 0..1

/** One quad mesh with two primitives that SHARE positions, indices and the TEXCOORD_0 accessor; each has its own textured material. */
export function sharedUvGlb(): Uint8Array {
  const png = gradientPng(4, 4);
  const pngLen = png.byteLength;
  const bin = new Uint8Array(92 + pngLen + ((4 - (pngLen % 4)) % 4));
  const dv = new DataView(bin.buffer);
  [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0].forEach((x, i) => dv.setFloat32(i * 4, x, true));
  UV.forEach((x, i) => dv.setFloat32(48 + i * 4, x, true));
  [0, 1, 2, 0, 2, 3].forEach((x, i) => dv.setUint16(80 + i * 2, x, true));
  bin.set(png, 92);
  const material = (name: string) => ({ name, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } });
  const json = {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [
      { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 },
      { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 1 },
    ] }],
    materials: [material('A'), material('B')],
    textures: [{ source: 0, sampler: 0 }], samplers: [{ wrapS: 10497, wrapT: 10497 }],
    images: [{ bufferView: 3, mimeType: 'image/png' }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 32 },
      { buffer: 0, byteOffset: 80, byteLength: 12 }, { buffer: 0, byteOffset: 92, byteLength: pngLen },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  return new Uint8Array(packGlb(json, bin));
}
