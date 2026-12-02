/**
 * Two-way shape deviation between two triangle surfaces. Pure, no DOM, worker-safe.
 * Both surfaces must be in the same space (the caller applies the world scale).
 */

export interface DeviationSurface {
  positions: Float32Array;
  indices: Uint32Array | Uint16Array | null;
}

export interface ShapeDeviation {
  maxM: number;
  p99M: number;
  meanM: number;
  samplesA: number;
  samplesB: number;
}

export interface ShapeDeviationOptions {
  /** Samples per surface. Default min(20000, 4 × triangles). */
  samples?: number;
  /** Also measure every vertex of both surfaces (default true). The live preview turns it off: it is the costly part, and the
   *  simplifier already keeps every small part (keepWholeParts), which is what the vertex pass exists to catch. Runs and
   *  verification keep it on. */
  vertices?: boolean;
  seed?: number;
}

const DEFAULT_MAX_SAMPLES = 20000;
const TRIANGLES_PER_CELL = 3;
const MAX_CELLS = 4_000_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function triangleCount(s: DeviationSurface): number {
  return s.indices ? Math.floor(s.indices.length / 3) : Math.floor(s.positions.length / 9);
}

/** Vertex indices (a,b,c) of triangle t, or -1 when out of range. */
function triVerts(s: DeviationSurface, t: number, out: Int32Array): boolean {
  const vc = Math.floor(s.positions.length / 3);
  let a: number, b: number, c: number;
  if (s.indices) {
    a = s.indices[t * 3]!;
    b = s.indices[t * 3 + 1]!;
    c = s.indices[t * 3 + 2]!;
  } else {
    a = t * 3;
    b = a + 1;
    c = a + 2;
  }
  if (a >= vc || b >= vc || c >= vc) return false;
  out[0] = a;
  out[1] = b;
  out[2] = c;
  return true;
}

function triArea(p: Float32Array, a: number, b: number, c: number): number {
  const ax = p[a * 3]!, ay = p[a * 3 + 1]!, az = p[a * 3 + 2]!;
  const ux = p[b * 3]! - ax, uy = p[b * 3 + 1]! - ay, uz = p[b * 3 + 2]! - az;
  const vx = p[c * 3]! - ax, vy = p[c * 3 + 1]! - ay, vz = p[c * 3 + 2]! - az;
  const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
  const area = 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz);
  return Number.isFinite(area) ? area : 0;
}

/** Indices of triangles that are in range and have a positive, finite area. */
function validTriangles(s: DeviationSurface): Uint32Array {
  const n = triangleCount(s);
  const tmp = new Int32Array(3);
  const keep = new Uint32Array(n);
  let k = 0;
  for (let t = 0; t < n; t++) {
    if (!triVerts(s, t, tmp)) continue;
    if (triArea(s.positions, tmp[0]!, tmp[1]!, tmp[2]!) > 0) keep[k++] = t;
  }
  return keep.subarray(0, k);
}

/** n points (xyz) distributed uniformly by area. Deterministic for a seed. */
export function sampleSurface(surface: DeviationSurface, n: number, seed: number): Float32Array {
  const tris = validTriangles(surface);
  const count = Math.max(0, Math.floor(n));
  if (tris.length === 0 || count === 0) return new Float32Array(0);
  const p = surface.positions;
  const tmp = new Int32Array(3);
  const cum = new Float64Array(tris.length);
  let total = 0;
  for (let i = 0; i < tris.length; i++) {
    triVerts(surface, tris[i]!, tmp);
    total += triArea(p, tmp[0]!, tmp[1]!, tmp[2]!);
    cum[i] = total;
  }
  const rnd = mulberry32(seed);
  const out = new Float32Array(count * 3);
  for (let s = 0; s < count; s++) {
    const target = rnd() * total;
    let lo = 0, hi = tris.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cum[mid]! > target) hi = mid;
      else lo = mid + 1;
    }
    triVerts(surface, tris[lo]!, tmp);
    const r1 = Math.sqrt(rnd());
    const r2 = rnd();
    const wa = 1 - r1, wb = r1 * (1 - r2), wc = r1 * r2;
    const a = tmp[0]! * 3, b = tmp[1]! * 3, c = tmp[2]! * 3;
    out[s * 3] = wa * p[a]! + wb * p[b]! + wc * p[c]!;
    out[s * 3 + 1] = wa * p[a + 1]! + wb * p[b + 1]! + wc * p[c + 1]!;
    out[s * 3 + 2] = wa * p[a + 2]! + wb * p[b + 2]! + wc * p[c + 2]!;
  }
  return out;
}

/** Squared distance from point to triangle (Ericson, Real-Time Collision Detection). */
function sqDistPointTriangle(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) {
    qx = ax; qy = ay; qz = az;
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) {
      qx = bx; qy = by; qz = bz;
    } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const v = d1 / (d1 - d3);
      qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz;
    } else if (d6 >= 0 && d5 <= d6) {
      qx = cx; qy = cy; qz = cz;
    } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const w = d2 / (d2 - d6);
      qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz;
    } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz);
    } else {
      const denom = 1 / (va + vb + vc);
      const v = vb * denom, w = vc * denom;
      qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
    }
  }
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

interface Grid {
  tris: Uint32Array; // valid triangle ids (surface triangle index)
  min: [number, number, number];
  cell: number;
  dim: [number, number, number];
  cellStart: Uint32Array;
  cellTris: Uint32Array; // positions in `tris`
}

function buildGrid(surface: DeviationSurface): Grid | null {
  const tris = validTriangles(surface);
  if (tris.length === 0) return null;
  const p = surface.positions;
  const tmp = new Int32Array(3);
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const bb = new Float32Array(tris.length * 6);
  for (let i = 0; i < tris.length; i++) {
    triVerts(surface, tris[i]!, tmp);
    for (let k = 0; k < 3; k++) {
      let mn = Infinity, mx = -Infinity;
      for (let v = 0; v < 3; v++) {
        const x = p[tmp[v]! * 3 + k]!;
        if (x < mn) mn = x;
        if (x > mx) mx = x;
      }
      bb[i * 6 + k] = mn;
      bb[i * 6 + 3 + k] = mx;
      if (mn < lo[k]!) lo[k] = mn;
      if (mx > hi[k]!) hi[k] = mx;
    }
  }
  const ext = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const maxExt = Math.max(ext[0]!, ext[1]!, ext[2]!, 1e-12);
  const targetCells = Math.max(1, Math.min(MAX_CELLS, Math.ceil(tris.length / TRIANGLES_PER_CELL)));
  const floored = ext.map((e) => Math.max(e, maxExt * 1e-3));
  let cell = Math.cbrt((floored[0]! * floored[1]! * floored[2]!) / targetCells);
  if (!(cell > 0)) cell = maxExt;
  const dimsFor = (s: number): [number, number, number] => [
    Math.max(1, Math.ceil(ext[0]! / s)),
    Math.max(1, Math.ceil(ext[1]! / s)),
    Math.max(1, Math.ceil(ext[2]! / s)),
  ];
  let dim = dimsFor(cell);
  while (dim[0] * dim[1] * dim[2] > targetCells * 2) {
    cell *= 1.26;
    dim = dimsFor(cell);
  }
  const cellCount = dim[0] * dim[1] * dim[2];
  const cellStart = new Uint32Array(cellCount + 1);
  const range = (i: number, k: number): [number, number] => {
    const a = Math.min(dim[k]! - 1, Math.max(0, Math.floor((bb[i * 6 + k]! - lo[k]!) / cell)));
    const b = Math.min(dim[k]! - 1, Math.max(0, Math.floor((bb[i * 6 + 3 + k]! - lo[k]!) / cell)));
    return [a, b];
  };
  for (let pass = 0; pass < 2; pass++) {
    const fill = pass === 1 ? cellStart.slice(0, cellCount) : null;
    let cellTris: Uint32Array | null = null;
    if (pass === 1) {
      // prefix sums were computed after pass 0
      cellTris = new Uint32Array(cellStart[cellCount]!);
    }
    for (let i = 0; i < tris.length; i++) {
      const [x0, x1] = range(i, 0), [y0, y1] = range(i, 1), [z0, z1] = range(i, 2);
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const c = x + dim[0] * (y + dim[1] * z);
            if (pass === 0) cellStart[c + 1]!++;
            else cellTris![fill![c]!++] = i;
          }
        }
      }
    }
    if (pass === 0) {
      for (let c = 0; c < cellCount; c++) cellStart[c + 1] = cellStart[c + 1]! + cellStart[c]!;
    } else {
      return { tris, min: lo, cell, dim, cellStart, cellTris: cellTris! };
    }
  }
  return null;
}

/** Distance from each point (xyz) to the nearest triangle of the surface. Empty surface gives Infinity. */
export function nearestDistances(points: Float32Array, surface: DeviationSurface, prebuilt?: Grid | null): Float64Array {
  const n = Math.floor(points.length / 3);
  const out = new Float64Array(n);
  const grid = prebuilt !== undefined ? prebuilt : buildGrid(surface);
  if (!grid) {
    out.fill(Infinity);
    return out;
  }
  const { tris, min, cell, dim, cellStart, cellTris } = grid;
  const pos = surface.positions;
  const tmp = new Int32Array(3);
  const stamp = new Uint32Array(tris.length);
  const maxRing = Math.max(dim[0], dim[1], dim[2]);
  for (let q = 0; q < n; q++) {
    const px = points[q * 3]!, py = points[q * 3 + 1]!, pz = points[q * 3 + 2]!;
    const pc = [px, py, pz];
    const cc = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      cc[k] = Math.min(dim[k]! - 1, Math.max(0, Math.floor((pc[k]! - min[k]!) / cell)));
    }
    const mark = q + 1;
    let best = Infinity;
    for (let r = 0; r <= maxRing; r++) {
      const x0 = cc[0]! - r, x1 = cc[0]! + r;
      const y0 = cc[1]! - r, y1 = cc[1]! + r;
      const z0 = cc[2]! - r, z1 = cc[2]! + r;
      for (let z = Math.max(0, z0); z <= Math.min(dim[2] - 1, z1); z++) {
        const zEdge = z === z0 || z === z1;
        for (let y = Math.max(0, y0); y <= Math.min(dim[1] - 1, y1); y++) {
          const yEdge = zEdge || y === y0 || y === y1;
          for (let x = Math.max(0, x0); x <= Math.min(dim[0] - 1, x1); x++) {
            if (!yEdge && x !== x0 && x !== x1) {
              x = x1 - 1; // skip interior of the ring
              continue;
            }
            const c = x + dim[0] * (y + dim[1] * z);
            for (let e = cellStart[c]!; e < cellStart[c + 1]!; e++) {
              const ti = cellTris[e]!;
              if (stamp[ti] === mark) continue;
              stamp[ti] = mark;
              triVerts(surface, tris[ti]!, tmp);
              const a = tmp[0]! * 3, b = tmp[1]! * 3, cI = tmp[2]! * 3;
              const d = sqDistPointTriangle(
                px, py, pz,
                pos[a]!, pos[a + 1]!, pos[a + 2]!,
                pos[b]!, pos[b + 1]!, pos[b + 2]!,
                pos[cI]!, pos[cI + 1]!, pos[cI + 2]!,
              );
              if (d < best) best = d;
            }
          }
        }
      }
      // Lower bound on the distance to any unvisited triangle: nearest block face with cells beyond it.
      let lb = Infinity;
      for (let k = 0; k < 3; k++) {
        const lo = cc[k]! - r, hi = cc[k]! + r;
        if (lo > 0) lb = Math.min(lb, pc[k]! - (min[k]! + lo * cell));
        if (hi < dim[k]! - 1) lb = Math.min(lb, min[k]! + (hi + 1) * cell - pc[k]!);
      }
      if (lb === Infinity) break; // whole grid visited
      if (best <= lb * lb && lb > 0) break;
    }
    out[q] = Math.sqrt(best);
  }
  return out;
}

const defaultSamples = (s: DeviationSurface) => Math.min(DEFAULT_MAX_SAMPLES, 4 * triangleCount(s));

/**
 * The vertices of the valid triangles of a surface, once each. Area sampling can place no sample at all on a small part, so a
 * removed small disconnected component would read as 0 mm; every vertex is measured as well, so its loss shows as a real distance.
 */
export function surfaceVertices(surface: DeviationSurface): Float32Array {
  const tris = validTriangles(surface);
  const vc = Math.floor(surface.positions.length / 3);
  const seen = new Uint8Array(vc);
  const tmp = new Int32Array(3);
  let n = 0;
  for (let i = 0; i < tris.length; i++) {
    triVerts(surface, tris[i]!, tmp);
    for (let k = 0; k < 3; k++) if (!seen[tmp[k]!]) { seen[tmp[k]!] = 1; n++; }
  }
  const out = new Float32Array(n * 3);
  let j = 0;
  for (let v = 0; v < vc; v++) if (seen[v]) { out[j++] = surface.positions[v * 3]!; out[j++] = surface.positions[v * 3 + 1]!; out[j++] = surface.positions[v * 3 + 2]!; }
  return out;
}

/** The work on surface A that does not depend on B (its samples and its search grid), to reuse against many B surfaces. */
export interface PreparedSurface {
  surface: DeviationSurface;
  samples: Float32Array;
  grid: Grid | null;
  seed: number;
  sampleCount: number;
  /** surfaceVertices(surface); absent on objects built before it existed (then computed on use). */
  vertices?: Float32Array;
}

export function prepareDeviationSurface(a: DeviationSurface, options: ShapeDeviationOptions = {}): PreparedSurface {
  const seed = options.seed ?? 1;
  const sampleCount = options.samples ?? defaultSamples(a);
  return { surface: a, samples: sampleSurface(a, sampleCount, seed), grid: buildGrid(a), seed, sampleCount, vertices: surfaceVertices(a) };
}

/**
 * `prepared` (from prepareDeviationSurface(a) with the same options) skips sampling A and building A's grid; the result is
 * the same as without it.
 */
export function shapeDeviation(
  a: DeviationSurface,
  b: DeviationSurface,
  options: ShapeDeviationOptions = {},
  prepared?: PreparedSurface,
): ShapeDeviation {
  const seed = options.seed ?? 1;
  const nA = options.samples ?? defaultSamples(a);
  const nB = options.samples ?? defaultSamples(b);
  const reuse = !!prepared && prepared.surface === a && prepared.seed === seed && prepared.sampleCount === nA;
  const ptsA = reuse ? prepared!.samples : sampleSurface(a, nA, seed);
  const ptsB = sampleSurface(b, nB, seed + 0x9e3779b9);
  const samplesA = ptsA.length / 3;
  const samplesB = ptsB.length / 3;
  if (samplesA === 0 && samplesB === 0) return { maxM: 0, p99M: 0, meanM: 0, samplesA, samplesB };
  const dAB = samplesA ? nearestDistances(ptsA, b) : new Float64Array(0);
  const dBA = samplesB ? nearestDistances(ptsB, a, reuse ? prepared!.grid : undefined) : new Float64Array(0);
  const all = new Float64Array(dAB.length + dBA.length);
  all.set(dAB, 0);
  all.set(dBA, dAB.length);
  let max = 0, sum = 0;
  for (let i = 0; i < all.length; i++) {
    const d = all[i]!;
    if (d > max) max = d;
    sum += d;
  }
  all.sort();
  const idx = Math.min(all.length - 1, Math.max(0, Math.ceil(0.99 * all.length) - 1));
  // Every vertex of each surface against the other surface: the maximum then covers parts too small to receive an area sample.
  if (options.vertices === false) return { maxM: max, p99M: all[idx]!, meanM: sum / all.length, samplesA, samplesB };
  const vA = reuse && prepared!.vertices ? prepared!.vertices : surfaceVertices(a);
  const vB = surfaceVertices(b);
  const dVA = vA.length ? nearestDistances(vA, b) : new Float64Array(0);
  const dVB = vB.length ? nearestDistances(vB, a, reuse ? prepared!.grid : undefined) : new Float64Array(0);
  for (let i = 0; i < dVA.length; i++) if (dVA[i]! > max) max = dVA[i]!;
  for (let i = 0; i < dVB.length; i++) if (dVB[i]! > max) max = dVB[i]!;
  return { maxM: max, p99M: Math.min(all[idx]!, max), meanM: sum / all.length, samplesA, samplesB };
}
