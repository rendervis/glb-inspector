// Tolerant comparison of one primitive of the ORIGINAL with the same primitive of a DECOMPRESSED compressed copy.
// Pure, worker-safe. Everything is compared in WORLD space, so the node transforms that Meshopt's quantize() adds (and the
// vertex re-ordering and merging that both codecs do) are absorbed without special cases.
//
// What must hold:
//   - same primitive mode, same attribute keys, same triangle count (compression never removes triangles);
//   - two-way shape deviation of the world-space surfaces <= toleranceM (position quantization step x 2);
//   - every referenced copy vertex has an original vertex within toleranceM whose UV, normal, tangent and colour agree within
//     their quantization step. Vertices are matched by position, never by index, and among the original vertices within
//     the tolerance the one that agrees best is used (a seam has several original vertices at one position).
//
// Tolerances (each is twice the quantization step, the same margin the position tolerance has):
//   - UV: 2 x uvRange x 2^-bits, uvRange = max(1, largest axis range of the original UVs), bits 12 by default.
//   - Normal and tangent direction (world space): angle <= 4 x 2^-bits radians, bits 10 by default (0.22 degrees). Octahedral
//     (Draco) 10-bit normals are off by at most about 0.0022 rad and snorm (Meshopt) 10-bit normals by about 0.0017 rad.
//   - Colour: 2 x 2^-bits per channel, bits 8 by default.
import { readFloatAccessor, readIndexAccessor } from '../analysis/accessors';
import type { Mat4 } from '../analysis/mat4';
import { shapeDeviation } from './shapeDeviation';
import type { GlbSide } from './semantics';
import { deriveTangents, handednessConvention, keepsTangents } from './transform/tangentFrame';
import { applyMatrixToArray, type UvMatrix } from './uvEdit';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

export interface AttributeBits { normal: number; texCoord: number; color: number }
export const DEFAULT_ATTRIBUTE_BITS: AttributeBits = { normal: 10, texCoord: 12, color: 8 };

export interface CompressedSide { side: GlbSide; prim: Json; world: Mat4 }
export interface CompressedStats {
  triangles: number;
  /** Largest of the two-way shape deviation and the matched vertex distance. */
  shapeM: number;
  toleranceM: number;
  uv: number; uvTolerance: number;
  normalDeg: number; normalToleranceDeg: number;
  color: number; colorTolerance: number;
}
export type CompressedOutcome =
  | { kind: 'ok'; stats: CompressedStats }
  | { kind: 'changed'; message: string }
  | { kind: 'unreadable'; message: string };

const SUPPORTED = /^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+|COLOR_\d+)$/;
const RAD_TO_DEG = 180 / Math.PI;

function worldPoints(data: Float32Array, components: number, count: number, m: Mat4): Float64Array {
  const out = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = data[i * components]!, y = data[i * components + 1]!, z = data[i * components + 2]!;
    out[i * 3] = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
    out[i * 3 + 1] = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
    out[i * 3 + 2] = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
  }
  return out;
}
/** Row-major 3x3 applied to the first three components, then normalized (zero vectors stay zero). */
function worldDirections(data: Float32Array, components: number, count: number, a: number[]): Float64Array {
  const out = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = data[i * components]!, y = data[i * components + 1]!, z = data[i * components + 2]!;
    const vx = a[0]! * x + a[1]! * y + a[2]! * z, vy = a[3]! * x + a[4]! * y + a[5]! * z, vz = a[6]! * x + a[7]! * y + a[8]! * z;
    const len = Math.hypot(vx, vy, vz);
    if (len > 0) { out[i * 3] = vx / len; out[i * 3 + 1] = vy / len; out[i * 3 + 2] = vz / len; }
  }
  return out;
}
/** Row-major upper-left 3x3 of a column-major matrix, and its inverse transpose (the cofactor matrix over the determinant). */
function linear(m: Mat4): { a: number[]; normal: number[] | null } {
  const a = [m[0]!, m[4]!, m[8]!, m[1]!, m[5]!, m[9]!, m[2]!, m[6]!, m[10]!];
  const [a00, a01, a02, a10, a11, a12, a20, a21, a22] = a as [number, number, number, number, number, number, number, number, number];
  const c00 = a11 * a22 - a12 * a21, c01 = -(a10 * a22 - a12 * a20), c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21), c11 = a00 * a22 - a02 * a20, c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11, c21 = -(a00 * a12 - a02 * a10), c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30) return { a, normal: null };
  return { a, normal: [c00, c01, c02, c10, c11, c12, c20, c21, c22].map((v) => v / det) };
}

interface Read { data: Float32Array; components: number; count: number }
function read(side: GlbSide, accessor: unknown): Read | string {
  const i = index(accessor);
  if (i === null) return 'a vertex attribute has no accessor';
  const r = readFloatAccessor(side.json, side.buffers, i);
  return r.ok ? { data: r.data, components: r.components, count: r.count } : `accessor ${i}: ${r.reason}`;
}
function readIndices(side: GlbSide, prim: Json, vertexCount: number): Uint32Array | string {
  let out: Uint32Array;
  const ai = index(prim.indices);
  if (ai === null) { out = new Uint32Array(vertexCount); for (let i = 0; i < vertexCount; i++) out[i] = i; }
  else {
    const r = readIndexAccessor(side.json, side.buffers, ai);
    if (!r.ok) return `indices accessor ${ai}: ${r.reason}`;
    out = r.data;
  }
  if (out.length % 3 !== 0) return 'the index count is not a multiple of 3';
  for (let i = 0; i < out.length; i++) if (out[i]! >= vertexCount) return 'an index points past the last vertex';
  return out;
}
function referenced(indices: Uint32Array, count: number): Uint32Array {
  const seen = new Uint8Array(count);
  for (let i = 0; i < indices.length; i++) seen[indices[i]!] = 1;
  const out: number[] = [];
  for (let i = 0; i < count; i++) if (seen[i]) out.push(i);
  return Uint32Array.from(out);
}

interface Spec { kind: 'uv' | 'normal' | 'tangent' | 'color'; o: Read | Float64Array; c: Read | Float64Array; tolerance: number; oHand: number; cHand: number; mayFlip?: boolean }

/** Attribute steps of a copy that must carry the original values unchanged (simplification without compression): about 2e-6. */
export const EXACT_ATTRIBUTE_BITS: AttributeBits = { normal: 20, texCoord: 20, color: 20 };

/**
 * `simplified`: the copy may have FEWER triangles (task 15.3) and `toleranceM` is the shape-change limit. Kept vertices are not
 * moved by simplification, so each copy vertex must have an original vertex within `vertexToleranceM` (the quantization step
 * when the copy is also compressed, otherwise a few micrometres of rounding) with matching attributes.
 */
export function compareCompressedPrimitive(o: CompressedSide, c: CompressedSide, toleranceM: number, bits: AttributeBits = DEFAULT_ATTRIBUTE_BITS, simplified?: { vertexToleranceM?: number; normalsMayFlip?: boolean }, uvMaps: ReadonlyArray<{ uvSet: number; matrix: UvMatrix }> = [], tangentMap?: { matrix: UvMatrix; uvSet: number }): CompressedOutcome {
  const unreadable = (message: string): CompressedOutcome => ({ kind: 'unreadable', message });
  const mode = (p: Json) => (typeof p.mode === 'number' ? p.mode : 4);
  if (mode(o.prim) !== mode(c.prim)) return { kind: 'changed', message: `the primitive mode changed from ${mode(o.prim)} to ${mode(c.prim)}` };
  if (mode(o.prim) !== 4) return unreadable(`primitive mode ${mode(o.prim)} is not compared`);
  if (!(toleranceM > 0) || !Number.isFinite(toleranceM)) return unreadable('there is no usable position tolerance');
  const oa = isRecord(o.prim.attributes) ? o.prim.attributes : {}, ca = isRecord(c.prim.attributes) ? c.prim.attributes : {};
  const keys = Object.keys(oa).sort(), ckeys = Object.keys(ca).sort();
  if (keys.join(',') !== ckeys.join(',')) return { kind: 'changed', message: `the vertex attributes changed from ${keys.join(',')} to ${ckeys.join(',')}` };
  const other = keys.find((k) => !SUPPORTED.test(k));
  if (other) return unreadable(`vertex attribute ${other} is not compared`);
  if (index(oa.POSITION) === null) return unreadable('the primitive has no POSITION');
  if ((Array.isArray(o.prim.targets) && o.prim.targets.length > 0) || (Array.isArray(c.prim.targets) && c.prim.targets.length > 0)) return unreadable('morph targets are not compared');

  const po = read(o.side, oa.POSITION), pc = read(c.side, ca.POSITION);
  if (typeof po === 'string') return unreadable(`original ${po}`);
  if (typeof pc === 'string') return unreadable(`copy ${pc}`);
  if (po.components < 3 || pc.components < 3) return unreadable('POSITION has fewer than 3 components');
  const io = readIndices(o.side, o.prim, po.count), ic = readIndices(c.side, c.prim, pc.count);
  if (typeof io === 'string') return unreadable(`original ${io}`);
  if (typeof ic === 'string') return unreadable(`copy ${ic}`);
  if (simplified ? ic.length > io.length : io.length !== ic.length) return { kind: 'changed', message: `the triangle count changed from ${io.length / 3} to ${ic.length / 3}` };

  const wo = worldPoints(po.data, po.components, po.count, o.world), wc = worldPoints(pc.data, pc.components, pc.count, c.world);
  if (!wo.every(Number.isFinite) || !wc.every(Number.isFinite)) return unreadable('a position is not a finite number');
  const dev = shapeDeviation({ positions: Float32Array.from(wo), indices: io }, { positions: Float32Array.from(wc), indices: ic });
  const lo = linear(o.world), lc = linear(c.world);

  // attributes to compare per matched vertex
  const specs: Spec[] = [];
  // A listed tangent rewrite (the map turns tangent directions): the copy's TANGENT is checked against the frame derived from the
  // copy's own positions, normals, triangles and (separately verified) UVs, with the original's handedness convention.
  const deriveCopyTangent = !!tangentMap && !keepsTangents(tangentMap.matrix) && keys.includes('TANGENT');
  for (const k of keys) {
    if (k === 'POSITION') continue;
    if (k === 'TANGENT' && deriveCopyTangent) continue;
    const roRead = read(o.side, oa[k]);
    const rc = read(c.side, ca[k]);
    if (typeof roRead === 'string') return unreadable(`original ${k}: ${roRead}`);
    let ro: Read = roRead;
    if (typeof rc === 'string') return unreadable(`copy ${k}: ${rc}`);
    if (ro.count !== po.count || rc.count !== pc.count) return unreadable(`${k} does not have one value per vertex`);
    if (ro.components !== rc.components) return { kind: 'changed', message: `${k} changed from ${ro.components} to ${rc.components} components` };
    if (k === 'NORMAL' || k === 'TANGENT') {
      if (ro.components < 3) return unreadable(`${k} has fewer than 3 components`);
      const matO = k === 'NORMAL' ? lo.normal : lo.a, matC = k === 'NORMAL' ? lc.normal : lc.a;
      if (!matO || !matC) return unreadable('a node matrix cannot be inverted, so normals cannot be compared');
      specs.push({ ...(k === 'NORMAL' && simplified?.normalsMayFlip ? { mayFlip: true } : {}), kind: k === 'NORMAL' ? 'normal' : 'tangent', o: { data: Float32Array.from(worldDirections(ro.data, ro.components, ro.count, matO)), components: 3, count: ro.count }, c: { data: Float32Array.from(worldDirections(rc.data, rc.components, rc.count, matC)), components: 3, count: rc.count }, tolerance: 4 * 2 ** -bits.normal, oHand: k === 'TANGENT' && ro.components === 4 ? 1 : 0, cHand: 0 });
      if (k === 'TANGENT' && ro.components === 4) {
        // handedness: compared as a one-component colour-like value, exact up to the sign
        specs.push({ kind: 'tangent', o: { data: Float32Array.from({ length: ro.count }, (_, i) => ro.data[i * 4 + 3]!), components: 1, count: ro.count }, c: { data: Float32Array.from({ length: rc.count }, (_, i) => rc.data[i * 4 + 3]!), components: 1, count: rc.count }, tolerance: 0.5, oHand: 2, cHand: 0 });
      }
    } else if (k.startsWith('TEXCOORD_')) {
      // A listed UV edit: the original UVs are compared after the listed map (the copy holds the edited, then quantized, values).
      const map = uvMaps.find((m) => `TEXCOORD_${m.uvSet}` === k);
      if (map) {
        const moved = ro.components === 2 ? applyMatrixToArray(map.matrix, ro.data) : null;
        if (!moved) return unreadable(`the listed UV change cannot be applied to original ${k}`);
        ro = { data: moved, components: 2, count: ro.count };
      }
      let range = 1;
      for (let comp = 0; comp < ro.components; comp++) {
        let mn = Infinity, mx = -Infinity;
        for (let i = 0; i < ro.count; i++) { const v = ro.data[i * ro.components + comp]!; if (v < mn) mn = v; if (v > mx) mx = v; }
        if (mx - mn > range) range = mx - mn;
      }
      specs.push({ kind: 'uv', o: ro, c: rc, tolerance: 2 * range * 2 ** -bits.texCoord, oHand: 0, cHand: 0 });
    } else specs.push({ kind: 'color', o: ro, c: rc, tolerance: 2 * 2 ** -bits.color, oHand: 0, cHand: 0 });
  }

  // grid over the referenced original vertices
  const ov = referenced(io, po.count), cv = referenced(ic, pc.count);
  const lows = [Infinity, Infinity, Infinity], highs = [-Infinity, -Infinity, -Infinity];
  for (const v of ov) for (let k = 0; k < 3; k++) { const x = wo[v * 3 + k]!; if (x < lows[k]!) lows[k] = x; if (x > highs[k]!) highs[k] = x; }
  const extent = Math.max(highs[0]! - lows[0]!, highs[1]! - lows[1]!, highs[2]! - lows[2]!, 0);
  // Distance within which a copy vertex must have an original vertex.
  // Without compression a kept vertex is bit-identical up to float rounding of the node matrices: 5 micrometres, or 1e-6 of the largest coordinate.
  const maxAbs = ov.reduce((m, v) => Math.max(m, Math.abs(wo[v * 3]!), Math.abs(wo[v * 3 + 1]!), Math.abs(wo[v * 3 + 2]!)), 0);
  const vertexTol = simplified ? (simplified.vertexToleranceM ?? Math.max(5e-6, 1e-6 * maxAbs)) : toleranceM;
  const cell = Math.max(vertexTol, extent / 65536, 1e-12);
  const dim = [0, 1, 2].map((k) => Math.floor((highs[k]! - lows[k]!) / cell) + 1);
  const head = new Map<number, number>();
  const next = new Int32Array(po.count).fill(-1);
  const keyOf = (cx: number, cy: number, cz: number) => cx + dim[0]! * (cy + dim[1]! * cz);
  for (const v of ov) {
    const key = keyOf(Math.floor((wo[v * 3]! - lows[0]!) / cell), Math.floor((wo[v * 3 + 1]! - lows[1]!) / cell), Math.floor((wo[v * 3 + 2]! - lows[2]!) / cell));
    next[v] = head.get(key) ?? -1;
    head.set(key, v);
  }

  const tol = vertexTol * (1 + 1e-9) + 1e-12;
  const worst = { uv: 0, normal: 0, color: 0, pos: 0 };
  let unmatched = 0, unmatchedWorst = 0, badAttribute: string | null = null;
  const matchOf = new Int32Array(pc.count).fill(-1); // copy vertex -> the original vertex it was matched to
  const sample = (r: Read | Float64Array, i: number, comp: number): number => (r instanceof Float64Array ? r[i * 3 + comp]! : r.data[i * r.components + comp]!);
  for (const v of cv) {
    const x = wc[v * 3]!, y = wc[v * 3 + 1]!, z = wc[v * 3 + 2]!;
    const cx = Math.floor((x - lows[0]!) / cell), cy = Math.floor((y - lows[1]!) / cell), cz = Math.floor((z - lows[2]!) / cell);
    let best = -1, bestScore = Infinity, bestDist = 0;
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const ax = cx + dx, ay = cy + dy, az = cz + dz;
      if (ax < 0 || ay < 0 || az < 0 || ax >= dim[0]! || ay >= dim[1]! || az >= dim[2]!) continue;
      for (let u = head.get(keyOf(ax, ay, az)) ?? -1; u >= 0; u = next[u]!) {
        const d = Math.hypot(wo[u * 3]! - x, wo[u * 3 + 1]! - y, wo[u * 3 + 2]! - z);
        if (d > tol) continue;
        let score = d / vertexTol;
        for (const s of specs) score = Math.max(score, attributeError(s, u, v, sample) / s.tolerance);
        if (score < bestScore) { bestScore = score; best = u; bestDist = d; }
      }
    }
    if (best < 0) {
      unmatched++;
      if (unmatched <= 50) { // measure how far the nearest original vertex is (brute force, bounded)
        let nearest = Infinity;
        for (const u of ov) nearest = Math.min(nearest, Math.hypot(wo[u * 3]! - x, wo[u * 3 + 1]! - y, wo[u * 3 + 2]! - z));
        unmatchedWorst = Math.max(unmatchedWorst, nearest);
      }
      continue;
    }
    worst.pos = Math.max(worst.pos, bestDist);
    matchOf[v] = best;
    for (const s of specs) {
      const e = attributeError(s, best, v, sample);
      if (s.kind === 'uv') worst.uv = Math.max(worst.uv, e);
      else if (s.kind === 'color') worst.color = Math.max(worst.color, e);
      else worst.normal = Math.max(worst.normal, s.oHand === 2 ? 0 : e);
      if (e > s.tolerance) badAttribute = s.kind;
    }
  }
  const stats: CompressedStats = {
    triangles: io.length / 3,
    shapeM: Math.max(dev.maxM, worst.pos, unmatchedWorst),
    toleranceM,
    uv: worst.uv, uvTolerance: Math.max(0, ...specs.filter((s) => s.kind === 'uv').map((s) => s.tolerance)),
    normalDeg: worst.normal * RAD_TO_DEG, normalToleranceDeg: 4 * 2 ** -bits.normal * RAD_TO_DEG,
    color: worst.color, colorTolerance: 2 * 2 ** -bits.color,
  };
  const mm = (m: number) => `${(m * 1000).toFixed(3)} mm`;
  if (dev.maxM > toleranceM || unmatched > 0) {
    const what = unmatched > 0 ? `${unmatched} vertices have no original vertex within the tolerance (nearest ${mm(unmatchedWorst)})` : `the shape deviates by ${mm(dev.maxM)}`;
    return { kind: 'changed', message: `${what}; allowed ${mm(unmatched > 0 ? vertexTol : toleranceM)}` };
  }
  if (deriveCopyTangent) {
    // The tangents follow the UVs, so the listed tangent change must name the same map as the listed UV change of that set.
    const uvMap = uvMaps.find((m) => m.uvSet === tangentMap!.uvSet)?.matrix;
    const same = !!uvMap && (['a', 'b', 'c', 'd', 'tx', 'ty'] as const).every((k) => Math.abs(uvMap[k] - tangentMap!.matrix[k]) <= 1e-9);
    if (!same) return { kind: 'changed', message: `the listed TANGENT change does not match the listed change of TEXCOORD_${tangentMap!.uvSet}` };
    const problem = copyTangentProblem(o, c, oa, ca, io, ic, tangentMap!.uvSet, 4 * 2 ** -bits.normal);
    if (problem) return problem.startsWith('unreadable:') ? unreadable(problem.slice(11)) : { kind: 'changed', message: problem };
  }
  if (simplified) {
    // Simplification only removes triangles inside a part; it must never remove a whole disconnected part. A small part can lie
    // within the shape limit of other geometry (or receive no sample), so the loss is checked by connectivity, not by distance.
    const lost = lostComponents(wo, io, wc, ic, matchOf, vertexTol);
    if (lost.count > 0) return { kind: 'changed', message: `${lost.count} disconnected part${lost.count === 1 ? '' : 's'} of the original ${lost.count === 1 ? 'is' : 'are'} missing in the copy (largest ${lost.largest} triangle${lost.largest === 1 ? '' : 's'})` };
  }
  if (badAttribute) {
    const t = badAttribute === 'uv' ? `UV differs by ${stats.uv.toFixed(5)} (allowed ${stats.uvTolerance.toFixed(5)})`
      : badAttribute === 'color' ? `colour differs by ${stats.color.toFixed(5)} (allowed ${stats.colorTolerance.toFixed(5)})`
        : `normals or tangents differ by ${stats.normalDeg.toFixed(3)} degrees (allowed ${stats.normalToleranceDeg.toFixed(3)})`;
    return { kind: 'changed', message: t };
  }
  return { kind: 'ok', stats };
}

/**
 * The copy's TANGENT against deriveTangents on the copy's own geometry and UVs (its UVs are checked against the listed map by
 * the UV comparison), with the handedness convention read from the original TANGENT and UVs. Null when it matches.
 */
function copyTangentProblem(o: CompressedSide, c: CompressedSide, oa: Json, ca: Json, io: Uint32Array, ic: Uint32Array, uvSet: number, toleranceRad: number): string | null {
  const uvKey = `TEXCOORD_${uvSet}`;
  const get = (side: GlbSide, attrs: Json, k: string) => read(side, attrs[k]);
  const op = get(o.side, oa, 'POSITION'), on = get(o.side, oa, 'NORMAL'), ou = get(o.side, oa, uvKey), ot = get(o.side, oa, 'TANGENT');
  const cp = get(c.side, ca, 'POSITION'), cn = get(c.side, ca, 'NORMAL'), cu = get(c.side, ca, uvKey), ct = get(c.side, ca, 'TANGENT');
  for (const r of [op, on, ou, ot, cp, cn, cu, ct]) if (typeof r === 'string') return `unreadable:${r} (needed for the listed TANGENT change)`;
  const [OP, ON, OU, OT, CP, CN, CU, CT] = [op, on, ou, ot, cp, cn, cu, ct] as Read[];
  if (OT!.components !== 4 || CT!.components !== 4 || OU!.components !== 2 || CU!.components !== 2) return 'unreadable:TANGENT is not VEC4 or the UVs are not VEC2';
  const conv = handednessConvention({ positions: OP!.data, positionStride: OP!.components, normals: ON!.data, normalStride: ON!.components, uvs: OU!.data, indices: io, vertexCount: OP!.count }, OT!.data);
  const want = deriveTangents({ positions: CP!.data, positionStride: CP!.components, normals: CN!.data, normalStride: CN!.components, uvs: CU!.data, indices: ic, vertexCount: CP!.count }, conv, CT!.data);
  let worst = 0, flipped = 0;
  for (const v of referenced(ic, CP!.count)) {
    const ax = want[v * 4]!, ay = want[v * 4 + 1]!, az = want[v * 4 + 2]!, bx = CT!.data[v * 4]!, by = CT!.data[v * 4 + 1]!, bz = CT!.data[v * 4 + 2]!;
    const cross = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx), dot = ax * bx + ay * by + az * bz;
    worst = Math.max(worst, Math.atan2(cross, dot));
    if (Math.sign(want[v * 4 + 3]!) !== Math.sign(CT!.data[v * 4 + 3]!)) flipped++;
  }
  if (flipped > 0) return `${flipped} tangents have the wrong handedness for the listed UV change`;
  if (!(worst <= toleranceRad)) return `tangents differ from the frame of the edited UVs by ${(worst * RAD_TO_DEG).toFixed(3)} degrees (allowed ${(toleranceRad * RAD_TO_DEG).toFixed(3)})`;
  return null;
}

/**
 * Connected components of the original (triangles sharing a vertex position, so UV seams and hard edges do not split a part), each
 * with positive area; a component is kept when at least one copy triangle with positive area has a vertex matched to it.
 */
function lostComponents(wo: Float64Array, io: Uint32Array, wc: Float64Array, ic: Uint32Array, matchOf: Int32Array, weldM: number): { count: number; largest: number } {
  const vc = Math.floor(wo.length / 3);
  const parent = new Int32Array(vc);
  for (let i = 0; i < vc; i++) parent[i] = i;
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; } return x; };
  const unite = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
  // weld vertices at the same position (within the vertex tolerance)
  const cell = Math.max(weldM, 1e-12);
  const byKey = new Map<string, number>();
  for (let v = 0; v < vc; v++) {
    const k = `${Math.round(wo[v * 3]! / cell)},${Math.round(wo[v * 3 + 1]! / cell)},${Math.round(wo[v * 3 + 2]! / cell)}`;
    const first = byKey.get(k);
    if (first === undefined) byKey.set(k, v); else unite(v, first);
  }
  const area = (p: Float64Array, a: number, b: number, c: number) => {
    const ux = p[b * 3]! - p[a * 3]!, uy = p[b * 3 + 1]! - p[a * 3 + 1]!, uz = p[b * 3 + 2]! - p[a * 3 + 2]!;
    const vx = p[c * 3]! - p[a * 3]!, vy = p[c * 3 + 1]! - p[a * 3 + 1]!, vz = p[c * 3 + 2]! - p[a * 3 + 2]!;
    return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  };
  for (let t = 0; t < io.length; t += 3) if (area(wo, io[t]!, io[t + 1]!, io[t + 2]!) > 0) { unite(io[t]!, io[t + 1]!); unite(io[t]!, io[t + 2]!); }
  const triangles = new Map<number, number>();
  for (let t = 0; t < io.length; t += 3) if (area(wo, io[t]!, io[t + 1]!, io[t + 2]!) > 0) { const r = find(io[t]!); triangles.set(r, (triangles.get(r) ?? 0) + 1); }
  const kept = new Set<number>();
  for (let t = 0; t < ic.length; t += 3) {
    const a = matchOf[ic[t]!]!, b = matchOf[ic[t + 1]!]!, c = matchOf[ic[t + 2]!]!;
    if (a < 0 || b < 0 || c < 0 || !(area(wc, ic[t]!, ic[t + 1]!, ic[t + 2]!) > 0)) continue;
    kept.add(find(a)); kept.add(find(b)); kept.add(find(c));
  }
  let count = 0, largest = 0;
  for (const [root, n] of triangles) if (!kept.has(root)) { count++; largest = Math.max(largest, n); }
  return { count, largest };
}

/** Difference of one attribute between original vertex u and copy vertex v: radians for directions, absolute otherwise. */
function attributeError(s: Spec, u: number, v: number, sample: (r: Read | Float64Array, i: number, comp: number) => number): number {
  const comps = s.o instanceof Float64Array ? 3 : s.o.components;
  if (s.kind === 'normal' || s.kind === 'tangent') {
    if (s.oHand === 2) return Math.sign(sample(s.o, u, 0)) === Math.sign(sample(s.c, v, 0)) ? 0 : 1;
    // atan2(|cross|, dot) instead of acos(dot): acos amplifies the rounding of two identical float32 unit vectors to about 3.5e-4 rad.
    const ax = sample(s.o, u, 0), ay = sample(s.o, u, 1), az = sample(s.o, u, 2);
    let bx = sample(s.c, v, 0), by = sample(s.c, v, 1), bz = sample(s.c, v, 2);
    if (s.mayFlip && ax * bx + ay * by + az * bz < 0) { bx = -bx; by = -by; bz = -bz; } // exactly the turned normal: compared as the original
    const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz);
    if (la < 0.5 || lb < 0.5) return la < 0.5 && lb < 0.5 ? 0 : Math.PI; // a zero direction (degenerate) only matches another zero direction
    const cross = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    return Math.atan2(cross, ax * bx + ay * by + az * bz);
  }
  let m = 0;
  for (let k = 0; k < comps; k++) m = Math.max(m, Math.abs(sample(s.o, u, k) - sample(s.c, v, k)));
  return m;
}
