// glTF-Transform 4.5.1 has no object for a glTF "texture" (the pair of an image and a sampler): it reads only
// `textures[].source` and writes new texture entries keyed by image and sampler. A texture's own `name` and `extras` are
// therefore dropped by every rewrite. This module carries them over: they are recorded per material texture slot from the
// INPUT, and written back to the texture entry each slot points at in the OUTPUT. Materials are matched by a temporary
// marker in their extras, which is removed again, so the output's material extras are exactly the input's. The marker key is
// chosen per file so it never equals a key the file already uses, and only materials this run marked are restored.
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

/**
 * A marker key no material of the input already has in its extras: `MARKER`, or `MARKER_1`, `MARKER_2`, ... glTF-Transform
 * copies material extras from the input and adds none, so a key unused in the input is unused in the output too.
 */
export function markerKeyFor(input: Json): string {
  const used = new Set<string>();
  for (const m of list(input.materials)) if (isRecord(m) && isRecord(m.extras)) for (const k of Object.keys(m.extras)) used.add(k);
  if (!used.has(MARKER)) return MARKER;
  for (let n = 1; ; n++) if (!used.has(`${MARKER}_${n}`)) return `${MARKER}_${n}`;
}

/** Marks each material that has recorded identities with its input index (glTF-Transform keeps materials in input order). */
export function markMaterials(doc: Document, identities: TextureIdentities, key: string = MARKER): void {
  if (identities.size === 0) return;
  doc.getRoot().listMaterials().forEach((material, i) => {
    if (!identities.has(i)) return;
    material.setExtras({ ...(material.getExtras() as Json), [key]: i });
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Removes this run's markers (`key`) from the output JSON, restoring each marked material's extras exactly, and writes every
 * recorded name and extras back onto the texture entry its slot points at. Materials without `key` are not touched. Mutates
 * `output`. Returns a problem when a marker does not name a marked material, or when two different identities would have to
 * share one texture entry.
 */
export function restoreTextureIdentities(output: Json, input: Json, identities: TextureIdentities, key: string = MARKER): { ok: true } | { ok: false; message: string } {
  const materials = list(output.materials);
  const inputMaterials = list(input.materials);
  const textures = list(output.textures);
  const assigned = new Map<number, Identity>();
  for (const material of materials) {
    if (!isRecord(material) || !isRecord(material.extras) || !Object.prototype.hasOwnProperty.call(material.extras, key)) continue;
    const m = index((material.extras as Json)[key]);
    if (m === null || !identities.has(m) || !isRecord(inputMaterials[m])) {
      return { ok: false, message: 'The optimizer found an internal marker mismatch while restoring texture names, so it could not tell which material is which. Nothing was written.' };
    }
    // restore the extras exactly as the input had them (absent stays absent)
    const original = (inputMaterials[m] as Json).extras;
    if (original === undefined) delete material.extras;
    else material.extras = structuredClone(original);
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