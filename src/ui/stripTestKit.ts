import { compareResults } from '../optimize/compare';
import { estimateOptimized } from '../optimize/estimate';
import type { SemanticReport } from '../optimize/semantics';
import type { ImageOutcome, OptimizeState } from '../optimize/session';
import { DEFAULT_STRIP_OPTIONS } from '../optimize/stripOptions';
import type { TextureRow } from '../optimize/textureUsage';
import type { VerifyResult } from '../optimize/verify';
import type { StripState } from './optimizeStripModel';

// Shared builders for the strip tests.
export const row = (i: number, over: Partial<TextureRow> = {}): TextureRow => ({
  textureIndex: i, name: `Texture ${i}`, imageIndex: i, mimeType: 'image/png', width: 1024, height: 512, byteLength: 50_000, role: 'color',
  materials: [{ material: i, name: `Mat${i}`, slots: ['pbrMetallicRoughness.baseColorTexture'] }], sharedWith: [], resizable: true, reason: null, ...over,
});
export const outcome = (i: number, status: 'resized' | 'unchanged'): ImageOutcome => ({ imageIndex: i, textureIndices: [i], materials: [], requestedMax: 256, status, reason: status === 'unchanged' ? 'kept' : null, fromBytes: 50_000, toBytes: status === 'resized' ? 9_000 : null, fromSize: [1024, 512], toSize: status === 'resized' ? [256, 128] : null });
export const running = (images: ImageOutcome[]): OptimizeState<VerifyResult> => ({ status: 'running', step: 'resizing', completedSteps: 1 + images.length, totalSteps: 5, fraction: (1 + images.length) / 5, imagesDone: images.length, imagesTotal: 2, images });

const semantics: SemanticReport = { checks: [{ id: 'geometry', title: 'Geometry data', status: 'preserved', details: [] }], removed: { materials: 1, meshes: 0, textures: 0, images: 0, accessors: 2 }, allPreserved: true };
export function verification(original: number, optimized: number, allowed = true): VerifyResult {
  return {
    outputValid: true, problems: [], measurements: null, semantics, previewAttached: true, byteLength: optimized, newErrorIds: [],
    comparison: compareResults({ byteLength: original, measurements: null }, { byteLength: optimized, measurements: null }, { resizedImages: 1, semantics }),
    gate: { allowed, reasons: allowed ? [] : ['Geometry data changed: something'] },
  };
}
export const done = (v: VerifyResult): OptimizeState<VerifyResult> => ({ status: 'done', result: { fileName: 'a-optimized.glb', output: new Uint8Array(1), report: { applied: ['prune', 'dedup'] } as never, images: [outcome(0, 'resized')], verification: v } });

export const rows = [row(0), row(1)];
export function stripState(over: Partial<StripState> = {}): StripState {
  const options = over.options ?? DEFAULT_STRIP_OPTIONS;
  const textures = rows.map((r) => ({ textureIndex: r.textureIndex, imageIndex: r.imageIndex, width: r.width, height: r.height, encodedBytes: r.byteLength, usedByMaterials: [r.textureIndex], resizable: r.resizable, duplicateOf: null }));
  return {
    availability: { ok: true }, resize: { status: 'ok' }, options, rows, state: { status: 'idle' }, variant: 'original', copyKey: null, downloadStarted: false,
    estimate: estimateOptimized({ fileBytes: 200_000, triangles: 1000, textures, unusedMaterials: [] }, options), advancedOpen: false, inputs: new Map(), errors: new Map(), focus: null, ...over,
  };
}
