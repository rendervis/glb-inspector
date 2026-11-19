import { describe, expect, it } from 'vitest';
import { buildOpenBoxGlb, buildTwoPartsGlb, buildCleanTexturedGlb } from '../../scripts/fixtures.mjs';
import { cubeData, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { resolveBuffers } from './accessors';
import { parseGlbContainer } from '../glb';
import { readSourceModel } from './source';
import { analyzeSurfaces, SURFACE_BUDGET, topologyOf, trianglesIntersect, uvOverlapOf } from './surfaces';

function surfaces(glb: Uint8Array, deps = {}) {
  const buffer = toArrayBuffer(glb);
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad fixture');
  const { json, binChunk } = parsed.container;
  return analyzeSurfaces(readSourceModel(json), resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null), deps);
}
const cube = () => { const c = cubeData(); return { pos: Float32Array.from(c.positions), idx: Uint32Array.from(c.indices), uv: Float32Array.from(c.uvs) }; };

describe('topology (vertices welded by position)', () => {
  it('a closed cube has no open edges, no non-manifold edges and consistent winding, despite split normals', () => {
    const { pos, idx } = cube();
    expect(topologyOf(pos, idx)).toMatchObject({ triangles: 12, openEdges: 0, nonManifoldEdges: 0, windingConflicts: 0 });
  });
  it('one flipped face is a winding conflict on its four edges', () => {
    const { pos, idx } = cube();
    const flipped = Uint32Array.from(idx);
    for (const t of [0, 3]) { const a = flipped[t + 1]!; flipped[t + 1] = flipped[t + 2]!; flipped[t + 2] = a; } // both triangles of face 0
    expect(topologyOf(pos, flipped).windingConflicts).toBe(4);
  });
  it('a removed face leaves four boundary edges', () => {
    const { pos, idx } = cube();
    expect(topologyOf(pos, Uint32Array.from([...idx.slice(0, 12), ...idx.slice(18)])).openEdges).toBe(4);
  });
  it('a fin attached to an edge makes it non-manifold', () => {
    const { pos, idx } = cube();
    const p = Float32Array.from([...pos, 5, 5, 5]); // one extra vertex far away
    const e0 = idx[0]!, e1 = idx[1]!;
    expect(topologyOf(p, Uint32Array.from([...idx, e0, e1, pos.length / 3])).nonManifoldEdges).toBeGreaterThan(0);
  });
});

describe('UV overlap', () => {
  const quad = (u0: number, v0: number, s: number) => [u0, v0, u0 + s, v0, u0 + s, v0 + s, u0, v0 + s];
  const twoQuads = (b: number[]) => ({ uv: Float32Array.from([...quad(0, 0, 0.4), ...b]), tri: Uint32Array.from([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]) });
  it('separate islands do not overlap, and the two triangles of one quad do not count as overlapping', () => {
    const { uv, tri } = twoQuads(quad(0.5, 0.5, 0.4));
    expect(uvOverlapOf(uv, tri)).toMatchObject({ overlapCells: 0, outsideUnit: false });
  });
  it('stacked islands overlap almost completely', () => {
    const { uv, tri } = twoQuads(quad(0, 0, 0.4));
    const r = uvOverlapOf(uv, tri)!;
    expect(r.overlapCells / r.coveredCells).toBeGreaterThan(0.95);
  });
  it('mirrored islands are counted', () => {
    const m = quad(0.5, 0, 0.4);
    const mirrored = [m[2]!, m[3]!, m[0]!, m[1]!, m[6]!, m[7]!, m[4]!, m[5]!];
    expect(uvOverlapOf(...Object.values(twoQuads(mirrored)) as [Float32Array, Uint32Array])!.mirroredTriangles).toBe(2);
  });
  it('UVs outside 0..1 (tiling) are not judged', () => {
    const { uv, tri } = twoQuads(quad(1.5, 0, 0.4));
    expect(uvOverlapOf(uv, tri)!.outsideUnit).toBe(true);
  });
  it('stops at its work budget instead of running unbounded', () => {
    const { uv, tri } = twoQuads(quad(0, 0, 0.4));
    expect(uvOverlapOf(uv, tri, 256, 100)).toBeNull();
  });
});

describe('triangle intersection', () => {
  const T = (...v: number[]): [[number, number, number], [number, number, number], [number, number, number]] => [[v[0]!, v[1]!, v[2]!], [v[3]!, v[4]!, v[5]!], [v[6]!, v[7]!, v[8]!]];
  it('crossing triangles intersect', () => {
    expect(trianglesIntersect(...T(0, 0, 0, 2, 0, 0, 0, 2, 0), ...T(0.5, 0.5, -1, 0.5, 0.5, 1, 1.5, 0.5, 0), 1e-9)).toBe(true);
  });
  it('triangles that only touch (shared edge, or one vertex on the plane) do not', () => {
    expect(trianglesIntersect(...T(0, 0, 0, 1, 0, 0, 0, 1, 0), ...T(0, 0, 0, 1, 0, 0, 0, 0, 1), 1e-9)).toBe(false);
    expect(trianglesIntersect(...T(0, 0, 0, 2, 0, 0, 0, 2, 0), ...T(0.5, 0.5, 0, 0.5, 0.5, 1, 1, 0.5, 1), 1e-9)).toBe(false);
  });
  it('coplanar overlapping triangles are contact, not penetration', () => {
    expect(trianglesIntersect(...T(0, 0, 0, 2, 0, 0, 0, 2, 0), ...T(0.5, 0.5, 0, 1.5, 0.5, 0, 0.5, 1.5, 0), 1e-9)).toBe(false);
  });
  it('separate triangles do not', () => {
    expect(trianglesIntersect(...T(0, 0, 0, 1, 0, 0, 0, 1, 0), ...T(0, 0, 5, 1, 0, 5, 0, 1, 5), 1e-9)).toBe(false);
  });
});

describe('analyzeSurfaces on whole files', () => {
  it('penetrating parts are a review item with both parts as targets and the evidence', () => {
    const o = surfaces(buildTwoPartsGlb(0.5))['part-intersection'];
    expect(o.ran).toBe(true);
    if (!o.ran) return;
    expect(o.findings).toHaveLength(1);
    const f = o.findings[0]!;
    expect(f.severity).toBe('review');
    expect(f.targets.map((t) => t.label)).toEqual(['Node 0 \u201cFrame\u201d', 'Node 1 \u201cPeg\u201d']);
    expect(f.evidence.crossingTrianglePairs).toBeGreaterThan(0);
  });
  it('parts that only touch face to face, or are apart, are not reported', () => {
    for (const offset of [1, 3]) {
      const o = surfaces(buildTwoPartsGlb(offset))['part-intersection'];
      expect(o.ran && o.findings, `offset ${offset}`).toEqual([]);
    }
  });
  it('an open box is reported as an open surface (review), not as an error', () => {
    const o = surfaces(buildOpenBoxGlb())['non-manifold-edges'];
    expect(o.ran && o.findings.map((f) => [f.severity, f.evidence.openEdges])).toEqual([['review', 4]]);
  });
  it('work over the budget is untested, which makes the check "not checked", never passed', () => {
    const saved = SURFACE_BUDGET.topologyTriangles;
    try {
      // both 12-triangle parts over the budget: nothing tested -> untested (not run), with the budget as the reason
      SURFACE_BUDGET.topologyTriangles = 5;
      const none = surfaces(buildTwoPartsGlb(3))['winding-consistency'];
      expect(none.ran).toBe(false);
      expect(!none.ran && none.reason).toMatch(/budget/);
      expect(!none.ran && none.notApplicable).toBeFalsy();
      // room for one part only: partial, the other part listed as untested
      SURFACE_BUDGET.topologyTriangles = 15;
      const some = surfaces(buildTwoPartsGlb(3))['winding-consistency'];
      expect(some.ran && some.untested).toMatch(/1 primitives could not be tested: mesh 1 primitive 0 \(over the 15-triangle budget\)/);
    } finally { SURFACE_BUDGET.topologyTriangles = saved; }
  });
  it('cancellation reports every surface check as not run', () => {
    const r = surfaces(buildTwoPartsGlb(0.5), { isCancelled: () => true });
    for (const o of Object.values(r)) expect(o.ran).toBe(false);
  });
  it('texel density is reported per part, in texels per metre', () => {
    const o = surfaces(buildCleanTexturedGlb())['texel-density'];
    expect(o.ran && o.findings[0]!.evidence.minPxPerMetre).toBeGreaterThan(0);
  });
});