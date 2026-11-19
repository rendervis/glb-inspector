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