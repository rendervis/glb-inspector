// Pure estimate of what the optimize options would save, shown before anything runs. It is display only: no gate,
// download or export decision reads it. Unknown inputs contribute no change, so it never claims unsupported savings.
// There is deliberately no geometry simplification: triangles are always unchanged.
import { fitDimensions } from './resample';
import type { StripOptions } from './stripOptions';

export interface EstimateTexture {
  textureIndex: number;
  imageIndex: number | null;
  width: number | null;
  height: number | null;
  encodedBytes: number | null;
  usedByMaterials: readonly number[];
  resizable: boolean;
  /** imageIndex of the first byte-identical image, or null when this image is not a duplicate. */
  duplicateOf: number | null;
}

export interface EstimateInput {
  fileBytes: number;
  /** Rendered triangles; null until the analysis is done. */
  triangles: number | null;
  textures: readonly EstimateTexture[];
  /** Materials the texture-usage finding reports as unused. */
  unusedMaterials: readonly number[];
}

export type EstimateRowId = 'triangles' | 'textures' | 'largestTexture' | 'textureBytes' | 'fileBytes';
export interface EstimateRow { id: EstimateRowId; label: string; original: number | null; optimized: number | null }
export interface EstimateResult { rows: [EstimateRow, EstimateRow, EstimateRow, EstimateRow, EstimateRow] }

interface ImageGroup { bytes: number | null; width: number | null; height: number | null; resizable: boolean; max: number | null }

const known = (n: number | null): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** Distinct images (bytes are stored once per image). `key` maps a texture to its image group. */
function groupImages(textures: readonly EstimateTexture[], key: (t: EstimateTexture) => string, limits: ReadonlyMap<number, number>): Map<string, ImageGroup> {
  const groups = new Map<string, ImageGroup>();
  for (const t of textures) {
    const k = key(t);
    const g = groups.get(k) ?? { bytes: null, width: null, height: null, resizable: true, max: null };
    if (g.bytes === null && known(t.encodedBytes)) {
      g.bytes = t.encodedBytes;
      g.width = t.width;
      g.height = t.height;
    }
    if (!t.resizable) g.resizable = false;
    const limit = limits.get(t.textureIndex);
    if (limit !== undefined && (g.max === null || limit < g.max)) g.max = limit; // shared image: the smallest limit applies
    groups.set(k, g);
  }
  return groups;
}

const sumBytes = (groups: Iterable<ImageGroup>, resized: boolean): number => {
  let total = 0;
  for (const g of groups) {
    if (!known(g.bytes)) continue;
    let bytes = g.bytes;
    if (resized && g.resizable && g.max !== null && known(g.width) && known(g.height) && g.width > 0 && g.height > 0) {
      const fit = fitDimensions(g.width, g.height, g.max);
      if (fit.changed) bytes = Math.min(bytes, Math.round(bytes * ((fit.width * fit.height) / (g.width * g.height))));
    }
    total += bytes;
  }
  return total;
};

/** limits: the per-texture caps the run's first attempt applies (Budgets and Advanced overrides); none = textures keep their size. */
export function estimateOptimized(input: EstimateInput, options: Pick<StripOptions, 'dedup' | 'prune'>, limits: ReadonlyMap<number, number> = new Map()): EstimateResult {
  const unused = new Set(input.unusedMaterials);
  const imageKey = (t: EstimateTexture) => (t.imageIndex === null ? `t${t.textureIndex}` : `i${t.imageIndex}`);
  const mergedKey = (t: EstimateTexture) => (options.dedup && t.duplicateOf !== null ? `i${t.duplicateOf}` : imageKey(t));

  const survivors = options.prune ? input.textures.filter((t) => t.usedByMaterials.some((m) => !unused.has(m))) : input.textures;

  const originalBytes = sumBytes(groupImages(input.textures, imageKey, new Map()).values(), false);
  const optimizedBytes = Math.min(originalBytes, sumBytes(groupImages(survivors, mergedKey, limits).values(), true));

  // The resolution a run gives the textures (the largest side): the count alone does not show that 2048 px became 256 px.
  const sideOf = (groups: Iterable<ImageGroup>, resized: boolean): number => {
    let m = 0;
    for (const g of groups) {
      if (!known(g.width) || !known(g.height)) continue;
      const fit = resized && g.resizable && g.max !== null && g.width > 0 && g.height > 0 ? fitDimensions(g.width, g.height, g.max) : { width: g.width, height: g.height };
      m = Math.max(m, fit.width, fit.height);
    }
    return m;
  };
  const fileBytes = Math.max(0, input.fileBytes);
  const optimizedFile = Math.min(fileBytes, Math.max(0, fileBytes - (originalBytes - optimizedBytes)));

  return {
    rows: [
      { id: 'triangles', label: 'Triangles', original: input.triangles, optimized: input.triangles },
      { id: 'textures', label: 'Number of textures', original: input.textures.length, optimized: survivors.length },
      { id: 'largestTexture', label: 'Largest texture side', original: sideOf(groupImages(input.textures, imageKey, new Map()).values(), false), optimized: sideOf(groupImages(survivors, mergedKey, limits).values(), true) },
      { id: 'textureBytes', label: 'Total texture size', original: originalBytes, optimized: optimizedBytes },
      { id: 'fileBytes', label: 'GLB file size', original: fileBytes, optimized: optimizedFile },
    ],
  };
}
