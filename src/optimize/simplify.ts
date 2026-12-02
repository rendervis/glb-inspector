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
  const kept = keepWholeParts(indices, positions, out);
  return { indices: kept, triangles: Math.floor(kept.length / 3), errorEstimate };
}

/**
 * A simplification may thin a part, never remove it: a disconnected part of the primitive (a screw, a cap) that has no triangle left
 * gets its original triangles back. Parts are connected through shared vertex positions, so UV seams and hard edges do not split them.
 * Verification checks the same rule, so a copy is never blocked for a part the simplifier dropped.
 */
const partsCache = new WeakMap<object, Int32Array>();
/** Part label per vertex (shared positions and triangles connect), computed once per primitive and reused by every preview. */
function partLabels(original: ArrayLike<number>, positions: ArrayLike<number>): Int32Array {
  const hit = typeof original === 'object' ? partsCache.get(original as object) : undefined;
  if (hit && hit.length === Math.floor(positions.length / 3)) return hit;
  const labels = computePartLabels(original, positions);
  if (typeof original === 'object') partsCache.set(original as object, labels);
  return labels;
}
/** Computes and caches the part labels of a primitive ahead of the first preview (the editor's load), so dragging stays fast. */
export function warmWholeParts(original: ArrayLike<number>, positions: ArrayLike<number>): void { partLabels(original, positions); }
export function keepWholeParts(original: ArrayLike<number>, positions: ArrayLike<number>, simplified: Uint32Array): Uint32Array {
  const label = partLabels(original, positions);
  const vc = label.length;
  const alive = new Uint8Array(vc);
  for (let i = 0; i < simplified.length; i++) { const v = simplified[i]!; if (v < vc) alive[label[v]!] = 1; }
  const n = Math.floor(original.length / 3);
  let missing = 0;
  for (let t = 0; t < n; t++) { const a = original[t * 3]!; if (a < vc && !alive[label[a]!]) missing++; }
  if (missing === 0) return simplified;
  const out = new Uint32Array(simplified.length + missing * 3);
  out.set(simplified, 0);
  let o = simplified.length;
  for (let t = 0; t < n; t++) { const a = original[t * 3]!; if (a < vc && !alive[label[a]!]) { out[o++] = a; out[o++] = original[t * 3 + 1]!; out[o++] = original[t * 3 + 2]!; } }
  return out;
}
function computePartLabels(original: ArrayLike<number>, positions: ArrayLike<number>): Int32Array {
  const vc = Math.floor(positions.length / 3);
  const parent = new Int32Array(vc);
  for (let i = 0; i < vc; i++) parent[i] = i;
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; } return x; };
  const unite = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
  // Weld equal positions with a numeric hash (no string keys): bucket head per hash, chain per vertex, exact comparison on a hit.
  const size = 1 << Math.max(10, Math.ceil(Math.log2(vc * 2 + 1)));
  const head = new Int32Array(size).fill(-1), next = new Int32Array(vc).fill(-1);
  const f = new Float32Array(3), u = new Uint32Array(f.buffer);
  for (let v = 0; v < vc; v++) {
    f[0] = positions[v * 3]!; f[1] = positions[v * 3 + 1]!; f[2] = positions[v * 3 + 2]!;
    const h = (Math.imul(u[0]!, 73856093) ^ Math.imul(u[1]!, 19349663) ^ Math.imul(u[2]!, 83492791)) & (size - 1);
    let w = head[h]!;
    while (w >= 0 && !(positions[w * 3] === positions[v * 3] && positions[w * 3 + 1] === positions[v * 3 + 1] && positions[w * 3 + 2] === positions[v * 3 + 2])) w = next[w]!;
    if (w >= 0) unite(v, w); else { next[v] = head[h]!; head[h] = v; }
  }
  const n = Math.floor(original.length / 3);
  for (let t = 0; t < n; t++) { const a = original[t * 3]!, b = original[t * 3 + 1]!, c = original[t * 3 + 2]!; if (a < vc && b < vc && c < vc) { unite(a, b); unite(a, c); } }
  const label = new Int32Array(vc);
  for (let v = 0; v < vc; v++) label[v] = find(v);
  return label;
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
