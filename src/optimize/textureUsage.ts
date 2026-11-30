// Pure derivation of what the user sees in the texture table: each texture, its image, how that image is used by which
// materials, whether the image is shared, and whether it is a colour or a data map. Reads JSON and image headers only.
import { sniffImage } from '../analysis/images';
import { limitValue } from '../safety/limits';
import type { ResampleMode } from './resample';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** Texture slots whose values are colours (everything else is treated as data: normals, packed channels, factors). */
const COLOR_SLOTS = new Set(['baseColorTexture', 'emissiveTexture', 'sheenColorTexture', 'specularColorTexture']);

export interface MaterialUse {
  material: number;
  name: string;
  /** Slot paths such as pbrMetallicRoughness.baseColorTexture. */
  slots: string[];
}

export interface TextureRow {
  textureIndex: number;
  name: string;
  imageIndex: number | null;
  mimeType: string | null;
  width: number | null;
  height: number | null;
  byteLength: number | null;
  role: 'color' | 'data';
  materials: MaterialUse[];
  /** Other textures that point at the same image. */
  sharedWith: number[];
  resizable: boolean;
  /** Why the row cannot be resized, or null. */
  reason: string | null;
}

export interface ImageUsage {
  imageIndex: number;
  mimeType: string | null;
  width: number | null;
  height: number | null;
  byteLength: number;
  textureIndices: number[];
  role: 'color' | 'data';
  materials: MaterialUse[];
  mode: ResampleMode;
}

interface Ref { material: number; slot: string; last: string }

function collectRefs(value: unknown, path: string[], texture: number[], out: Map<number, Ref[]>, material: number, depth: number): void {
  if (!isRecord(value) || depth > 6) return;
  for (const [key, child] of Object.entries(value)) {
    if (!isRecord(child)) continue;
    const here = [...path, key];
    if (key.endsWith('Texture') && index(child.index) !== null) {
      const t = child.index as number;
      out.set(t, [...(out.get(t) ?? []), { material, slot: here.join('.'), last: key }]);
      texture.push(t);
    } else collectRefs(child, here, texture, out, material, depth + 1);
  }
}

/** The image a texture shows: its source, or the one named by EXT_texture_webp when the texture has no plain source (D9). */
function textureSource(t: unknown): number | null {
  if (!isRecord(t)) return null;
  const plain = index(t.source);
  if (plain !== null) return plain;
  const ext = isRecord(t.extensions) && isRecord(t.extensions.EXT_texture_webp) ? t.extensions.EXT_texture_webp : null;
  return ext ? index(ext.source) : null;
}

export function listTextureRows(json: Json, imageBytes: (imageIndex: number) => Uint8Array | null): TextureRow[] {
  const textures = list(json.textures);
  const images = list(json.images);
  const materials = list(json.materials);
  const refs = new Map<number, Ref[]>();
  materials.forEach((m, i) => collectRefs(m, [], [], refs, i, 0));

  const tooMany = textures.length > limitValue('maxOptimizeTextures');
  const imageToTextures = new Map<number, number[]>();
  textures.forEach((t, i) => {
    const src = textureSource(t);
    if (src !== null) imageToTextures.set(src, [...(imageToTextures.get(src) ?? []), i]);
  });

  return textures.map((raw, textureIndex): TextureRow => {
    const t = isRecord(raw) ? raw : {};
    const imageIndex = textureSource(t);
    const image = imageIndex !== null && isRecord(images[imageIndex]) ? (images[imageIndex] as Json) : null;
    const bytes = imageIndex !== null && image ? imageBytes(imageIndex) : null;
    const sniffed = bytes ? sniffImage(bytes) : null;
    const siblings = imageIndex === null ? [textureIndex] : imageToTextures.get(imageIndex) ?? [textureIndex];
    // An image used by any data slot, or by none, is a data map (the stricter rule).
    const uses = siblings.flatMap((s) => refs.get(s) ?? []);
    const role: 'color' | 'data' = uses.length > 0 && uses.every((u) => COLOR_SLOTS.has(u.last)) ? 'color' : 'data';
    const mats = new Map<number, MaterialUse>();
    for (const u of refs.get(textureIndex) ?? []) {
      const name = isRecord(materials[u.material]) && typeof (materials[u.material] as Json).name === 'string' ? ((materials[u.material] as Json).name as string) : `Material ${u.material}`;
      const entry = mats.get(u.material) ?? { material: u.material, name, slots: [] };
      entry.slots.push(u.slot);
      mats.set(u.material, entry);
    }
    let reason: string | null = null;
    if (tooMany) reason = `This file has more than ${limitValue('maxOptimizeTextures')} textures, so only cleanup is offered.`;
    else if (!image || !bytes) reason = 'This texture has no embedded image data.';
    else if (sniffed?.mime !== 'image/png' && sniffed?.mime !== 'image/jpeg') reason = 'Only PNG and JPEG images can be resized.';
    else if (!sniffed.width || !sniffed.height) reason = 'The image size could not be read from its header.';
    else if (sniffed.width * sniffed.height > limitValue('maxResizeImagePixels')) reason = `The image is larger than ${limitValue('maxResizeImagePixels').toLocaleString('en-US')} pixels and cannot be resized here.`;
    const name = typeof t.name === 'string' && t.name ? t.name : image && typeof image.name === 'string' && image.name ? (image.name as string) : `Texture ${textureIndex}`;
    return {
      textureIndex, name, imageIndex, mimeType: sniffed?.mime ?? null, width: sniffed?.width ?? null, height: sniffed?.height ?? null,
      byteLength: bytes ? bytes.byteLength : null, role, materials: [...mats.values()], sharedWith: siblings.filter((s) => s !== textureIndex),
      resizable: reason === null, reason,
    };
  });
}

/** One entry per image (textures that share an image appear together). */
export function groupImages(rows: readonly TextureRow[]): ImageUsage[] {
  const byImage = new Map<number, TextureRow[]>();
  for (const r of rows) if (r.imageIndex !== null) byImage.set(r.imageIndex, [...(byImage.get(r.imageIndex) ?? []), r]);
  return [...byImage].sort(([a], [b]) => a - b).map(([imageIndex, group]) => {
    const first = group[0]!;
    const mats = new Map<number, MaterialUse>();
    for (const r of group) for (const m of r.materials) {
      const e = mats.get(m.material) ?? { material: m.material, name: m.name, slots: [] };
      e.slots.push(...m.slots);
      mats.set(m.material, e);
    }
    const role = group.some((r) => r.role === 'data') ? 'data' : 'color';
    return { imageIndex, mimeType: first.mimeType, width: first.width, height: first.height, byteLength: first.byteLength ?? 0, textureIndices: group.map((r) => r.textureIndex), role, materials: [...mats.values()], mode: role === 'color' ? 'color' : 'data' };
  });
}

/**
 * Per image, the smallest Max_Dimension set on any of its textures. Images with no value are absent (they stay unchanged).
 * A texture that shares its image therefore may get a smaller size than it asked for; the panel says so.
 */
export function effectiveMaxDimensions(rows: readonly TextureRow[], perTexture: ReadonlyMap<number, number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of rows) {
    const v = perTexture.get(r.textureIndex);
    if (v === undefined || r.imageIndex === null) continue;
    const prev = out.get(r.imageIndex);
    out.set(r.imageIndex, prev === undefined ? v : Math.min(prev, v));
  }
  return out;
}