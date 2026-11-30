/**
 * Chooses which meshes to simplify for a run. Pure on typed arrays and worker-safe: the loaded meshoptimizer simplifier is
 * passed in. The transform step (src/optimize/transform) offers the meshes it may change and applies the indices returned here.
 *
 *  - Budget: while the rendered triangles exceed the budget, the mesh reduction that removes the most rendered triangles per
 *    millimetre of measured shape change goes first. A mesh drawn by several nodes counts once per node.
 *  - Each mesh is reduced to the lowest triangle count whose MEASURED two-way deviation stays within the limit (simplifyToDeviation).
 *  - When every reduction within the limit is applied and the budget is still exceeded, the reductions stay and the report says so.
 *  - Explicit ratios (Edit mode) are applied as asked when their measured deviation fits the limit.
 *  - Nothing is merged, removed or renamed: only the index list of a primitive changes.
 */
import { shapeDeviation, type DeviationSurface } from './shapeDeviation';
import { simplifyPrimitive, simplifyToDeviation, type MeshoptSimplifierLike } from './simplify';
import type { SimplifiedPart, SimplifyFunction, SimplifyMeshInput, SimplifyOutcome, SimplifySkipped } from './transform/types';

export interface SimplifySettings {
  /** Shape-change limit in metres of the original scene (1 mm = 0.001). */
  maxDeviationM: number;
  /** Rendered triangle budget, or null when only explicit ratios apply. */
  budget: number | null;
  /** Edit mode: mesh index -> target triangle ratio. */
  perMesh?: ReadonlyMap<number, number>;
}

/**
 * The search aims a little below the limit. Verification later re-measures the written copy (compacted vertices and the
 * world matrix in float64 give slightly different sample points), and a result measured at exactly the limit could land above it.
 */
export const SELECTION_MARGIN = 0.98;

interface Candidate {
  mesh: SimplifyMeshInput;
  parts: Array<{ primitive: number; indices: Uint32Array; from: number; to: number; deviationM: number }>;
  removedRendered: number;
  deviationM: number;
}

const fmtCount = (n: number): string => n.toLocaleString('en-US');
const fmtMm = (m: number): string => String(Number((m * 1000).toFixed(2)));
const meshTriangles = (m: SimplifyMeshInput): number => m.primitives.reduce((n, p) => n + Math.floor(p.indices.length / 3), 0);

export function makeSimplifyFunction(simplifier: MeshoptSimplifierLike, settings: SimplifySettings): SimplifyFunction {
  const limit = settings.maxDeviationM;
  const target = limit * SELECTION_MARGIN;
  return (meshes, context): SimplifyOutcome => {
    const replacements = new Map<string, Uint32Array>();
    const skipped: SimplifySkipped[] = [];
    const parts: SimplifiedPart[] = [];
    const before = context.fixedTriangles + meshes.reduce((n, m) => n + meshTriangles(m) * m.drawCount, 0);
    let rendered = before;

    const take = (c: Candidate): void => {
      for (const p of c.parts) {
        replacements.set(`${c.mesh.mesh}/${p.primitive}`, p.indices);
        parts.push({ mesh: c.mesh.mesh, primitive: p.primitive, fromTriangles: p.from, toTriangles: p.to, deviationM: p.deviationM });
      }
      rendered -= c.removedRendered;
    };
    const candidate = (mesh: SimplifyMeshInput, reduce: (p: SimplifyMeshInput['primitives'][number]) => { indices: Uint32Array; triangles: number; deviationM: number }): Candidate | null => {
      const list: Candidate['parts'] = [];
      for (const prim of mesh.primitives) {
        const from = Math.floor(prim.indices.length / 3);
        const r = reduce(prim);
        if (r.triangles < from && r.triangles > 0) list.push({ primitive: prim.primitive, indices: r.indices, from, to: r.triangles, deviationM: r.deviationM });
      }
      if (list.length === 0) return null;
      return { mesh, parts: list, removedRendered: list.reduce((n, p) => n + (p.from - p.to), 0) * mesh.drawCount, deviationM: Math.max(...list.map((p) => p.deviationM)) };
    };
    const inputOf = (mesh: SimplifyMeshInput, p: SimplifyMeshInput['primitives'][number]) => ({
      positions: p.positions, indices: p.indices, ...(p.normals ? { normals: p.normals } : {}), ...(p.uvs ? { uvs: p.uvs } : {}), worldScale: mesh.worldScale,
    });

    // 1. explicit ratios
    const explicit = settings.perMesh ?? new Map<number, number>();
    const rest: SimplifyMeshInput[] = [];
    for (const mesh of meshes) {
      const ratio = explicit.get(mesh.mesh);
      if (ratio === undefined) { rest.push(mesh); continue; }
      let over = false;
      const c = candidate(mesh, (p) => {
        const input = inputOf(mesh, p);
        const r = simplifyPrimitive(input, ratio, simplifier);
        if (r.triangles >= Math.floor(p.indices.length / 3)) return { indices: p.indices, triangles: r.triangles, deviationM: 0 };
        const d = measure(input, r.indices);
        if (d > target) { over = true; return { indices: p.indices, triangles: Infinity, deviationM: 0 }; }
        return { indices: r.indices, triangles: r.triangles, deviationM: d };
      });
      if (over) skipped.push({ mesh: mesh.mesh, reason: `a ${Math.round(ratio * 100)}% level of detail would change its shape by more than ${fmtMm(limit)} mm` });
      else if (c) take(c);
    }

    // 2. budget
    let budgetReached: boolean | null = null;
    let message: string | null = null;
    const budget = settings.budget;
    if (budget !== null) {
      if (rendered > budget) {
        const candidates: Candidate[] = [];
        for (const mesh of rest) {
          const c = candidate(mesh, (p) => {
            const r = simplifyToDeviation(inputOf(mesh, p), target, simplifier);
            return { indices: r.indices, triangles: r.triangles, deviationM: r.deviationM.max };
          });
          if (c) candidates.push(c);
        }
        const score = (c: Candidate) => c.removedRendered / Math.max(c.deviationM * 1000, 0.001);
        candidates.sort((a, b) => score(b) - score(a) || a.mesh.mesh - b.mesh.mesh);
        for (const c of candidates) {
          if (rendered <= budget) break;
          take(c);
        }
      }
      budgetReached = rendered <= budget;
      if (!budgetReached) message = `Triangle budget not reached: ${fmtCount(rendered)} triangles left (budget ${fmtCount(budget)}) with every part at the shape-change limit of ${fmtMm(limit)} mm.`;
    }
    return {
      replacements,
      report: {
        parts: parts.sort((a, b) => a.mesh - b.mesh || a.primitive - b.primitive), skipped, trianglesBefore: before, trianglesAfter: rendered,
        maxDeviationM: parts.reduce((m, p) => Math.max(m, p.deviationM), 0), limitM: limit, budget, budgetReached, message,
      },
    };
  };
}

/** Measured two-way deviation of the new indices from the original, in world units. */
function measure(input: { positions: Float32Array; indices: Uint32Array; worldScale: number }, indices: Uint32Array): number {
  const scaled = new Float32Array(input.positions.length);
  for (let i = 0; i < scaled.length; i++) scaled[i] = input.positions[i]! * input.worldScale;
  const a: DeviationSurface = { positions: scaled, indices: input.indices };
  return shapeDeviation(a, { positions: scaled, indices }).maxM;
}
