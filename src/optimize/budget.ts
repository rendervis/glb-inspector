// Aggregate memory accounting for the optimize workflow. Per-file limits do not bound it: the original, the worker
// copies, the working document, the output, the image processing and both preview models can all exist together.
// Estimates are conservative arithmetic on measured file facts; they are never shown as measurements.
import { formatLimit, limitValue } from '../safety/limits';
import { LimitExceededError, type Violation } from '../safety/violation';

export interface ResizeWorkItem {
  /** Declared (header) size of the source image. */
  width: number;
  height: number;
  /** Size after resizing. */
  targetWidth: number;
  targetHeight: number;
  encodedBytes: number;
}

export interface MemoryInputs {
  fileBytes: number;
  /** From Preflight; null when it could not be determined (compressed data and so on). */
  decodedTextureBytes: number | null;
  vertices: number | null;
  indices: number | null;
  resizes: readonly ResizeWorkItem[];
  /** Decoded RGBA bytes (width x height x 4) of the largest image being re-encoded; 0 or absent when nothing is encoded. */
  encodeRgbaBytes?: number;
  /** Triangles of the largest mesh when the run simplifies; 0 or absent otherwise. */
  simplifyTriangles?: number;
}

export interface MemoryEstimate {
  total: number;
  parts: {
    originalHeld: number;
    transformCopies: number;
    workingDocument: number;
    output: number;
    resizeWorkingSets: number;
    /** Re-encoding: the decoded source, the candidate pixels and the decoded candidate, three RGBA buffers of the largest image. */
    encodeWorkingSet: number;
    /** Simplification: index and position copies, the scaled positions and the grid of the deviation measurement, about 64 bytes per triangle of the largest mesh. */
    simplifyWorkingSet: number;
    verification: number;
    previews: number;
  };
}

export type EstimateResult = { ok: true; estimate: MemoryEstimate } | { ok: false; reason: string };

/** Estimated working bytes per triangle of the largest mesh while it is simplified and measured. */
export const SIMPLIFY_BYTES_PER_TRIANGLE = 64;

/** Triangles of the mesh with the most triangles (all its primitives), from the declared accessor counts; 0 when none can be read. */
export function largestMeshTriangles(json: unknown): number {
  const root = (typeof json === 'object' && json !== null ? json : {}) as { meshes?: unknown; accessors?: unknown };
  const accessors = Array.isArray(root.accessors) ? root.accessors : [];
  const countOf = (i: unknown): number => {
    const a = typeof i === 'number' ? accessors[i] : null;
    return typeof a === 'object' && a !== null && typeof (a as { count?: unknown }).count === 'number' ? (a as { count: number }).count : 0;
  };
  let largest = 0;
  for (const mesh of Array.isArray(root.meshes) ? root.meshes : []) {
    const prims = typeof mesh === 'object' && mesh !== null && Array.isArray((mesh as { primitives?: unknown }).primitives) ? (mesh as { primitives: unknown[] }).primitives : [];
    let total = 0;
    for (const p of prims) {
      if (typeof p !== 'object' || p === null) continue;
      const prim = p as { indices?: unknown; attributes?: { POSITION?: unknown } };
      total += Math.floor((prim.indices !== undefined ? countOf(prim.indices) : countOf(prim.attributes?.POSITION)) / 3);
    }
    largest = Math.max(largest, total);
  }
  return largest;
}

/** Working set of one resize: encoded in, decoded + ImageData, resampled + ImageData, encoded out. */
export function resizeWorkingSet(r: ResizeWorkItem): number {
  return r.encodedBytes + 2 * r.width * r.height * 4 + 2 * r.targetWidth * r.targetHeight * 4 + r.encodedBytes;
}

export function estimateOptimizeMemory(input: MemoryInputs): EstimateResult {
  const { fileBytes, decodedTextureBytes, vertices, indices } = input;
  if (decodedTextureBytes === null || vertices === null || indices === null) {
    return { ok: false, reason: 'The memory this file needs cannot be estimated (its textures or geometry are compressed or their sizes are not declared), so optimization was not started.' };
  }
  const slots = limitValue('maxConcurrentResizes');
  const largest = input.resizes.map(resizeWorkingSet).sort((a, b) => b - a).slice(0, slots);
  const preview = decodedTextureBytes + vertices * 48 + indices * 4;
  const parts = {
    originalHeld: fileBytes,
    transformCopies: 2 * fileBytes,
    workingDocument: fileBytes,
    output: fileBytes,
    resizeWorkingSets: largest.reduce((a, b) => a + b, 0),
    encodeWorkingSet: 3 * (input.encodeRgbaBytes ?? 0),
    simplifyWorkingSet: SIMPLIFY_BYTES_PER_TRIANGLE * (input.simplifyTriangles ?? 0),
    verification: fileBytes + decodedTextureBytes,
    previews: 2 * preview,
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { ok: true, estimate: { total, parts } };
}

/** The refusal text when an estimate is over the budget, or null when it fits. */
export function budgetRefusal(estimate: MemoryEstimate): string | null {
  const max = limitValue('maxOptimizeMemoryBytes');
  if (estimate.total <= max) return null;
  return `Estimated working memory ${formatLimit('maxOptimizeMemoryBytes', estimate.total)} exceeds the limit of ${formatLimit('maxOptimizeMemoryBytes')}. Choose fewer or smaller textures, or optimize a smaller file. (This is an estimate from the file's declared sizes, not a measurement.)`;
}

/** Tracks real byte counts by category while a run is in progress and throws when the sum passes the budget. */
export class BudgetMeter {
  private readonly live = new Map<string, number>();

  constructor(private readonly max: number = limitValue('maxOptimizeMemoryBytes')) {}

  get total(): number {
    let sum = 0;
    for (const v of this.live.values()) sum += v;
    return sum;
  }

  /** Set the live bytes of one category (for example one posted buffer or one in-flight resize). */
  set(category: string, bytes: number): void {
    if (bytes <= 0) this.live.delete(category);
    else this.live.set(category, bytes);
    this.check();
  }

  release(category: string): void {
    this.live.delete(category);
  }

  clear(): void {
    this.live.clear();
  }

  private check(): void {
    const total = this.total;
    if (total > this.max) {
      const violation: Violation = {
        kind: 'exceeds', limit: 'maxOptimizeMemoryBytes', value: total, max: this.max,
        detail: 'Bytes held by the optimization at this moment, counted from real buffer lengths and decoded image sizes.',
      };
      throw new LimitExceededError(violation);
    }
  }
}