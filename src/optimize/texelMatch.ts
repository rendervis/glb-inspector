/** Pure per-axis texel-density helpers for "Auto-match texture scale" (Requirement 14). */

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

export interface UvTriangle { a: Vec3; b: Vec3; c: Vec3; uva: Vec2; uvb: Vec2; uvc: Vec2 }

/** Target density used when no other tiled part shares the texture. */
export const DEFAULT_TARGET_DENSITY_PX_M = 512;

const len = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);

/**
 * World derivatives per UV unit (dP/du, dP/dv) of one triangle.
 * Null when the UV area is zero or any value is not finite.
 */
export function triangleUvJacobian(
  p0: Vec3, p1: Vec3, p2: Vec3, uv0: Vec2, uv1: Vec2, uv2: Vec2,
): { du: Vec3; dv: Vec3; uvArea: number } | null {
  const du1 = uv1[0] - uv0[0], dv1 = uv1[1] - uv0[1];
  const du2 = uv2[0] - uv0[0], dv2 = uv2[1] - uv0[1];
  const det = du1 * dv2 - du2 * dv1;
  if (!Number.isFinite(det) || det === 0) return null;
  const du: Vec3 = [0, 0, 0];
  const dv: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const e1 = p1[i] - p0[i], e2 = p2[i] - p0[i];
    du[i] = (e1 * dv2 - e2 * dv1) / det;
    dv[i] = (e2 * du1 - e1 * du2) / det;
  }
  if (![...du, ...dv].every(Number.isFinite)) return null;
  return { du, dv, uvArea: Math.abs(det) / 2 };
}

/**
 * Metres of surface per UV unit along u and along v, as the UV-area weighted mean
 * of the per-triangle Jacobian column lengths. Null when no triangle has UV area.
 */
export function axisWorldPerUv(tris: readonly UvTriangle[]): { u: number; v: number } | null {
  let sumU = 0, sumV = 0, sumW = 0;
  for (const t of tris) {
    const j = triangleUvJacobian(t.a, t.b, t.c, t.uva, t.uvb, t.uvc);
    if (!j) continue;
    sumU += len(j.du) * j.uvArea;
    sumV += len(j.dv) * j.uvArea;
    sumW += j.uvArea;
  }
  if (!(sumW > 0)) return null;
  const u = sumU / sumW, v = sumV / sumW;
  return Number.isFinite(u) && Number.isFinite(v) && u > 0 && v > 0 ? { u, v } : null;
}

export interface PartDensity { partId: string; densityPxM: number }
export interface GroupTarget { density: number; source: 'default' | 'median'; /** partIds whose density gave the median (one, or the two middle ones). */ sourceIds: string[] }

/**
 * One reference density for a group of parts sharing a texture: the median of ALL members' densities, computed once.
 * A median of the OTHER parts would make two parts swap densities and never match. A group with no usable member gets the default.
 */
export function groupTargetDensity(parts: readonly PartDensity[]): GroupTarget {
  const ok = parts
    .filter((p) => Number.isFinite(p.densityPxM) && p.densityPxM > 0)
    .sort((x, y) => x.densityPxM - y.densityPxM);
  if (parts.length < 2 || ok.length === 0) return { density: DEFAULT_TARGET_DENSITY_PX_M, source: 'default', sourceIds: [] };
  const mid = ok.length >> 1;
  if (ok.length % 2) return { density: ok[mid]!.densityPxM, source: 'median', sourceIds: [ok[mid]!.partId] };
  const lo = ok[mid - 1]!, hi = ok[mid]!;
  return { density: (lo.densityPxM + hi.densityPxM) / 2, source: 'median', sourceIds: [lo.partId, hi.partId] };
}
/**
 * UV scale that moves a part from `currentDensityPxM` to `targetDensityPxM`.
 * UV' = s * UV makes the surface per UV unit w / s, so density is texSize * s / w and s = target / current.
 * Both axes get the same factor, which keeps the part's own aspect. Null for bad input.
 */
export function scaleForTargetDensity(
  axis: { u: number; v: number }, currentDensityPxM: number, targetDensityPxM: number,
): { scaleU: number; scaleV: number } | null {
  const ok = (x: number) => Number.isFinite(x) && x > 0;
  if (!ok(axis.u) || !ok(axis.v) || !ok(currentDensityPxM) || !ok(targetDensityPxM)) return null;
  const s = targetDensityPxM / currentDensityPxM;
  return ok(s) ? { scaleU: s, scaleV: s } : null;
}
