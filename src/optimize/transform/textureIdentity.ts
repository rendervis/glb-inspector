// glTF-Transform 4.5.1 has no object for a glTF "texture" (the pair of an image and a sampler): it reads only
// `textures[].source` and writes new texture entries keyed by image and sampler. A texture's own `name` and `extras` are
// therefore dropped by every rewrite. This module carries them over: they are recorded per material texture slot from the
// INPUT, and written back to the texture entry each slot points at in the OUTPUT. Materials are matched by a temporary
// marker in their extras, which is removed again, so the output's material extras are exactly the input's.
// If two textures with different names or extras end up as one entry in the output, they cannot both be kept: that is
// reported, never resolved by picking one.
import type { Document } from '@gltf-transform/core';
import type { Json } from './glbIO';

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
export const MARKER = '__glbInspectorMaterial';

interface Identity { name?: unknown; extras?: unknown }
/** material index -> slot path -> the texture's own name and extras (only slots whose texture has either). */
export type TextureIdentities = Map<number, Map<string, Identity>>;

/** Every texture reference in a material, as slot path -> texture index (pbrMetallicRoughness, extensions, any depth). */
function slots(material: unknown, path = '', out = new Map<string, number>(), depth = 0): Map<string, number> {
  if (!isRecord(material) || depth > 6) return out;
  for (const [key, child] of Object.entries(material)) {
    if (!isRecord(child)) continue;
    const here = path ? `${path}.${key}` : key;
    if (key.endsWith('Texture') && index(child.index) !== null) out.set(here, child.index as number);
    else if (key !== 'extras') slots(child, here, out, depth + 1);
  }
  return out;
}

/** What has to be carried over. Empty when no referenced texture has a name or extras (nothing to do). */
export function recordTextureIdentities(input: Json): TextureIdentities {
  const textures = list(input.textures);
  const out: TextureIdentities = new Map();
  list(input.materials).forEach((material, m) => {
    for (const [slot, t] of slots(material)) {
      const tex = textures[t];
      if (!isRecord(tex) || (tex.name === undefined && tex.extras === undefined)) continue;
      const id: Identity = {};
      if (tex.name !== undefined) id.name = tex.name;
      if (tex.extras !== undefined) id.extras = structuredClone(tex.extras);
      if (!out.has(m)) out.set(m, new Map());
      out.get(m)!.set(slot, id);
    }
  });
  return out;
}

/** Marks each material of the document with its input index (glTF-Transform keeps materials in input order). */
export function markMaterials(doc: Document, identities: TextureIdentities): void {
  if (identities.size === 0) return;
  doc.getRoot().listMaterials().forEach((material, i) => {
    if (!identities.has(i)) return;
    material.setExtras({ ...(material.getExtras() as Json), [MARKER]: i });
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Removes the markers from the output JSON (restoring each material's extras exactly) and writes every recorded name and
 * extras back onto the texture entry its slot points at. Mutates `output`. Returns a problem when two different identities
 * would have to share one texture entry.
 */
export function restoreTextureIdentities(output: Json, input: Json, identities: TextureIdentities): { ok: true } | { ok: false; message: string } {
  const materials = list(output.materials);
  const inputMaterials = list(input.materials);
  const textures = list(output.textures);
  const assigned = new Map<number, Identity>();
  for (const material of materials) {
    if (!isRecord(material) || !isRecord(material.extras) || !(MARKER in material.extras)) continue;
    const m = index((material.extras as Json)[MARKER]);
    const { [MARKER]: _marker, ...rest } = material.extras as Json;
    void _marker;
    // restore the extras exactly as the input had them (absent stays absent)
    const original = isRecord(inputMaterials[m ?? -1]) ? (inputMaterials[m!] as Json).extras : undefined;
    if (original === undefined && Object.keys(rest).length === 0) delete material.extras;
    else material.extras = original !== undefined ? structuredClone(original) : rest;
    if (m === null) continue;
    for (const [slot, t] of slots(material)) {
      const id = identities.get(m)?.get(slot);
      if (!id) continue;
      const prev = assigned.get(t);
      if (prev && !same(prev, id)) return { ok: false, message: `Two textures with different names or extras (${JSON.stringify(prev.name ?? null)} and ${JSON.stringify(id.name ?? null)}) would be merged into one, so one name would be lost. Nothing was written.` };
      assigned.set(t, id);
    }
  }
  for (const [t, id] of assigned) {
    const tex = textures[t];
    if (!isRecord(tex)) continue;
    if (id.name !== undefined) tex.name = id.name;
    if (id.extras !== undefined) tex.extras = structuredClone(id.extras);
  }
  return { ok: true };
}

/** Rebuilds a GLB from a new JSON object and the binary chunk of `bytes` (kept byte for byte). */
export function repackGlb(bytes: Uint8Array, json: Json): Uint8Array<ArrayBuffer> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  const binStart = 20 + jsonLength;
  const rest = bytes.subarray(binStart); // the BIN chunk header and data, unchanged
  const text = new TextEncoder().encode(JSON.stringify(json));
  const padded = text.byteLength + ((4 - (text.byteLength % 4)) % 4);
  const out = new Uint8Array(12 + 8 + padded + rest.byteLength);
  const o = new DataView(out.buffer);
  o.setUint32(0, 0x46546c67, true);
  o.setUint32(4, 2, true);
  o.setUint32(8, out.byteLength, true);
  o.setUint32(12, padded, true);
  o.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  out.fill(0x20, 20 + text.byteLength, 20 + padded);
  out.set(rest, 20 + padded);
  return out;
}