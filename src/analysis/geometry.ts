// Geometry and UV analysis from the glTF source data (not from Three.js objects), so it can run in a worker and
// every finding carries glTF indices. Handles primitive modes and EXT_mesh_gpu_instancing explicitly.
import { accessorBounds, accessorCount, readFloatAccessor, readIndexAccessor, type Buffers } from './accessors';
import { multiply, transformPoint, composeTRS, type Mat4 } from './mat4';
import type { SourceModel, SourcePrimitive } from './source';
import { materialTarget, primitiveTargets, textureTarget } from './targets';
import { CancelledError, type Bounds, type Finding, type Outcome, type TriangleMetrics } from './types';

const MODE_NAMES: Record<number, string> = { 0: 'POINTS', 1: 'LINES', 2: 'LINE_LOOP', 3: 'LINE_STRIP', 4: 'TRIANGLES', 5: 'TRIANGLE_STRIP', 6: 'TRIANGLE_FAN' };
const SAMPLE_LIMIT = 5;
const UV_AREA_EPSILON = 1e-12;
const REL_EPSILON = 1e-12;

export interface GeometryDeps {
  onProgress?: (fraction: number) => void;
  isCancelled?: () => boolean;
}

export interface UvSetReport {
  set: number;
  nonFinite: number;
  degenerate: number;
  degenerateSamples: number[];
  outsideUnitVertices: number;
  vertices: number;
}

export interface PrimitiveReport {
  mesh: number;
  primitive: number;
  readable: boolean;
  unreadableReason: string | null;
  triangles: number;
  vertices: number | null;
  nonFinite: Record<string, number>;
  invalidIndices: number;
  degenerate: number;
  degenerateSamples: number[];
  uv: UvSetReport[];
}

export interface GeometryAnalysis {
  primitives: PrimitiveReport[];
  triangles: TriangleMetrics;
  vertices: number | null;
  bounds: Bounds | null;
  materialTriangles: Map<number, number>;
  unreadable: Array<{ mesh: number; primitive: number; reason: string }>;
  limitations: string[];
  outcomes: Record<'geometry-validity' | 'geometry-degenerate' | 'uv-coverage' | 'uv-values' | 'uv-degenerate' | 'primitive-modes', Outcome>;
}

export function trianglesForMode(mode: number, elements: number): number {
  if (mode === 4) return Math.floor(elements / 3);
  if (mode === 5 || mode === 6) return Math.max(0, elements - 2);
  return 0;
}

/** Visit each triangle of a TRIANGLES / TRIANGLE_STRIP / TRIANGLE_FAN primitive by element position. */
function forEachTriangle(mode: number, elements: number, visit: (t: number, a: number, b: number, c: number) => void): void {
  if (mode === 4) {
    for (let i = 0, t = 0; i + 2 < elements; i += 3, t++) visit(t, i, i + 1, i + 2);
  } else if (mode === 5) {
    for (let i = 0; i + 2 < elements; i++) visit(i, i % 2 === 0 ? i : i + 1, i % 2 === 0 ? i + 1 : i, i + 2);
  } else if (mode === 6) {
    for (let i = 1; i + 1 < elements; i++) visit(i - 1, 0, i, i + 1);
  }
}

/** The UV sets a primitive's material samples, with the material slots and textures that need them. */
function requiredUvSets(model: SourceModel, material: number | null): Map<number, { slots: string[]; textures: number[] }> {
  const sets = new Map<number, { slots: string[]; textures: number[] }>();
  if (material === null) return sets;
  for (const ref of model.materials[material]?.textureRefs ?? []) {
    const entry = sets.get(ref.texCoord) ?? { slots: [], textures: [] };
    entry.slots.push(ref.slot);
    if (!entry.textures.includes(ref.texture)) entry.textures.push(ref.texture);
    sets.set(ref.texCoord, entry);
  }
  return sets;
}

class BoundsAccumulator {
  min: [number, number, number] = [Infinity, Infinity, Infinity];
  max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  approximate = false;
  add(x: number, y: number, z: number): void {
    if (x < this.min[0]) this.min[0] = x; if (x > this.max[0]) this.max[0] = x;
    if (y < this.min[1]) this.min[1] = y; if (y > this.max[1]) this.max[1] = y;
    if (z < this.min[2]) this.min[2] = z; if (z > this.max[2]) this.max[2] = z;
  }
  addBox(world: Mat4, min: number[], max: number[]): void {
    const p: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < 8; i++) {
      transformPoint(world, i & 1 ? max[0]! : min[0]!, i & 2 ? max[1]! : min[1]!, i & 4 ? max[2]! : min[2]!, p);
      this.add(p[0], p[1], p[2]);
    }
  }
  get empty(): boolean { return this.min[0] === Infinity; }
}

interface Instance { matrix: Mat4 }

function instanceMatrices(model: SourceModel, buffers: Buffers, node: number): Instance[] | null {
  const n = model.nodes[node]!;
  if (!n.instancing) return [];
  const read = (accessor: number | undefined, components: number) => {
    if (accessor === undefined) return null;
    const r = readFloatAccessor(model.json, buffers, accessor);
    return r.ok && r.components === components ? r.data : null;
  };
  const t = read(n.instancing.TRANSLATION, 3);
  const r = read(n.instancing.ROTATION, 4);
  const s = read(n.instancing.SCALE, 3);
  if ((n.instancing.TRANSLATION !== undefined && !t) || (n.instancing.ROTATION !== undefined && !r) || (n.instancing.SCALE !== undefined && !s)) return null;
  const world = model.world.get(node)!;
  const out: Instance[] = [];
  for (let i = 0; i < n.instancing.count; i++) {
    const local = composeTRS(t ? [t[i * 3]!, t[i * 3 + 1]!, t[i * 3 + 2]!] : [0, 0, 0], r ? [r[i * 4]!, r[i * 4 + 1]!, r[i * 4 + 2]!, r[i * 4 + 3]!] : [0, 0, 0, 1], s ? [s[i * 3]!, s[i * 3 + 1]!, s[i * 3 + 2]!] : [1, 1, 1]);
    out.push({ matrix: multiply(world, local) });
  }
  return out;
}

function elementCount(model: SourceModel, p: SourcePrimitive): number | null {
  return p.indices !== null ? accessorCount(model.json, p.indices) : accessorCount(model.json, p.attributes.POSITION);
}

export function analyzeGeometry(model: SourceModel, buffers: Buffers, deps: GeometryDeps = {}): GeometryAnalysis {
  const reports: PrimitiveReport[] = [];
  const unreadable: GeometryAnalysis['unreadable'] = [];
  const limitations: string[] = [];
  const bounds = new BoundsAccumulator();
  let boundsComplete = true;
  const byMode: Record<string, number> = {};
  const materialTriangles = new Map<number, number>();
  let authored = 0;
  let rendered = 0;
  let trianglesComplete = true;
  let nonTrianglePrimitives = 0;
  let vertexTotal: number | null = 0;

  const findings = {
    validity: [] as Finding[], degenerate: [] as Finding[], uvMissing: [] as Finding[], uvValues: [] as Finding[],
    uvDegenerate: [] as Finding[], modes: [] as Finding[],
  };
  let analysedPrimitives = 0;
  let uvPrimitivesTested = 0;
  let uvPrimitivesNeeding = 0;
  let skippedMeshes = 0;

  const used = model.meshes.filter((m) => (model.nodesByMesh.get(m.index) ?? []).length > 0);
  skippedMeshes = model.meshes.length - used.length;
  const totalWork = Math.max(1, used.reduce((sum, m) => sum + m.primitives.reduce((s, p) => s + (accessorCount(model.json, p.attributes.POSITION) ?? 0), 0), 0));
  let doneWork = 0;
  const p3: [number, number, number] = [0, 0, 0];

  for (const mesh of used) {
    const users = model.nodesByMesh.get(mesh.index)!;
    const multiplicity = users.reduce((sum, n) => sum + (model.nodes[n]!.instancing ? model.nodes[n]!.instancing!.count : 1), 0);
    for (const prim of mesh.primitives) {
      if (deps.isCancelled?.()) throw new CancelledError();
      const elements = elementCount(model, prim);
      const modeName = MODE_NAMES[prim.mode] ?? `MODE_${prim.mode}`;
      let triangles = 0;
      if (elements === null) trianglesComplete = false;
      else triangles = trianglesForMode(prim.mode, elements);
      if (prim.mode < 4 || prim.mode > 6) nonTrianglePrimitives++;
      authored += triangles;
      rendered += triangles * multiplicity;
      byMode[modeName] = (byMode[modeName] ?? 0) + triangles;
      if (prim.material !== null) materialTriangles.set(prim.material, (materialTriangles.get(prim.material) ?? 0) + triangles * multiplicity);

      if (prim.mode < 4 || prim.mode > 6) {
        findings.modes.push({
          id: `primitive-modes:mesh=${mesh.index}:prim=${prim.index}`, checkId: 'primitive-modes', severity: 'review', source: 'inspector',
          title: `Primitive drawn as ${modeName.toLowerCase().replace('_', ' ')}`,
          summary: `Primitive ${prim.index} of mesh ${mesh.index} uses mode ${modeName} (${prim.mode}), so it has no triangle surface and is not counted in the triangle totals.`,
          evidence: { mode: modeName, modeValue: prim.mode, elements },
          targets: primitiveTargets(model, mesh.index, prim.index),
          action: 'Confirm the points or lines are intentional. Catalog viewers normally expect triangle surfaces.',
        });
      }

      // ---- required UV sets (JSON only, so it works even for compressed data) ----
      const required = requiredUvSets(model, prim.material);
      for (const [set, need] of required) {
        // A missing set is reported as its own error below; only primitives that HAVE the set count as needing a UV data test.
        if (prim.attributes[`TEXCOORD_${set}`] !== undefined) uvPrimitivesNeeding++;
        if (prim.attributes[`TEXCOORD_${set}`] === undefined) {
          findings.uvMissing.push({
            id: `uv-missing:mesh=${mesh.index}:prim=${prim.index}:set=${set}`, checkId: 'uv-coverage', severity: 'error', source: 'inspector',
            title: 'Missing UV set required by the material',
            summary: `${materialTarget(model, prim.material!).label} samples ${need.slots.join(', ')} with UV set ${set} (TEXCOORD_${set}), but primitive ${prim.index} of mesh ${mesh.index} has no TEXCOORD_${set}. The texture cannot be mapped.`,
            evidence: { missingAttribute: `TEXCOORD_${set}`, uvSet: set, slots: need.slots, textures: need.textures },
            targets: [...primitiveTargets(model, mesh.index, prim.index), materialTarget(model, prim.material!), ...need.textures.map((t) => textureTarget(model, t))],
            action: 'Re-export the part with UV coordinates (unwrap it in the modelling tool), or remove the texture from this material.',
          });
        }
      }

      const report: PrimitiveReport = { mesh: mesh.index, primitive: prim.index, readable: false, unreadableReason: null, triangles, vertices: null, nonFinite: {}, invalidIndices: 0, degenerate: 0, degenerateSamples: [], uv: [] };
      reports.push(report);

      const fail = (reason: string) => {
        report.unreadableReason = reason;
        unreadable.push({ mesh: mesh.index, primitive: prim.index, reason });
        trianglesComplete = trianglesComplete && elements !== null;
        const box = accessorBounds(model.json, prim.attributes.POSITION);
        if (!box) boundsComplete = false;
        else {
          bounds.approximate = true;
          for (const node of users) {
            const inst = model.nodes[node]!.instancing ? instanceMatrices(model, buffers, node) : [];
            for (const m of inst === null || inst.length === 0 ? [{ matrix: model.world.get(node)! }] : inst) bounds.addBox(m.matrix, box.min, box.max);
          }
        }
        doneWork += accessorCount(model.json, prim.attributes.POSITION) ?? 0;
        deps.onProgress?.(Math.min(1, doneWork / totalWork));
      };

      if (prim.compression) { fail(`${prim.compression}-compressed geometry is not analysed`); continue; }
      const posAccessor = prim.attributes.POSITION;
      if (posAccessor === undefined) { fail('the primitive has no POSITION attribute'); continue; }
      const pos = readFloatAccessor(model.json, buffers, posAccessor);
      if (!pos.ok) { fail(pos.reason); continue; }
      if (pos.components !== 3) { fail('POSITION is not a VEC3 accessor'); continue; }
      let indexData: Uint32Array | null = null;
      if (prim.indices !== null) {
        const idx = readIndexAccessor(model.json, buffers, prim.indices);
        if (!idx.ok) { fail(idx.reason); continue; }
        indexData = idx.data;
      }

      report.readable = true;
      analysedPrimitives++;
      const vertexCount = pos.count;
      report.vertices = vertexCount;
      if (vertexTotal !== null) vertexTotal += vertexCount;
      const P = pos.data;

      // non-finite scan + local bounds
      let nonFinitePos = 0;
      const lmin = [Infinity, Infinity, Infinity];
      const lmax = [-Infinity, -Infinity, -Infinity];
      const finiteVertex = new Uint8Array(vertexCount);
      for (let v = 0; v < vertexCount; v++) {
        const x = P[v * 3]!, y = P[v * 3 + 1]!, z = P[v * 3 + 2]!;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { nonFinitePos++; continue; }
        finiteVertex[v] = 1;
        if (x < lmin[0]!) lmin[0] = x; if (x > lmax[0]!) lmax[0] = x;
        if (y < lmin[1]!) lmin[1] = y; if (y > lmax[1]!) lmax[1] = y;
        if (z < lmin[2]!) lmin[2] = z; if (z > lmax[2]!) lmax[2] = z;
      }
      if (nonFinitePos > 0) report.nonFinite.POSITION = nonFinitePos;

      const uvData = new Map<number, Float32Array>();
      for (const [name, accessor] of Object.entries(prim.attributes)) {
        if (name === 'POSITION' || name.startsWith('JOINTS') || name.startsWith('WEIGHTS')) continue;
        const data = readFloatAccessor(model.json, buffers, accessor);
        if (!data.ok) continue; // the validator also covers attribute accessors
        let bad = 0;
        for (let i = 0; i < data.data.length; i++) if (!Number.isFinite(data.data[i])) bad++;
        const uvMatch = /^TEXCOORD_(\d+)$/.exec(name);
        if (uvMatch) {
          const set = Number(uvMatch[1]);
          const requiredHere = required.has(set);
          const uvReport: UvSetReport = { set, nonFinite: bad, degenerate: 0, degenerateSamples: [], outsideUnitVertices: 0, vertices: data.count };
          if (requiredHere) {
            for (let v = 0; v < data.count; v++) {
              const u = data.data[v * 2]!, w = data.data[v * 2 + 1]!;
              if (Number.isFinite(u) && Number.isFinite(w) && (u < 0 || u > 1 || w < 0 || w > 1)) uvReport.outsideUnitVertices++;
            }
          }
          report.uv.push(uvReport);
          uvData.set(set, data.data);
        } else if (bad > 0) report.nonFinite[name] = bad;
      }

      // triangle pass: invalid indices, 3D degeneracy, UV degeneracy
      const element = (e: number): number => (indexData ? indexData[e]! : e);
      forEachTriangle(prim.mode, elements ?? 0, (t, ea, eb, ec) => {
        const a = element(ea), b = element(eb), c = element(ec);
        if (a >= vertexCount || b >= vertexCount || c >= vertexCount) { report.invalidIndices++; return; }
        if (!finiteVertex[a] || !finiteVertex[b] || !finiteVertex[c]) return;
        const e1x = P[b * 3]! - P[a * 3]!, e1y = P[b * 3 + 1]! - P[a * 3 + 1]!, e1z = P[b * 3 + 2]! - P[a * 3 + 2]!;
        const e2x = P[c * 3]! - P[a * 3]!, e2y = P[c * 3 + 1]! - P[a * 3 + 1]!, e2z = P[c * 3 + 2]! - P[a * 3 + 2]!;
        const cx = e1y * e2z - e1z * e2y, cy = e1z * e2x - e1x * e2z, cz = e1x * e2y - e1y * e2x;
        const cross2 = cx * cx + cy * cy + cz * cz;
        const degenerate3D = cross2 === 0 || cross2 <= REL_EPSILON * (e1x * e1x + e1y * e1y + e1z * e1z) * (e2x * e2x + e2y * e2y + e2z * e2z);
        if (degenerate3D) {
          report.degenerate++;
          if (report.degenerateSamples.length < SAMPLE_LIMIT) report.degenerateSamples.push(t);
          return;
        }
        for (const u of report.uv) {
          if (!required.has(u.set)) continue;
          const d = uvData.get(u.set)!;
          const u0 = d[a * 2]!, v0 = d[a * 2 + 1]!, u1 = d[b * 2]!, v1 = d[b * 2 + 1]!, u2 = d[c * 2]!, v2 = d[c * 2 + 1]!;
          if (![u0, v0, u1, v1, u2, v2].every(Number.isFinite)) continue;
          if (Math.abs((u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0)) < UV_AREA_EPSILON) {
            u.degenerate++;
            if (u.degenerateSamples.length < SAMPLE_LIMIT) u.degenerateSamples.push(t);
          }
        }
      });
      for (const [set] of required) if (uvData.has(set)) uvPrimitivesTested++;

      // bounds in world space
      if (finiteVertex.includes(1)) {
        for (const node of users) {
          if (model.nodes[node]!.instancing) {
            const inst = instanceMatrices(model, buffers, node);
            if (inst === null) { bounds.approximate = true; bounds.addBox(model.world.get(node)!, lmin, lmax); }
            else { bounds.approximate = true; for (const m of inst) bounds.addBox(m.matrix, lmin, lmax); }
          } else {
            const world = model.world.get(node)!;
            for (let v = 0; v < vertexCount; v++) {
              if (!finiteVertex[v]) continue;
              transformPoint(world, P[v * 3]!, P[v * 3 + 1]!, P[v * 3 + 2]!, p3);
              bounds.add(p3[0], p3[1], p3[2]);
            }
          }
        }
      }

      if (report.nonFinite && Object.keys(report.nonFinite).length + report.invalidIndices > 0) {
        const parts = [...Object.entries(report.nonFinite).map(([k, n]) => `${k} \u00d7${n}`), ...(report.invalidIndices ? [`${report.invalidIndices} triangle(s) with indices past the last vertex`] : [])];
        findings.validity.push({
          id: `geometry-validity:mesh=${mesh.index}:prim=${prim.index}`, checkId: 'geometry-validity', severity: 'error', source: 'inspector',
          title: 'Invalid geometry data',
          summary: `Primitive ${prim.index} of mesh ${mesh.index} contains invalid data: ${parts.join(', ')}.`,
          evidence: { ...Object.fromEntries(Object.entries(report.nonFinite).map(([k, n]) => [`nonFinite.${k}`, n])), invalidIndexTriangles: report.invalidIndices },
          targets: primitiveTargets(model, mesh.index, prim.index),
          action: 'Fix or delete the corrupt vertices in the source model and re-export. NaN and Infinity values make the surface undefined.',
        });
      }
      if (report.degenerate > 0) {
        const share = triangles > 0 ? report.degenerate / triangles : 0;
        findings.degenerate.push({
          id: `geometry-degenerate:mesh=${mesh.index}:prim=${prim.index}`, checkId: 'geometry-degenerate', severity: 'warning', source: 'inspector',
          title: 'Zero-area triangles',
          summary: `${report.degenerate} of ${triangles} triangles (${(share * 100).toFixed(1)}%) in primitive ${prim.index} of mesh ${mesh.index} have no area (first at triangle ${report.degenerateSamples.join(', ')}).`,
          evidence: { degenerateTriangles: report.degenerate, triangles, share, firstTriangles: report.degenerateSamples },
          targets: primitiveTargets(model, mesh.index, prim.index),
          action: 'Clean or merge the mesh vertices in the modelling tool to remove zero-area triangles; they add cost and can cause shading artefacts.',
        });
      }
      for (const u of report.uv) {
        if (u.nonFinite > 0) {
          findings.uvValues.push({
            id: `uv-values:mesh=${mesh.index}:prim=${prim.index}:set=${u.set}`, checkId: 'uv-values', severity: 'error', source: 'inspector',
            title: 'Non-finite UV values',
            summary: `TEXCOORD_${u.set} of primitive ${prim.index} in mesh ${mesh.index} has ${u.nonFinite} NaN or Infinity value(s).`,
            evidence: { uvSet: u.set, nonFiniteValues: u.nonFinite },
            targets: primitiveTargets(model, mesh.index, prim.index),
            action: 'Re-unwrap the affected faces and re-export. Non-finite UVs make texture lookups undefined.',
          });
        }
        if (u.outsideUnitVertices > 0) {
          findings.uvValues.push({
            id: `uv-range:mesh=${mesh.index}:prim=${prim.index}:set=${u.set}`, checkId: 'uv-values', severity: 'info', source: 'inspector',
            title: 'UVs outside the 0\u20131 range',
            summary: `${u.outsideUnitVertices} of ${u.vertices} vertices in TEXCOORD_${u.set} lie outside 0\u20131. This is normal for tiling textures and trim sheets.`,
            evidence: { uvSet: u.set, outsideVertices: u.outsideUnitVertices, vertices: u.vertices },
            targets: primitiveTargets(model, mesh.index, prim.index),
            action: 'No action needed if the texture is meant to tile; otherwise check the unwrap visually.',
          });
        }
        if (u.degenerate > 0) {
          findings.uvDegenerate.push({
            id: `uv-degenerate:mesh=${mesh.index}:prim=${prim.index}:set=${u.set}`, checkId: 'uv-degenerate', severity: 'warning', source: 'inspector',
            title: 'Triangles with no area in UV space',
            summary: `${u.degenerate} triangles in primitive ${prim.index} of mesh ${mesh.index} collapse to a line or point in UV set ${u.set}, so the texture is smeared on those faces (first at triangle ${u.degenerateSamples.join(', ')}).`,
            evidence: { uvSet: u.set, degenerateUvTriangles: u.degenerate, firstTriangles: u.degenerateSamples },
            targets: primitiveTargets(model, mesh.index, prim.index),
            action: 'Re-unwrap the affected faces so each has a distinct area in UV space.',
          });
        }
      }

      doneWork += vertexCount;
      deps.onProgress?.(Math.min(1, doneWork / totalWork));
    }
  }

  if (unreadable.length > 0) vertexTotal = null;
  if (skippedMeshes > 0) limitations.push(`${skippedMeshes} mesh(es) are not used by the default scene and were not analysed.`);
  if (model.skins > 0) limitations.push('Bounds use the rest pose; skins and morph targets are not applied.');
  if (unreadable.length > 0) {
    const reasons = [...new Set(unreadable.map((u) => u.reason))];
    limitations.push(`${unreadable.length} primitive(s) could not be read (${reasons.join('; ')}). Data-dependent checks cover only the readable primitives.`);
  }

  const total = reports.length;
  const untestedNote = unreadable.length > 0 ? `${unreadable.length} of ${total} primitive(s) could not be read: ${[...new Set(unreadable.map((u) => u.reason))].join('; ')}` : undefined;
  const dataOutcome = (list: Finding[]): Outcome =>
    total === 0 ? { ran: false, reason: 'The default scene contains no meshes to analyse.' }
      : analysedPrimitives === 0 ? { ran: false, reason: untestedNote ?? 'No primitive data could be read.' }
        : { ran: true, findings: list, ...(untestedNote ? { untested: untestedNote } : {}) };

  const finalBounds: Bounds | null = boundsComplete && !bounds.empty
    ? {
        min: [...bounds.min], max: [...bounds.max], approximate: bounds.approximate,
        size: [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]],
        units: 'glTF scene units (metres by the glTF convention)',
      }
    : null;
  if (!finalBounds && total > 0) limitations.push('Bounds could not be measured for every primitive.');

  const uvNeeded = uvPrimitivesNeeding === 0;
  return {
    primitives: reports,
    triangles: { authored, rendered, byMode, nonTrianglePrimitives, complete: trianglesComplete },
    vertices: vertexTotal,
    bounds: finalBounds,
    materialTriangles,
    unreadable,
    limitations,
    outcomes: {
      'geometry-validity': dataOutcome(findings.validity),
      'geometry-degenerate': dataOutcome(findings.degenerate),
      // Missing UV sets are decided from the JSON alone, so this check runs even when geometry data is unreadable.
      'uv-coverage': total === 0 ? { ran: false, reason: 'The default scene contains no meshes to analyse.' } : { ran: true, findings: findings.uvMissing },
      'uv-values': uvNeeded && findings.uvValues.length === 0 ? dataOutcome([]) : dataOutcome(findings.uvValues),
      'uv-degenerate': uvNeeded ? dataOutcome([]) : uvPrimitivesTested === 0 ? { ran: false, reason: untestedNote ?? 'No UV data could be read.' } : { ran: true, findings: findings.uvDegenerate, ...(uvPrimitivesTested < uvPrimitivesNeeding ? { untested: `${uvPrimitivesNeeding - uvPrimitivesTested} textured primitive(s) had no readable UV data` } : {}) },
      'primitive-modes': { ran: true, findings: findings.modes },
    },
  };
}