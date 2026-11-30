// Extra facts the destination rules need, computed from the glTF JSON and the measured metrics. Pure; no DOM, no Three.js.
// A value is null whenever its input is missing. Nothing is guessed.
import type { Metrics } from '../analysis/types';
import { readSourceModel } from '../analysis/source';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Tolerance for "on the floor" and "centred": 1 cm. */
export const PLACEMENT_TOLERANCE = 0.01;
/** Upper bound on the values visited while looking for extension names. */
const EXTENSION_VISIT_LIMIT = 200_000;
const EXTENSION_DEPTH_LIMIT = 16;

export interface TextureFact {
  image: number;
  width: number | null;
  height: number | null;
  /** null when a side is unknown. */
  square: boolean | null;
  /** True only when both sides are powers of two; null when a side is unknown. */
  powerOfTwo: boolean | null;
  smallestSide: number | null;
  /** The declared MIME type, else the sniffed one. */
  mimeType: string | null;
  dataUri: boolean;
}

export interface MaterialFact {
  index: number;
  name: string | null;
  hasBaseColorTexture: boolean;
  hasMetallicRoughnessTexture: boolean;
  doubleSided: boolean;
  /** True when a primitive or a KHR_materials_variants mapping uses the material. Absent: treat as used. */
  used?: boolean;
  /** Image behind the occlusion and metallicRoughness textures; null when the slot is empty or has no image. */
  occlusionImage?: number | null;
  metallicRoughnessImage?: number | null;
}

export interface PlacementFacts {
  minY: number;
  cx: number;
  cz: number;
  /** True when the bounds could only be estimated; the rules then say "cannot tell". */
  approximate: boolean;
  /** null when the bounds are approximate (unknown). */
  restsOnFloor: boolean | null;
  centred: boolean | null;
}

export interface Facts {
  textures: TextureFact[];
  materials: MaterialFact[];
  animations: number;
  cameras: number;
  lights: number;
  /** Declared extensionsUsed joined with the extension names actually present, sorted. */
  extensionsUsed: string[];
  /** Largest number of TEXCOORD_n attributes on any primitive; 0 when there are no primitives. */
  maxUvSets: number;
  /** null when the bounds are missing. */
  placement: PlacementFacts | null;
  /** Longest side of the bounds in the model's units (metres); null when the bounds are missing. */
  longestSide: number | null;
}

const isPowerOfTwo = (n: number): boolean => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

/** Extension names present anywhere under an `extensions` object, with a bounded traversal. */
function presentExtensions(json: Json): Set<string> {
  const found = new Set<string>();
  let visited = 0;
  const walk = (value: unknown, depth: number): void => {
    if (visited >= EXTENSION_VISIT_LIMIT || depth > EXTENSION_DEPTH_LIMIT) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (visited >= EXTENSION_VISIT_LIMIT) return;
        if (typeof item === 'object' && item !== null) { visited++; walk(item, depth + 1); }
      }
    } else if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'extras') continue;
        if (key === 'extensions' && isRecord(child)) for (const name of Object.keys(child)) found.add(name);
        if (typeof child === 'object' && child !== null) { visited++; walk(child, depth + 1); }
      }
    }
  };
  walk(json, 0);
  return found;
}

/**
 * `originalJson` is the JSON of the file as it was opened. For a file whose geometry was decoded, `json` is the plain JSON
 * and no longer names the compression extension, so the extension list also takes the original's names; everything else
 * (textures, materials, geometry) is read from `json`.
 */
export function factsOf(json: Record<string, unknown>, metrics: Metrics | null, originalJson?: Record<string, unknown> | null): Facts {
  const model = readSourceModel(json);

  const textures: TextureFact[] = model.images.map((image) => {
    const metric = metrics?.textures.find((t) => t.image === image.index) ?? null;
    const width = metric?.width ?? null;
    const height = metric?.height ?? null;
    const known = width !== null && height !== null;
    return {
      image: image.index,
      width,
      height,
      square: known ? width === height : null,
      powerOfTwo: known ? isPowerOfTwo(width) && isPowerOfTwo(height) : null,
      smallestSide: known ? Math.min(width, height) : null,
      mimeType: image.mimeType ?? metric?.mimeType ?? metric?.sniffedMimeType ?? null,
      dataUri: image.uri !== null && /^data:/i.test(image.uri),
    };
  });

  const usedMaterials = new Set<number>();
  for (const mesh of model.meshes) for (const p of mesh.primitives) { if (p.material !== null) usedMaterials.add(p.material); for (const v of p.variantMaterials) usedMaterials.add(v); }
  const imageOfSlot = (m: (typeof model.materials)[number], slot: string): number | null => {
    const ref = m.textureRefs.find((r) => r.slot === slot);
    return ref ? (model.textures[ref.texture]?.images[0] ?? null) : null;
  };

  const materials: MaterialFact[] = model.materials.map((m) => ({
    index: m.index,
    name: m.name,
    hasBaseColorTexture: m.textureRefs.some((r) => r.slot === 'pbrMetallicRoughness.baseColorTexture'),
    hasMetallicRoughnessTexture: m.textureRefs.some((r) => r.slot === 'pbrMetallicRoughness.metallicRoughnessTexture'),
    doubleSided: m.doubleSided,
    used: usedMaterials.has(m.index),
    occlusionImage: imageOfSlot(m, 'occlusionTexture'),
    metallicRoughnessImage: imageOfSlot(m, 'pbrMetallicRoughness.metallicRoughnessTexture'),
  }));

  const lightsExt = isRecord(json.extensions) && isRecord(json.extensions.KHR_lights_punctual) ? json.extensions.KHR_lights_punctual : null;

  const extensions = new Set<string>(model.extensionsUsed);
  for (const name of presentExtensions(json)) extensions.add(name);
  if (originalJson && originalJson !== json) {
    for (const name of readSourceModel(originalJson).extensionsUsed) extensions.add(name);
    for (const name of presentExtensions(originalJson)) extensions.add(name);
  }

  let maxUvSets = 0;
  for (const mesh of model.meshes) {
    for (const primitive of mesh.primitives) {
      const sets = Object.keys(primitive.attributes).filter((k) => /^TEXCOORD_\d+$/.test(k)).length;
      if (sets > maxUvSets) maxUvSets = sets;
    }
  }

  const b = metrics?.bounds ?? null;
  let placement: PlacementFacts | null = null;
  let longestSide: number | null = null;
  if (b) {
    const cx = (b.min[0] + b.max[0]) / 2;
    const cz = (b.min[2] + b.max[2]) / 2;
    const minY = b.min[1];
    placement = {
      minY,
      cx,
      cz,
      approximate: b.approximate,
      restsOnFloor: b.approximate ? null : Math.abs(minY) <= PLACEMENT_TOLERANCE,
      centred: b.approximate ? null : Math.abs(cx) <= PLACEMENT_TOLERANCE && Math.abs(cz) <= PLACEMENT_TOLERANCE,
    };
    longestSide = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  }

  return {
    textures,
    materials,
    animations: list(json.animations).length,
    cameras: list(json.cameras).length,
    lights: lightsExt ? list(lightsExt.lights).length : 0,
    extensionsUsed: [...extensions].sort(),
    maxUvSets,
    placement,
    longestSide,
  };
}
