// Tangent frames derived from geometry and UVs (Requirement 15.1). Pure, no imports, worker-safe; shared by the exporter
// (this folder), the Working_Preview and the comparison so all three write and expect the same values.
//
// The tangent of a vertex is the direction of increasing U on the surface: dP/du of its triangles, projected into the plane of
// the vertex normal, each normalised and weighted by the corner angle (the MikkTSpace weighting), then normalised. It depends on
// the real UV density along each axis, so a UV rotation on a surface stretched 2:1 does NOT simply rotate the old tangent.
// Handedness: w = c * sign(dot(cross(N, T), dP/dv)), where c (+1 or -1) is read from the asset's own TANGENT and UVs, so the
// asset's convention is kept and a mirrored map flips w.

export interface TangentGeometry {
  /** Vertex positions, `positionStride` floats per vertex (xyz first). */
  positions: ArrayLike<number>;
  positionStride: number;
  /** Vertex normals, `normalStride` floats per vertex. */
  normals: ArrayLike<number>;
  normalStride: number;
  /** Two floats per vertex: the UVs the tangents follow. */
  uvs: ArrayLike<number>;
  /** Triangle list; null = non-indexed (three vertices per triangle). */
  indices: ArrayLike<number> | null;
  vertexCount: number;
}

interface Frames { du: Float64Array; dv: Float64Array; hit: Uint8Array }

function frames(g: TangentGeometry): Frames {
  const n = g.vertexCount;
  const du = new Float64Array(n * 3), dv = new Float64Array(n * 3), hit = new Uint8Array(n);
  const tris = g.indices ? Math.floor(g.indices.length / 3) : Math.floor(n / 3);
  const P = (v: number, k: number) => g.positions[v * g.positionStride + k]!;
  const N = (v: number, k: number) => g.normals[v * g.normalStride + k]!;
  const ids = [0, 0, 0];
  for (let t = 0; t < tris; t++) {
    for (let k = 0; k < 3; k++) ids[k] = g.indices ? g.indices[t * 3 + k]! : t * 3 + k;
    if (ids.some((v) => !(v >= 0 && v < n))) continue;
    const [i0, i1, i2] = ids as [number, number, number];
    const e1 = [P(i1, 0) - P(i0, 0), P(i1, 1) - P(i0, 1), P(i1, 2) - P(i0, 2)];
    const e2 = [P(i2, 0) - P(i0, 0), P(i2, 1) - P(i0, 1), P(i2, 2) - P(i0, 2)];
    const s1 = g.uvs[i1 * 2]! - g.uvs[i0 * 2]!, t1 = g.uvs[i1 * 2 + 1]! - g.uvs[i0 * 2 + 1]!;
    const s2 = g.uvs[i2 * 2]! - g.uvs[i0 * 2]!, t2 = g.uvs[i2 * 2 + 1]! - g.uvs[i0 * 2 + 1]!;
    const det = s1 * t2 - s2 * t1;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-20) continue;
    const r = 1 / det;
    const sdir = [0, 1, 2].map((k) => (t2 * e1[k]! - t1 * e2[k]!) * r);
    const tdir = [0, 1, 2].map((k) => (s1 * e2[k]! - s2 * e1[k]!) * r);
    if (!sdir.every(Number.isFinite) || !tdir.every(Number.isFinite)) continue;
    for (let c = 0; c < 3; c++) {
      const v = ids[c]!, a = ids[(c + 1) % 3]!, b = ids[(c + 2) % 3]!;
      const x = [P(a, 0) - P(v, 0), P(a, 1) - P(v, 1), P(a, 2) - P(v, 2)], y = [P(b, 0) - P(v, 0), P(b, 1) - P(v, 1), P(b, 2) - P(v, 2)];
      const lx = Math.hypot(x[0]!, x[1]!, x[2]!), ly = Math.hypot(y[0]!, y[1]!, y[2]!);
      if (!(lx > 0 && ly > 0)) continue;
      const angle = Math.acos(Math.max(-1, Math.min(1, (x[0]! * y[0]! + x[1]! * y[1]! + x[2]! * y[2]!) / (lx * ly))));
      if (!(angle > 0)) continue;
      const nv = [N(v, 0), N(v, 1), N(v, 2)];
      for (const [dir, acc] of [[sdir, du], [tdir, dv]] as const) {
        const k = dir[0]! * nv[0]! + dir[1]! * nv[1]! + dir[2]! * nv[2]!;
        const p = [dir[0]! - k * nv[0]!, dir[1]! - k * nv[1]!, dir[2]! - k * nv[2]!];
        const len = Math.hypot(p[0]!, p[1]!, p[2]!);
        if (!(len > 0)) continue;
        for (let q = 0; q < 3; q++) acc[v * 3 + q] += (angle * p[q]!) / len;
      }
      hit[v] = 1;
    }
  }
  return { du, dv, hit };
}

const sgn = (x: number): 1 | -1 => (x < 0 ? -1 : 1);
function bitangentSide(f: Frames, g: TangentGeometry, v: number, t: readonly number[]): number {
  const n = [g.normals[v * g.normalStride]!, g.normals[v * g.normalStride + 1]!, g.normals[v * g.normalStride + 2]!];
  const b = [n[1]! * t[2]! - n[2]! * t[1]!, n[2]! * t[0]! - n[0]! * t[2]!, n[0]! * t[1]! - n[1]! * t[0]!];
  return b[0]! * f.dv[v * 3]! + b[1]! * f.dv[v * 3 + 1]! + b[2]! * f.dv[v * 3 + 2]!;
}

/**
 * The asset's handedness convention c in w = c * sign(dot(cross(N, T), dP/dv)), read from its own TANGENT (VEC4) and the UVs in
 * `g` (the UVs the existing tangents were made for). +1 when it cannot be told.
 */
export function handednessConvention(g: TangentGeometry, tangents: ArrayLike<number>): 1 | -1 {
  const f = frames(g);
  let vote = 0;
  for (let v = 0; v < g.vertexCount; v++) {
    if (!f.hit[v]) continue;
    const side = bitangentSide(f, g, v, [tangents[v * 4]!, tangents[v * 4 + 1]!, tangents[v * 4 + 2]!]);
    if (side !== 0 && Number.isFinite(side)) vote += sgn(side) * sgn(tangents[v * 4 + 3]!);
  }
  return vote < 0 ? -1 : 1;
}

/**
 * The TANGENT array (VEC4) for the geometry and UVs in `g`. A vertex that no usable triangle reaches keeps its `fallback` value
 * (the old TANGENT), so nothing is invented for it.
 */
export function deriveTangents(g: TangentGeometry, convention: 1 | -1, fallback: ArrayLike<number>): Float32Array {
  const f = frames(g);
  const out = new Float32Array(g.vertexCount * 4);
  for (let v = 0; v < g.vertexCount; v++) {
    const n = [g.normals[v * g.normalStride]!, g.normals[v * g.normalStride + 1]!, g.normals[v * g.normalStride + 2]!];
    let t = [f.du[v * 3]!, f.du[v * 3 + 1]!, f.du[v * 3 + 2]!];
    const k = t[0]! * n[0]! + t[1]! * n[1]! + t[2]! * n[2]!;
    t = [t[0]! - k * n[0]!, t[1]! - k * n[1]!, t[2]! - k * n[2]!];
    const len = Math.hypot(t[0]!, t[1]!, t[2]!);
    if (!f.hit[v] || !(len > 1e-12) || !Number.isFinite(len)) { for (let q = 0; q < 4; q++) out[v * 4 + q] = fallback[v * 4 + q]!; continue; }
    t = t.map((x) => x / len);
    const side = bitangentSide(f, g, v, t);
    out[v * 4] = t[0]!; out[v * 4 + 1] = t[1]!; out[v * 4 + 2] = t[2]!;
    out[v * 4 + 3] = side === 0 || !Number.isFinite(side) ? sgn(fallback[v * 4 + 3]!) : convention * sgn(side);
  }
  return out;
}

/**
 * True when a UV map keeps every tangent direction and handedness: its linear part is diagonal with positive entries (offsets
 * and positive per-axis scales). dP/du only changes length then, so the existing TANGENT is kept byte for byte.
 */
export function keepsTangents(m: { a: number; b: number; c: number; d: number }): boolean {
  return m.b === 0 && m.c === 0 && m.a > 0 && m.d > 0;
}

/**
 * The TANGENT after a UV edit: the existing values when `keepsTangents(map)`, otherwise derived from the geometry and the
 * edited UVs with the convention read from the existing TANGENT and the UVs before the edit. Null when nothing changes.
 */
export function tangentsAfterUvEdit(map: { a: number; b: number; c: number; d: number }, before: TangentGeometry, editedUvs: ArrayLike<number>, tangents: ArrayLike<number>): Float32Array | null {
  if (keepsTangents(map)) return null;
  const c = handednessConvention(before, tangents);
  const out = deriveTangents({ ...before, uvs: editedUvs }, c, tangents);
  for (let i = 0; i < out.length; i++) if (Math.abs(out[i]! - tangents[i]!) > 1e-7) return out;
  return null;
}