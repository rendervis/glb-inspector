// What a UV edit is allowed to change: the exact affine map baked into each rewritten TEXCOORD_n. Pure. Built from the transform's
// report (which primitives were really rewritten, and whether their accessor was split) and the requested edits (the matrix).
// Convention: UvEditOp.matrix is the column-major 3x3 [a, b, 0, c, d, 0, tx, ty, 1] of uvMatrix() in uvEdit.ts, and
// ExpectedUvEdit.matrix is the same map as a UvMatrix { a, b, c, d, tx, ty }. matrixFromColumnMajor is the only conversion.
import type { ExpectedChanges, ExpectedTangentRewrite, ExpectedUvEdit } from './semantics';
import type { UvEditOp } from './transform/types';
import { matrixFromColumnMajor, type UvMatrix } from './uvEdit';

/**
 * Largest allowed difference per UV component between the baked value and the original with the matrix applied: float32
 * rounding of the written values, which grows with the size of the map (a 1000x tiling stores values near 1000).
 */
export function uvTolerance(m: UvMatrix): number {
  return 1e-5 * Math.max(1, Math.abs(m.a) + Math.abs(m.b) + Math.abs(m.c) + Math.abs(m.d) + Math.abs(m.tx) + Math.abs(m.ty));
}

/**
 * Adds the UV edits that the transform really performed (`report.uvEdited`) to the expected changes, one entry per
 * rewritten primitive and UV set, keyed `${mesh}/${primitive}` with the original's indices. An edit that is in the request but
 * not in the report (identity, skipped) is not listed, so the strict comparison applies to it. A reported edit with no
 * matching request, or an unreadable matrix, is not listed either (fail closed: the comparison then flags the change).
 */
export function withUvEdits(base: ExpectedChanges, edits: readonly UvEditOp[] | undefined, edited: ReadonlyArray<{ mesh: number; primitive: number; uvSet: number; split: boolean }> | undefined): ExpectedChanges {
  if (!edits || edits.length === 0 || !edited || edited.length === 0) return base;
  const uv: ExpectedUvEdit[] = [...base.uv];
  for (const done of edited) {
    const op = edits.find((e) => e.mesh === done.mesh && e.primitive === done.primitive && e.uvSet === done.uvSet);
    const matrix = op ? matrixFromColumnMajor(op.matrix) : null;
    if (!matrix) continue;
    uv.push({ key: `${done.mesh}/${done.primitive}`, uvSet: done.uvSet, matrix, toleranceUv: uvTolerance(matrix), splitAccessor: done.split });
  }
  return { ...base, uv };
}

/** Largest allowed difference per tangent component: float32 rounding of the written values (same base as the UV tolerance). */
export const TANGENT_TOLERANCE = 1e-5;

/**
 * Adds the TANGENT rewrites the transform really performed (`uvEdited[].tangentRewritten`), one entry per primitive, with the
 * matrix of the edit that caused them. A primitive whose TANGENT was left byte-identical, or that has none, is not listed, so
 * the strict comparison applies to it (it must stay exactly as it was). Fail closed like withUvEdits.
 */
export function withTangentRewrites(base: ExpectedChanges, edits: readonly UvEditOp[] | undefined, edited: ReadonlyArray<{ mesh: number; primitive: number; uvSet: number; tangentRewritten?: boolean }> | undefined): ExpectedChanges {
  if (!edits || edits.length === 0 || !edited || edited.length === 0) return base;
  const tangents: ExpectedTangentRewrite[] = [...(base.tangents ?? [])];
  for (const done of edited) {
    if (!done.tangentRewritten) continue;
    const op = edits.find((e) => e.mesh === done.mesh && e.primitive === done.primitive && e.uvSet === done.uvSet);
    const matrix = op ? matrixFromColumnMajor(op.matrix) : null;
    if (!matrix) continue;
    tangents.push({ key: `${done.mesh}/${done.primitive}`, uvSet: done.uvSet, matrix, toleranceTangent: TANGENT_TOLERANCE });
  }
  return { ...base, tangents };
}
