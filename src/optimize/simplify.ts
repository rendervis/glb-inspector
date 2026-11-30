/**
 * Per-primitive simplification with meshoptimizer. Pure on typed arrays, worker-safe.
 * The loaded simplifier (`loadMeshopt().MeshoptSimplifier`) is passed in, so nothing runs at import time.
 *
 * - Vertices are never welded. Vertices split at UV seams and hard edges stay separate, and meshoptimizer
 *   keeps those attribute discontinuities. The `LockBorder` flag keeps open borders.
 * - The simplifier works in mesh space. The world scale only matters for the measured deviation.
 * - Unused vertices are left in place (vertex arrays are not compacted). The transform step prunes them later.
 */
import { shapeDeviation, type DeviationSurface, type ShapeDeviation } from "./shapeDeviation";

export interface MeshoptSimplifierLike {
  simplify(
    indices: Uint32Array,
    positions: Float32Array,
    positionsStride: number,
    targetIndexCount: number,
    targetError: number,
    flags?: string[],
  ): [Uint32Array, number];
  simplifyWithAttributes(
    indices: Uint32Array,
    positions: Float32Array,
    positionsStride: number,
    attributes: Float32Array,
    attributesStride: number,
    weights: number[],
    vertexLock: Uint8Array | null,
    targetIndexCount: number,
    targetError: number,
    flags?: string[],
  ): [Uint32Array, number];
  getScale(positions: Float32Array, positionsStride: number): number;
}

export interface SimplifyInput {
  /** Mesh-space positions, xyz per vertex. */
  positions: Float32Array;
  indices: Uint32Array;
  normals?: Float32Array;
  /** Only the first set (TEXCOORD_0) steers the simplification. */
  uvs?: Float32Array[];
  /** Largest world scale among the nodes that draw the mesh. */
  worldScale: number;
}

export interface SimplifyResult {
  indices: Uint32Array;
  triangles: number;
  /** meshoptimizer's own error estimate in mesh-space units (not the measured deviation). */
  errorEstimate: number;
}

/** Attribute weights: normals 0.5 per component, uv 1.0 per component (uv seams matter more than shading). */
export const NORMAL_WEIGHT = 0.5;
export const UV_WEIGHT = 1.0;

export const MIN_RATIO = 0.05;
export const SEARCH_STEPS = 6;

export function simplifyPrimitive(
  input: SimplifyInput,
  targetRatio: number,
  simplifier: MeshoptSimplifierLike,
): SimplifyResult {
  const { positions, indices } = input;
  const triangles = Math.floor(indices.length / 3);
  const ratio = Math.min(1, Math.max(0, targetRatio));
  if (triangles === 0 || ratio >= 1) return { indices, triangles, errorEstimate: 0 };
  const vertexCount = Math.floor(positions.length / 3);
  const target = Math.max(3, Math.floor(triangles * ratio) * 3);

  const normals = input.normals && input.normals.length === vertexCount * 3 ? input.normals : null;
  const uv0 = input.uvs?.[0] && input.uvs[0].length === vertexCount * 2 ? input.uvs[0] : null;
  const stride = (normals ? 3 : 0) + (uv0 ? 2 : 0);
  // Error limit relative to the mesh extent; the target count drives the result, the measured deviation decides.
  const maxError = 1;
  const flags = ["LockBorder"];

  let out: Uint32Array;
  let err: number;
  if (stride === 0) {
    [out, err] = simplifier.simplify(indices, positions, 3, target, maxError, flags);
  } else {
    const attrs = new Float32Array(vertexCount * stride);
    const weights: number[] = [];
    if (normals) weights.push(NORMAL_WEIGHT, NORMAL_WEIGHT, NORMAL_WEIGHT);
    if (uv0) weights.push(UV_WEIGHT, UV_WEIGHT);
    for (let v = 0; v < vertexCount; v++) {
      let o = v * stride;
      if (normals) {
        attrs[o++] = normals[v * 3]!;
        attrs[o++] = normals[v * 3 + 1]!;
        attrs[o++] = normals[v * 3 + 2]!;
      }
      if (uv0) {
        attrs[o++] = uv0[v * 2]!;
        attrs[o++] = uv0[v * 2 + 1]!;
      }
    }
    [out, err] = simplifier.simplifyWithAttributes(
      indices, positions, 3, attrs, stride, weights, null, target, maxError, flags,
    );
  }
  // The returned error is relative to the mesh extent; convert to mesh-space units.
  const errorEstimate = err * simplifier.getScale(positions, 3);
  return { indices: out, triangles: Math.floor(out.length / 3), errorEstimate };
}

export interface SimplifyToDeviationResult {
  indices: Uint32Array;
  triangles: number;
  fromTriangles: number;
  deviationM: { max: number; p99: number };
  ratio: number;
}

export type DeviationMeasure = (
  a: DeviationSurface,
  b: DeviationSurface,
) => Pick<ShapeDeviation, "maxM" | "p99M">;

/**
 * Binary search (6 steps, ratio in [0.05, 1]) for the lowest triangle count whose MEASURED two-way
 * deviation, with positions scaled by worldScale, is at most maxDeviationM. Returns the original
 * indices (ratio 1, deviation 0) when no reduction fits.
 */
export function simplifyToDeviation(
  input: SimplifyInput,
  maxDeviationM: number,
  simplifier: MeshoptSimplifierLike,
  measure: DeviationMeasure = shapeDeviation,
): SimplifyToDeviationResult {
  const fromTriangles = Math.floor(input.indices.length / 3);
  const original: SimplifyToDeviationResult = {
    indices: input.indices,
    triangles: fromTriangles,
    fromTriangles,
    deviationM: { max: 0, p99: 0 },
    ratio: 1,
  };
  if (fromTriangles === 0 || !(maxDeviationM >= 0)) return original;

  const s = input.worldScale;
  const scaled = new Float32Array(input.positions.length);
  for (let i = 0; i < scaled.length; i++) scaled[i] = input.positions[i]! * s;
  const srcSurface: DeviationSurface = { positions: scaled, indices: input.indices };

  let best = original;
  let lo = MIN_RATIO;
  let hi = 1;
  for (let step = 0; step < SEARCH_STEPS; step++) {
    const mid = (lo + hi) / 2;
    const r = simplifyPrimitive(input, mid, simplifier);
    if (r.triangles >= best.triangles) {
      // No gain at this ratio; a lower one might still help.
      hi = mid;
      continue;
    }
    const d = measure(srcSurface, { positions: scaled, indices: r.indices });
    if (d.maxM <= maxDeviationM) {
      best = {
        indices: r.indices,
        triangles: r.triangles,
        fromTriangles,
        deviationM: { max: d.maxM, p99: d.p99M },
        ratio: mid,
      };
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}
