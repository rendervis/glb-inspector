// Surface diagnostics: winding consistency, open / non-manifold edges, UV overlap, texel density and part intersections.
// Everything is bounded by explicit work budgets; work that does not fit is reported as untested, never as a pass. None of
// these is an automatic defect for furniture: open surfaces (a tabletop plane), mirrored or stacked UVs and parts that
// touch or overlap at joints are often intentional, so most results are REVIEW items with evidence and object targets.
// Nothing here repairs anything.
import { readFloatAccessor, readIndexAccessor, type Buffers } from './accessors';
import { imageBytes, sniffImage } from './images';
import { transformPoint, type Mat4 } from './mat4';
import type { SourceModel, SourcePrimitive } from './source';
import { nodeLabel, nodeTarget, primitiveTargets } from './targets';
import type { Finding, Outcome } from './types';

export const SURFACE_CHECKS = ['winding-consistency', 'non-manifold-edges', 'uv-overlap', 'texel-density', 'part-intersection'] as const;
export type SurfaceCheck = (typeof SURFACE_CHECKS)[number];

/** Work budgets. Above them the remaining items are listed as untested. */
export const SURFACE_BUDGET = {
  topologyTriangles: 2_000_000,
  uvGrid: 256,
  uvCellVisits: 40_000_000,
  /** Largest single part (all its primitives together) the intersection test materializes. */
  partTriangles: 60_000,
  /**
   * Aggregate working budget for part intersections, reserved BEFORE any world-space array is allocated. Every node that
   * reuses a mesh is its own part and is counted again. Both limits apply; the scratch candidate lists count against the bytes.
   */
  intersectionTriangles: 750_000,
  intersectionBytes: 64 * 1024 * 1024,
  /** Box-against-box comparisons in the broad phase. */
  broadPhaseTests: 20_000_000,
  triTriTests: 4_000_000,
  candidatePairs: 2_000,
  hitsPerPair: 200,
};

export interface SurfaceDeps {
  isCancelled?: () => boolean;
  onProgress?: (fraction: number) => void;
  /** Called with the byte size of every working array the intersection stage allocates (for tests and diagnostics). */
  onAllocate?: (bytes: number) => void;
  /** Called once with what the intersection stage planned, reserved and left out. */
  onIntersectionPlan?: (plan: IntersectionPlan) => void;
}

interface PrimData { mesh: number; primitive: number; p: SourcePrimitive; positions: Float32Array; tri: Uint32Array; uv0: Float32Array | null; uvByTexCoord: Map<number, Float32Array> }

/** Triangles of a primitive as a flat Uint32Array of vertex indices (TRIANGLES, STRIP and FAN supported). */
function triangleIndices(mode: number, elements: Uint32Array): Uint32Array {
  if (mode === 4) return elements.subarray(0, elements.length - (elements.length % 3));
  const out: number[] = [];
  if (mode === 5) for (let i = 0; i + 2 < elements.length; i++) out.push(...(i % 2 === 0 ? [elements[i]!, elements[i + 1]!] : [elements[i + 1]!, elements[i]!]), elements[i + 2]!);
  else if (mode === 6) for (let i = 1; i + 1 < elements.length; i++) out.push(elements[0]!, elements[i]!, elements[i + 1]!);
  return Uint32Array.from(out);
}

function readPrimitive(model: SourceModel, buffers: Buffers, p: SourcePrimitive): PrimData | string {
  if (p.mode !== 4 && p.mode !== 5 && p.mode !== 6) return 'not a triangle primitive';
  if (p.compression) return `${p.compression} compressed`;
  const pos = p.attributes.POSITION;
  if (pos === undefined) return 'no POSITION';
  const positions = readFloatAccessor(model.json, buffers, pos);
  if (!positions.ok) return positions.reason;
  let elements: Uint32Array;
  if (p.indices !== null) {
    const idx = readIndexAccessor(model.json, buffers, p.indices);
    if (!idx.ok) return idx.reason;
    elements = idx.data;
  } else elements = Uint32Array.from({ length: positions.count }, (_, i) => i);
  for (let i = 0; i < elements.length; i++) if (elements[i]! >= positions.count) return 'an index points past the vertex data';
  const uvByTexCoord = new Map<number, Float32Array>();
  for (const [k, v] of Object.entries(p.attributes)) {
    const m = /^TEXCOORD_(\d+)$/.exec(k);
    if (!m) continue;
    const r = readFloatAccessor(model.json, buffers, v);
    if (r.ok && r.components === 2 && r.count === positions.count) uvByTexCoord.set(Number(m[1]), r.data);
  }
  return { mesh: p.mesh, primitive: p.index, p, positions: positions.data, tri: triangleIndices(p.mode, elements), uv0: uvByTexCoord.get(0) ?? null, uvByTexCoord };
}

// ---- topology: winding and edges ----------------------------------------------------------------------------------------

interface Topology { triangles: number; openEdges: number; nonManifoldEdges: number; windingConflicts: number; sampleTriangles: number[] }

/** Vertices are welded by position first, so UV seams and split normals do not look like open edges. */
export function topologyOf(positions: Float32Array, tri: Uint32Array): Topology {
  const n = positions.length / 3;
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < positions.length; i++) { const v = positions[i]!; if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; } }
  const eps = Math.max(1e-9, (max - min) * 1e-6);
  const weld = new Int32Array(n);
  const ids = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const key = `${Math.round(positions[i * 3]! / eps)},${Math.round(positions[i * 3 + 1]! / eps)},${Math.round(positions[i * 3 + 2]! / eps)}`;
    let id = ids.get(key);
    if (id === undefined) { id = ids.size; ids.set(key, id); }
    weld[i] = id;
  }
  const N = ids.size + 1;
  // per undirected edge: uses, and how many uses run low -> high
  const uses = new Map<number, number>();
  const forward = new Map<number, number>();
  const firstTri = new Map<number, number>();
  let triangles = 0;
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const a = weld[tri[t]!]!, b = weld[tri[t + 1]!]!, c = weld[tri[t + 2]!]!;
    if (a === b || b === c || a === c) continue; // degenerate triangles are reported by another check
    triangles++;
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
      const lo = Math.min(u, v), hi = Math.max(u, v);
      const key = lo * N + hi;
      uses.set(key, (uses.get(key) ?? 0) + 1);
      if (u < v) forward.set(key, (forward.get(key) ?? 0) + 1);
      if (!firstTri.has(key)) firstTri.set(key, t / 3);
    }
  }
  let openEdges = 0, nonManifoldEdges = 0, windingConflicts = 0;
  const sample: number[] = [];
  for (const [key, count] of uses) {
    if (count === 1) openEdges++;
    else if (count > 2) nonManifoldEdges++;
    else {
      const f = forward.get(key) ?? 0;
      if (f !== 1) { windingConflicts++; if (sample.length < 10) sample.push(firstTri.get(key)!); }
    }
  }
  return { triangles, openEdges, nonManifoldEdges, windingConflicts, sampleTriangles: sample };
}

// ---- UV overlap -----------------------------------------------------------------------------------------------------------

interface UvOverlap { coveredCells: number; overlapCells: number; mirroredTriangles: number; outsideUnit: boolean; visits: number }

/** Rasterizes UV triangles at cell centres on a fixed grid; a cell claimed by two different triangles is an overlap. */
export function uvOverlapOf(uv: Float32Array, tri: Uint32Array, grid = SURFACE_BUDGET.uvGrid, visitBudget = Infinity): UvOverlap | null {
  for (let i = 0; i < uv.length; i++) if (!Number.isFinite(uv[i]!) || uv[i]! < -1e-4 || uv[i]! > 1 + 1e-4) return { coveredCells: 0, overlapCells: 0, mirroredTriangles: 0, outsideUnit: true, visits: 0 };
  const owner = new Int32Array(grid * grid).fill(-1);
  let covered = 0, overlap = 0, mirrored = 0, positive = 0, visits = 0;
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const ax = uv[tri[t]! * 2]! * grid, ay = uv[tri[t]! * 2 + 1]! * grid;
    const bx = uv[tri[t + 1]! * 2]! * grid, by = uv[tri[t + 1]! * 2 + 1]! * grid;
    const cx = uv[tri[t + 2]! * 2]! * grid, cy = uv[tri[t + 2]! * 2 + 1]! * grid;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-12) continue;
    if (area > 0) positive++; else mirrored++;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(grid - 1, Math.ceil(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(grid - 1, Math.ceil(Math.max(ay, by, cy)));
    const s = area > 0 ? 1 : -1;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      if (++visits > visitBudget) return null;
      const px = x + 0.5, py = y + 0.5;
      const w0 = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) * s;
      const w1 = ((cx - bx) * (py - by) - (cy - by) * (px - bx)) * s;
      const w2 = ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) * s;
      if (w0 <= 0 || w1 <= 0 || w2 <= 0) continue; // strictly inside: shared edges do not count twice
      const i = y * grid + x;
      const o = owner[i]!;
      if (o === -1) { owner[i] = t; covered++; } else if (o !== t && o !== -2) { owner[i] = -2; overlap++; }
    }
  }
  return { coveredCells: covered, overlapCells: overlap, mirroredTriangles: Math.min(mirrored, positive), outsideUnit: false, visits };
}

// ---- triangle / triangle intersection (Moller 1997), touching and coplanar contact NOT counted -------------------------

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function interval(p: [number, number, number], d: [number, number, number]): [number, number] | null {
  // the vertex alone on its side of the other triangle's plane
  const pos = d.map((x) => x > 0), neg = d.map((x) => x < 0);
  if (!pos.some(Boolean) || !neg.some(Boolean)) return null; // no strict crossing: touching or separate
  let k = 0;
  if (pos.filter(Boolean).length === 1) k = pos.indexOf(true); else k = neg.indexOf(true);
  const i = (k + 1) % 3, j = (k + 2) % 3;
  const tA = d[i] === 0 ? p[i] : p[k] + (p[i] - p[k]) * (d[k] / (d[k] - d[i]));
  const tB = d[j] === 0 ? p[j] : p[k] + (p[j] - p[k]) * (d[k] / (d[k] - d[j]));
  return tA < tB ? [tA, tB] : [tB, tA];
}

export function trianglesIntersect(a0: V3, a1: V3, a2: V3, b0: V3, b1: V3, b2: V3, eps: number): boolean {
  const n2raw = cross(sub(b1, b0), sub(b2, b0));
  const l2 = Math.hypot(...n2raw);
  if (l2 < 1e-20) return false;
  const n2: V3 = [n2raw[0] / l2, n2raw[1] / l2, n2raw[2] / l2];
  const snap = (x: number) => (Math.abs(x) < eps ? 0 : x);
  const da: [number, number, number] = [snap(dot(n2, sub(a0, b0))), snap(dot(n2, sub(a1, b0))), snap(dot(n2, sub(a2, b0)))];
  if ((da[0] > 0 && da[1] > 0 && da[2] > 0) || (da[0] < 0 && da[1] < 0 && da[2] < 0)) return false;
  const n1raw = cross(sub(a1, a0), sub(a2, a0));
  const l1 = Math.hypot(...n1raw);
  if (l1 < 1e-20) return false;
  const n1: V3 = [n1raw[0] / l1, n1raw[1] / l1, n1raw[2] / l1];
  const db: [number, number, number] = [snap(dot(n1, sub(b0, a0))), snap(dot(n1, sub(b1, a0))), snap(dot(n1, sub(b2, a0)))];
  if ((db[0] > 0 && db[1] > 0 && db[2] > 0) || (db[0] < 0 && db[1] < 0 && db[2] < 0)) return false;
  const D = cross(n1, n2);
  const ax = Math.abs(D[0]) > Math.abs(D[1]) ? (Math.abs(D[0]) > Math.abs(D[2]) ? 0 : 2) : Math.abs(D[1]) > Math.abs(D[2]) ? 1 : 2;
  if (Math.hypot(...D) < 1e-12) return false; // parallel / coplanar: contact, not penetration
  const ia = interval([a0[ax], a1[ax], a2[ax]], da), ib = interval([b0[ax], b1[ax], b2[ax]], db);
  if (!ia || !ib) return false;
  return Math.min(ia[1], ib[1]) - Math.max(ia[0], ib[0]) > eps;
}

// ---- the analysis -------------------------------------------------------------------------------------------------------

/** Bytes reserved per world-space triangle in the intersection stage: 9 Float64 coordinates. */
export const BYTES_PER_PART_TRIANGLE = 9 * Float64Array.BYTES_PER_ELEMENT;

interface Unreadable { mesh: number; primitive: number; p: SourcePrimitive; reason: string }
interface Part { node: number; mesh: number; label: string; tris: Float64Array; min: V3; max: V3 }
/** A part before anything is allocated for it: its triangle count and a conservative world box from its local bounds. */
interface PartPlan { node: number; mesh: number; label: string; matrix: Mat4; prims: PrimData[]; triangles: number; min: V3; max: V3 }

/** Collects what a check could not test, with a count that is the number of items (not the number of sentences). */
class Gaps {
  count = 0;
  readonly items: string[] = [];
  add(text: string, n = 1): void { this.count += n; this.items.push(text); }
  text(what: string): string | undefined {
    if (this.count === 0) return undefined;
    return `${this.count.toLocaleString('en-US')} ${what} could not be tested: ${this.items.slice(0, 5).join('; ')}${this.items.length > 5 ? '; ...' : ''}`;
  }
}

const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toLocaleString('en-US', { maximumFractionDigits: 1 })} MiB`;

/** Local bounds of a primitive's vertices (all of them, so the box is conservative). */
function localBounds(positions: Float32Array): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < positions.length; i += 3) for (let a = 0; a < 3; a++) {
    const v = positions[i + a]!;
    if (v < min[a]) min[a] = v;
    if (v > max[a]) max[a] = v;
  }
  return { min, max };
}

/** World box of a local box under a matrix: the box of its eight transformed corners (contains the true world bounds). */
function worldBox(m: Mat4, min: V3, max: V3): { min: V3; max: V3 } {
  const wmin: V3 = [Infinity, Infinity, Infinity], wmax: V3 = [-Infinity, -Infinity, -Infinity];
  const o: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 8; c++) {
    transformPoint(m, c & 1 ? max[0] : min[0], c & 2 ? max[1] : min[1], c & 4 ? max[2] : min[2], o);
    for (let a = 0; a < 3; a++) { if (o[a]! < wmin[a]) wmin[a] = o[a]!; if (o[a]! > wmax[a]) wmax[a] = o[a]!; }
  }
  return { min: wmin, max: wmax };
}

export interface IntersectionPlan {
  /** Parts considered (one per scene node that draws readable triangles, node reuse counted per node). */
  parts: number;
  /** Candidate pairs whose boxes overlap, up to the pair budget. */
  candidatePairs: number;
  /** Parts that appear in a candidate pair. */
  candidateParts: number;
  /** World-space triangles reserved and allocated, and the bytes for them (coordinates plus scratch lists). */
  reservedTriangles: number;
  reservedBytes: number;
  /** Bytes that materializing every part would take (what an unbudgeted implementation would allocate). */
  unbudgetedBytes: number;
  /** Candidate parts left untested because the aggregate budget was used up. */
  deniedParts: number;
}

export function analyzeSurfaces(model: SourceModel, buffers: Buffers, deps: SurfaceDeps = {}): Record<SurfaceCheck, Outcome> {
  const stop = () => deps.isCancelled?.() === true;
  const prims: PrimData[] = [];
  const unreadable: Unreadable[] = [];
  for (const mesh of model.meshes) for (const p of mesh.primitives) {
    if (!(model.nodesByMesh.get(mesh.index)?.length)) continue; // only parts that are actually in a scene
    const r = readPrimitive(model, buffers, p);
    if (typeof r === 'string') { if (r !== 'not a triangle primitive') unreadable.push({ mesh: mesh.index, primitive: p.index, p, reason: r }); }
    else prims.push(r);
  }
  const where = (mesh: number, primitive: number) => `mesh ${mesh} primitive ${primitive}`;
  const materialOf = (p: SourcePrimitive) => (p.material === null ? null : model.materials[p.material] ?? null);

  // ---- winding and edges
  const winding: Finding[] = [], edges: Finding[] = [];
  const topoGaps = new Gaps();
  for (const u of unreadable) topoGaps.add(`${where(u.mesh, u.primitive)} (${u.reason})`);
  let topoTested = 0;
  let budget = SURFACE_BUDGET.topologyTriangles;
  for (const d of prims) {
    if (stop()) break;
    const triCount = d.tri.length / 3;
    if (triCount > budget) { topoGaps.add(`${where(d.mesh, d.primitive)} (over the ${SURFACE_BUDGET.topologyTriangles.toLocaleString('en-US')}-triangle budget)`); continue; }
    budget -= triCount;
    topoTested++;
    const t = topologyOf(d.positions, d.tri);
    const targets = primitiveTargets(model, d.mesh, d.primitive);
    const doubleSided = materialOf(d.p)?.doubleSided === true;
    if (t.windingConflicts > 0) winding.push({
      id: `winding-consistency:mesh=${d.mesh}:prim=${d.primitive}`, checkId: 'winding-consistency', severity: doubleSided ? 'review' : 'warning', source: 'inspector',
      title: 'Neighbouring faces point in opposite directions',
      summary: `${t.windingConflicts} edge${t.windingConflicts === 1 ? ' is' : 's are'} shared by two triangles wound the same way, so one of them faces inward.${doubleSided ? ' The material is double-sided, so this may not be visible.' : ' With a single-sided material those faces can render dark or disappear.'}`,
      evidence: { mesh: d.mesh, primitive: d.primitive, conflictingEdges: t.windingConflicts, triangles: t.triangles, sampleTriangles: t.sampleTriangles, doubleSided },
      targets, action: 'Look at this part in the Normals view; if faces are inverted, recalculate or flip the normals of those faces in the modelling tool and re-export.',
    });
    if (t.openEdges > 0 || t.nonManifoldEdges > 0) edges.push({
      id: `non-manifold-edges:mesh=${d.mesh}:prim=${d.primitive}`, checkId: 'non-manifold-edges', severity: 'review', source: 'inspector',
      title: t.nonManifoldEdges > 0 ? 'Edges shared by more than two faces' : 'Open surface (boundary edges)',
      summary: `${t.openEdges ? `${t.openEdges} boundary edge${t.openEdges === 1 ? '' : 's'}` : ''}${t.openEdges && t.nonManifoldEdges ? ' and ' : ''}${t.nonManifoldEdges ? `${t.nonManifoldEdges} edge${t.nonManifoldEdges === 1 ? '' : 's'} used by more than two faces` : ''}. A thin panel or a cut-out can be intentional; holes in a part that should be solid are not.`,
      evidence: { mesh: d.mesh, primitive: d.primitive, openEdges: t.openEdges, nonManifoldEdges: t.nonManifoldEdges, triangles: t.triangles },
      targets, action: 'Check in the viewer whether the part is meant to be open. If it should be closed, close the holes in the modelling tool.',
    });
  }
  deps.onProgress?.(0.3);

  // ---- UV overlap: only UV sets a material actually samples. Parts whose data could not be read are part of what this
  // check applies to, so they are listed as untested instead of silently dropping out of the result.
  const uvFindings: Finding[] = [];
  const uvGaps = new Gaps();
  const sampledSets = (p: SourcePrimitive) => new Set((materialOf(p)?.textureRefs ?? []).map((r) => r.texCoord));
  let uvApplicable = false;
  for (const u of unreadable) for (const set of sampledSets(u.p)) { uvApplicable = true; uvGaps.add(`${where(u.mesh, u.primitive)} UV set ${set} (${u.reason})`); }
  let uvTested = 0, visits = SURFACE_BUDGET.uvCellVisits;
  for (const d of prims) {
    if (stop()) break;
    for (const set of sampledSets(d.p)) {
      uvApplicable = true;
      const uv = d.uvByTexCoord.get(set);
      if (!uv) { uvGaps.add(`${where(d.mesh, d.primitive)} UV set ${set} (no readable UV data for this set)`); continue; }
      const r = uvOverlapOf(uv, d.tri, SURFACE_BUDGET.uvGrid, visits);
      if (!r) { uvGaps.add(`${where(d.mesh, d.primitive)} UV set ${set} (over the work budget)`); visits = 0; continue; }
      visits -= r.visits;
      if (r.outsideUnit) { uvGaps.add(`${where(d.mesh, d.primitive)} UV set ${set} (UVs repeat outside 0\u20131, so overlap is expected)`); continue; }
      uvTested++;
      // share of the texture area in use that more than one triangle claims
      const fraction = r.coveredCells ? r.overlapCells / r.coveredCells : 0;
      if (r.overlapCells >= 4 && fraction > 0.005) uvFindings.push({
        id: `uv-overlap:mesh=${d.mesh}:prim=${d.primitive}:set=${set}`, checkId: 'uv-overlap', severity: 'review', source: 'inspector',
        title: 'UV islands overlap',
        summary: `${(fraction * 100).toFixed(1)}% of the used texture area of UV set ${set} is covered by more than one triangle${r.mirroredTriangles ? `, and ${r.mirroredTriangles} triangles are mirrored` : ''}. Mirrored or stacked UVs are a common way to reuse texture space; for baked lighting or unique detail they are a defect.`,
        evidence: { mesh: d.mesh, primitive: d.primitive, uvSet: set, overlapFraction: Math.round(fraction * 10000) / 10000, overlapCells: r.overlapCells, coveredCells: r.coveredCells, gridResolution: SURFACE_BUDGET.uvGrid, mirroredTriangles: r.mirroredTriangles },
        targets: primitiveTargets(model, d.mesh, d.primitive), action: 'Inspect the part with the UV checker view. If the overlap is not intended, separate the UV islands in the modelling tool.',
      });
    }
  }
  deps.onProgress?.(0.5);

  // ---- texel density: base-colour texels per metre, per part, from header sizes and world-space areas. The UV area is
  // the area the texture is actually sampled with: KHR_texture_transform `scale` multiplies it by |sx * sy| (rotation and
  // offset do not change area). A scale that cannot be used makes that part untested rather than silently wrong.
  const densities: Array<{ node: number; mesh: number; primitive: number; label: string; density: number; texture: number }> = [];
  const densityGaps = new Gaps();
  const baseColorRef = (p: SourcePrimitive) => materialOf(p)?.textureRefs.find((r) => r.slot.endsWith('baseColorTexture'));
  let densityApplicable = false;
  for (const u of unreadable) if (baseColorRef(u.p)) { densityApplicable = true; densityGaps.add(`${where(u.mesh, u.primitive)} (${u.reason})`); }
  for (const d of prims) {
    const ref = baseColorRef(d.p);
    if (!ref) continue;
    densityApplicable = true;
    if (ref.uvAreaScale === null) { densityGaps.add(`${where(d.mesh, d.primitive)} (${ref.uvTransformIssue ?? 'the texture transform cannot be applied'})`); continue; }
    const uv = d.uvByTexCoord.get(ref.texCoord);
    const imageIndex = model.textures[ref.texture]?.images[0];
    const image = imageIndex === undefined ? undefined : model.images[imageIndex];
    const bytes = image ? imageBytes(model.json, buffers, image) : null;
    const size = bytes ? sniffImage(bytes) : null;
    if (!uv || !size?.width || !size.height) { densityGaps.add(`${where(d.mesh, d.primitive)} (texture size or UVs unknown)`); continue; }
    for (const node of model.nodesByMesh.get(d.mesh) ?? []) {
      const m = model.world.get(node);
      if (!m) continue;
      let world = 0, uvArea = 0;
      const pa: [number, number, number] = [0, 0, 0], pb: [number, number, number] = [0, 0, 0], pc: [number, number, number] = [0, 0, 0];
      for (let t = 0; t + 2 < d.tri.length; t += 3) {
        const [i, j, k] = [d.tri[t]!, d.tri[t + 1]!, d.tri[t + 2]!];
        transformPoint(m, d.positions[i * 3]!, d.positions[i * 3 + 1]!, d.positions[i * 3 + 2]!, pa);
        transformPoint(m, d.positions[j * 3]!, d.positions[j * 3 + 1]!, d.positions[j * 3 + 2]!, pb);
        transformPoint(m, d.positions[k * 3]!, d.positions[k * 3 + 1]!, d.positions[k * 3 + 2]!, pc);
        world += Math.hypot(...cross(sub(pb, pa), sub(pc, pa))) / 2;
        uvArea += Math.abs((uv[j * 2]! - uv[i * 2]!) * (uv[k * 2 + 1]! - uv[i * 2 + 1]!) - (uv[j * 2 + 1]! - uv[i * 2 + 1]!) * (uv[k * 2]! - uv[i * 2]!)) / 2;
      }
      uvArea *= ref.uvAreaScale;
      if (world <= 1e-12 || uvArea <= 1e-12) { densityGaps.add(`${nodeLabel(model, node)} (zero surface or UV area)`); continue; }
      densities.push({ node, mesh: d.mesh, primitive: d.primitive, label: nodeLabel(model, node), density: Math.sqrt((uvArea * size.width * size.height) / world), texture: ref.texture });
    }
  }
  const densityFindings: Finding[] = [];
  if (densities.length > 0) {
    const sorted = [...densities].sort((a, b) => a.density - b.density);
    const lo = sorted[0]!, hi = sorted[sorted.length - 1]!;
    const fmt = (x: number) => `${Math.round(x).toLocaleString('en-US')} px/m`;
    densityFindings.push({
      id: 'texel-density:summary', checkId: 'texel-density', severity: 'info', source: 'inspector', title: 'Texel density of the textured parts',
      summary: `Base-colour texel density ranges from ${fmt(lo.density)} (${lo.label}) to ${fmt(hi.density)} (${hi.label}) across ${densities.length} textured part${densities.length === 1 ? '' : 's'}${densityGaps.count ? ` (${densityGaps.count} more could not be measured)` : ''}.`,
      evidence: { parts: densities.length, unmeasuredParts: densityGaps.count, minPxPerMetre: Math.round(lo.density), maxPxPerMetre: Math.round(hi.density), perPart: sorted.slice(0, 12).map((x) => `${x.label}: ${Math.round(x.density)}`) },
      targets: [nodeTarget(model, lo.node), nodeTarget(model, hi.node)], action: 'No action needed unless parts look noticeably blurrier or sharper than their neighbours.',
    });
    if (densities.length >= 2 && hi.density / lo.density > 4) densityFindings.push({
      id: 'texel-density:inconsistent', checkId: 'texel-density', severity: 'review', source: 'inspector', title: 'Texel density differs strongly between parts',
      summary: `${hi.label} has ${(hi.density / lo.density).toFixed(1)} times the texel density of ${lo.label}. Neighbouring parts with very different density look unevenly sharp.`,
      evidence: { ratio: Math.round((hi.density / lo.density) * 10) / 10, minPxPerMetre: Math.round(lo.density), maxPxPerMetre: Math.round(hi.density) },
      targets: [nodeTarget(model, lo.node), nodeTarget(model, hi.node)], action: 'Check both parts with the UV checker view; scale their UV islands so similar surfaces get similar texture resolution.',
    });
  }
  deps.onProgress?.(0.6);

  // ---- part intersections. Order of work, so that nothing large is allocated before it is paid for:
  //  1. plan every part from counts and transformed LOCAL bounds only (no triangle copies; node reuse = one part per node);
  //  2. broad phase on those boxes (sweep along x), bounded by box-test and pair budgets;
  //  3. reserve world-space triangles for the parts in candidate pairs from ONE aggregate budget (triangles and bytes),
  //     allocating one exactly-sized array per part (no repeated concatenation);
  //  4. narrow phase only on pairs whose parts were both reserved. Everything left out is reported, never passed.
  const partGaps: string[] = [];
  let partsInScene = 0;
  const primsByMesh = new Map<number, PrimData[]>();
  for (const d of prims) primsByMesh.set(d.mesh, [...(primsByMesh.get(d.mesh) ?? []), d]);
  const unreadableByMesh = new Map<number, Unreadable[]>();
  for (const u of unreadable) unreadableByMesh.set(u.mesh, [...(unreadableByMesh.get(u.mesh) ?? []), u]);
  const meshBounds = new Map<number, { min: V3; max: V3 }>();
  const plans: PartPlan[] = [];
  const unreadableParts: string[] = [], instancedParts: string[] = [], oversizedParts: string[] = [];
  const meshIds = [...new Set([...primsByMesh.keys(), ...unreadableByMesh.keys()])].sort((a, b) => a - b);
  for (const mesh of meshIds) for (const node of model.nodesByMesh.get(mesh) ?? []) {
    const ps = primsByMesh.get(mesh) ?? [], us = unreadableByMesh.get(mesh) ?? [];
    partsInScene++;
    const label = nodeLabel(model, node);
    for (const u of us) unreadableParts.push(`${label} primitive ${u.primitive} (${u.reason})`);
    if (ps.length === 0) continue;
    if (model.nodes[node]?.instancing) { instancedParts.push(`${label} (GPU instancing)`); continue; }
    const matrix = model.world.get(node);
    if (!matrix) continue;
    const triangles = ps.reduce((n, d) => n + d.tri.length / 3, 0);
    if (triangles > SURFACE_BUDGET.partTriangles) { oversizedParts.push(`${label} (more than ${SURFACE_BUDGET.partTriangles.toLocaleString('en-US')} triangles)`); continue; }
    let local = meshBounds.get(mesh);
    if (!local) {
      local = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      for (const d of ps) { const b = localBounds(d.positions); for (let a = 0; a < 3; a++) { local.min[a] = Math.min(local.min[a], b.min[a]); local.max[a] = Math.max(local.max[a], b.max[a]); } }
      meshBounds.set(mesh, local);
    }
    if (!local.min.every(Number.isFinite) || !local.max.every(Number.isFinite)) { unreadableParts.push(`${label} (vertex positions are not finite)`); continue; }
    const box = worldBox(matrix, local.min, local.max);
    plans.push({ node, mesh, label, matrix, prims: ps, triangles, ...box });
  }
  const listed = (what: string, items: string[]) => (items.length ? [`${items.length.toLocaleString('en-US')} ${what}: ${items.slice(0, 3).join('; ')}${items.length > 3 ? '; ...' : ''}`] : []);
  partGaps.push(...listed('part(s) with unreadable primitives', unreadableParts), ...listed('instanced part(s)', instancedParts), ...listed('oversized part(s)', oversizedParts));

  let diag = 0;
  for (const p of plans) diag = Math.max(diag, Math.hypot(p.max[0] - p.min[0], p.max[1] - p.min[1], p.max[2] - p.min[2]));
  const eps = Math.max(1e-7, diag * 1e-5);
  const overlap = (A: { min: V3; max: V3 }, B: { min: V3; max: V3 }) => {
    const lo: V3 = [Math.max(A.min[0], B.min[0]) + eps, Math.max(A.min[1], B.min[1]) + eps, Math.max(A.min[2], B.min[2]) + eps];
    const hi: V3 = [Math.min(A.max[0], B.max[0]) - eps, Math.min(A.max[1], B.max[1]) - eps, Math.min(A.max[2], B.max[2]) - eps];
    return lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2] ? { lo, hi } : null; // boxes that only touch do not count
  };

  // 2. broad phase
  const byMinX = plans.map((_, i) => i).sort((a, b) => plans[a]!.min[0] - plans[b]!.min[0] || a - b);
  const pairs: Array<[number, number]> = [];
  let boxTests = SURFACE_BUDGET.broadPhaseTests;
  let pairBudgetHit = false, boxBudgetHit = false;
  sweep: for (let s = 0; s < byMinX.length; s++) {
    if (s % 256 === 0 && stop()) break;
    const A = plans[byMinX[s]!]!;
    for (let t = s + 1; t < byMinX.length; t++) {
      const B = plans[byMinX[t]!]!;
      if (B.min[0] + eps >= A.max[0] - eps) break; // sorted by min x: no later part can overlap A along x
      if (--boxTests < 0) { boxBudgetHit = true; break sweep; }
      if (!overlap(A, B)) continue;
      if (pairs.length >= SURFACE_BUDGET.candidatePairs) { pairBudgetHit = true; break sweep; }
      const i = byMinX[s]!, j = byMinX[t]!;
      pairs.push(i < j ? [i, j] : [j, i]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // 3. aggregate reservation BEFORE allocation, in pair order
  const candidates: number[] = [];
  const seen = new Set<number>();
  for (const [i, j] of pairs) for (const k of [i, j]) if (!seen.has(k)) { seen.add(k); candidates.push(k); }
  const scratchTriangles = candidates.reduce((n, k) => Math.max(n, plans[k]!.triangles), 0);
  const scratchBytes = 2 * scratchTriangles * Uint32Array.BYTES_PER_ELEMENT; // the two per-pair candidate lists, reused
  let trianglesLeft = SURFACE_BUDGET.intersectionTriangles;
  let bytesLeft = SURFACE_BUDGET.intersectionBytes - (candidates.length ? scratchBytes : 0);
  const reserved = new Set<number>();
  let reservedTriangles = 0, reservedBytes = candidates.length && bytesLeft >= 0 ? scratchBytes : 0;
  if (bytesLeft >= 0) for (const k of candidates) {
    const n = plans[k]!.triangles, bytes = n * BYTES_PER_PART_TRIANGLE;
    if (n > trianglesLeft || bytes > bytesLeft) continue; // smaller parts later in the order may still fit
    trianglesLeft -= n; bytesLeft -= bytes;
    reservedTriangles += n; reservedBytes += bytes;
    reserved.add(k);
  }
  const deniedParts = candidates.length - reserved.size;
  const unbudgetedBytes = plans.reduce((n, p) => n + p.triangles * BYTES_PER_PART_TRIANGLE, 0);

  // materialize the reserved parts only: one array per part, filled primitive by primitive
  const parts = new Map<number, Part>();
  const scratchA = reserved.size ? new Uint32Array(scratchTriangles) : new Uint32Array(0);
  const scratchB = reserved.size ? new Uint32Array(scratchTriangles) : new Uint32Array(0);
  if (reserved.size) deps.onAllocate?.(scratchBytes);
  for (const k of candidates) {
    if (!reserved.has(k) || stop()) continue;
    const plan = plans[k]!;
    deps.onAllocate?.(plan.triangles * BYTES_PER_PART_TRIANGLE);
    const tris = new Float64Array(plan.triangles * 9);
    const o: [number, number, number] = [0, 0, 0];
    const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
    let w = 0;
    for (const d of plan.prims) for (let t = 0; t < d.tri.length; t++) {
      const i = d.tri[t]!;
      transformPoint(plan.matrix, d.positions[i * 3]!, d.positions[i * 3 + 1]!, d.positions[i * 3 + 2]!, o);
      for (let a = 0; a < 3; a++) { tris[w++] = o[a]!; if (o[a]! < min[a]) min[a] = o[a]!; if (o[a]! > max[a]) max[a] = o[a]!; }
    }
    parts.set(k, { node: plan.node, mesh: plan.mesh, label: plan.label, tris, min, max });
  }

  // 4. narrow phase
  const intersections: Finding[] = [];
  let tests = SURFACE_BUDGET.triTriTests;
  let testBudgetHit = false, testedPairs = 0, untestedPairs = 0;
  for (const [i, j] of pairs) {
    if (stop()) break;
    const A = parts.get(i), B = parts.get(j);
    if (!A || !B) { untestedPairs++; continue; }
    if (testBudgetHit) { untestedPairs++; continue; }
    testedPairs++;
    const box = overlap(A, B); // exact world bounds now that the triangles exist
    if (!box) continue;
    const { lo, hi } = box;
    // Triangles are gathered with a slightly LARGER box: the faces that cross often lie exactly on the overlap box's sides.
    const glo: V3 = [lo[0] - 2 * eps, lo[1] - 2 * eps, lo[2] - 2 * eps], ghi: V3 = [hi[0] + 2 * eps, hi[1] + 2 * eps, hi[2] + 2 * eps];
    const inBox = (tris: Float64Array, t: number) => {
      for (let a = 0; a < 3; a++) {
        const v0 = tris[t * 9 + a]!, v1 = tris[t * 9 + 3 + a]!, v2 = tris[t * 9 + 6 + a]!;
        if (Math.max(v0, v1, v2) < glo[a]! || Math.min(v0, v1, v2) > ghi[a]!) return false;
      }
      return true;
    };
    let na = 0, nb = 0;
    for (let t = 0; t < A.tris.length / 9; t++) if (inBox(A.tris, t)) scratchA[na++] = t;
    for (let t = 0; t < B.tris.length / 9; t++) if (inBox(B.tris, t)) scratchB[nb++] = t;
    let hits = 0;
    const get = (tris: Float64Array, t: number, v: number): V3 => [tris[t * 9 + v * 3]!, tris[t * 9 + v * 3 + 1]!, tris[t * 9 + v * 3 + 2]!];
    outer: for (let x = 0; x < na; x++) for (let y = 0; y < nb; y++) {
      const ta = scratchA[x]!, tb = scratchB[y]!;
      if (--tests < 0) { testBudgetHit = true; break outer; }
      if (trianglesIntersect(get(A.tris, ta, 0), get(A.tris, ta, 1), get(A.tris, ta, 2), get(B.tris, tb, 0), get(B.tris, tb, 1), get(B.tris, tb, 2), eps)) {
        if (++hits >= SURFACE_BUDGET.hitsPerPair) break outer;
      }
    }
    if (hits > 0) intersections.push({
      id: `part-intersection:node=${A.node}:node=${B.node}`, checkId: 'part-intersection', severity: 'review', source: 'inspector',
      title: 'Parts pass through each other',
      summary: `${A.label} and ${B.label} intersect (${hits}${hits >= SURFACE_BUDGET.hitsPerPair ? '+' : ''} crossing triangle pair${hits === 1 ? '' : 's'}; parts that only touch are not counted). Overlap at a joint or a cushion pressed into a frame is often intentional; a leg poking through a surface is not.`,
      evidence: { nodeA: A.node, nodeB: B.node, crossingTrianglePairs: hits, capped: hits >= SURFACE_BUDGET.hitsPerPair, overlapBox: [lo, hi].map((v) => v.map((x) => Math.round(x * 1000) / 1000)) as unknown as number[] },
      targets: [nodeTarget(model, A.node), nodeTarget(model, B.node)], action: 'Locate both parts and check the joint in the viewer. If one visibly passes through the other, move or trim it in the modelling tool.',
    });
  }
  if (boxBudgetHit) partGaps.push(`the ${SURFACE_BUDGET.broadPhaseTests.toLocaleString('en-US')}-test budget for comparing part boxes was used up, so further overlapping pairs were not looked for`);
  if (pairBudgetHit) partGaps.push(`more than ${SURFACE_BUDGET.candidatePairs.toLocaleString('en-US')} overlapping part pairs; pairs beyond that were not tested`);
  if (deniedParts > 0) partGaps.push(`${deniedParts.toLocaleString('en-US')} of ${candidates.length.toLocaleString('en-US')} overlapping parts were not tested because the working budget for world-space triangles (${mib(SURFACE_BUDGET.intersectionBytes)}, ${SURFACE_BUDGET.intersectionTriangles.toLocaleString('en-US')} triangles) was used up; materializing every part would take ${unbudgetedBytes.toLocaleString('en-US')} bytes`);
  if (testBudgetHit) partGaps.push(`the ${SURFACE_BUDGET.triTriTests.toLocaleString('en-US')}-test budget for triangle pairs was used up`);
  if (untestedPairs > 0) partGaps.push(`${untestedPairs.toLocaleString('en-US')} overlapping part pair(s) were not tested`);
  deps.onProgress?.(1);

  deps.onIntersectionPlan?.({ parts: plans.length, candidatePairs: pairs.length, candidateParts: candidates.length, reservedTriangles, reservedBytes, unbudgetedBytes, deniedParts });

  const cancelled = stop();
  const result = (findings: Finding[], gaps: string | undefined, tested: boolean, applicable: boolean, notApplicable: string): Outcome => {
    if (cancelled) return { ran: false, reason: 'The analysis was cancelled before this check finished.' };
    if (!applicable) return { ran: false, reason: notApplicable, notApplicable: true };
    if (!tested) return { ran: false, reason: gaps ?? 'Nothing this check applies to could be tested.' };
    return { ran: true, findings, ...(gaps ? { untested: gaps } : {}) };
  };
  const anyTriangles = prims.length + unreadable.length > 0;
  const noTriangles = 'There are no triangle primitives in a scene to check.';
  const partText = partGaps.length ? `Part intersections were not tested for all parts: ${partGaps.join('; ')}.` : undefined;
  // Something was tested when at least two parts could be compared and either no box overlapped or a pair was tested.
  const partsTested = plans.length >= 2 && (pairs.length === 0 ? !boxBudgetHit : testedPairs > 0);
  return {
    'winding-consistency': result(winding, topoGaps.text('primitives'), topoTested > 0, anyTriangles, noTriangles),
    'non-manifold-edges': result(edges, topoGaps.text('primitives'), topoTested > 0, anyTriangles, noTriangles),
    'uv-overlap': result(uvFindings, uvGaps.text('UV sets'), uvTested > 0, uvApplicable, 'No part samples a texture through a UV set, so there is no texture mapping to check.'),
    'texel-density': result(densityFindings, densityGaps.text('parts'), densities.length > 0, densityApplicable, 'No part has a base-colour texture, so texel density does not apply.'),
    'part-intersection': result(intersections, partText, partsTested, partsInScene >= 2, 'The model has fewer than two parts, so there is nothing to intersect.'),
  };
}