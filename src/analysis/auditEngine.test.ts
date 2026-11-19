// Regressions for the 0.4.0 engine audit: P1-01 (intersection memory), P1-02 (incomplete coverage), P2-04 (texture
// transform in texel density) and P2-05 (materials used only by a variant). Each case is a reproduction from the audit.
import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import {
  buildCleanTexturedGlb, buildReusedMeshGlb, buildSparseTexturedPartsGlb, buildTextureTransformDensityGlb, buildTwoPartsGlb, buildVariantOnlyMaterialGlb,
} from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { decodePng } from '../../scripts/pngTools.mjs';
import { parseGlbContainer } from '../glb';
import { buildInspection } from '../inspection';
import { estimateOptimized } from '../optimize/estimate';
import { DEFAULT_STRIP_OPTIONS } from '../optimize/stripOptions';
import { optimizeGlb } from '../optimize/transform/index';
import { buildReport } from '../report';
import { headerReaderFor, preflightGlb } from '../safety/preflight';
import { emptySceneIndex } from '../sceneIndex';
import { DEFAULT_BUDGETS } from '../settings';
import { parsedOf } from '../testUtils';
import { resolveBuffers } from './accessors';
import { measureGlb } from './measure';
import { readSourceModel } from './source';
import { sourceModelFor } from './sourceFromBuffer';
import { analyzeSurfaces, BYTES_PER_PART_TRIANGLE, SURFACE_BUDGET, type IntersectionPlan, type SurfaceDeps } from './surfaces';
import type { Outcome } from './types';
import { runKhronosValidator } from './validatorAdapter';

function open(glb: Uint8Array) {
  const buffer = toArrayBuffer(glb);
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad fixture');
  const { json, binChunk, chunks } = parsed.container;
  const buffers = resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null);
  return { buffer, json, buffers, chunks, model: readSourceModel(json) };
}
function surfaces(glb: Uint8Array, deps: SurfaceDeps = {}) {
  const f = open(glb);
  return analyzeSurfaces(f.model, f.buffers, deps);
}
const untested = (o: Outcome) => (o.ran ? o.untested ?? '' : '');
const reason = (o: Outcome) => (o.ran ? '' : o.reason);
const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };
async function inspectionOf(glb: Uint8Array) {
  const buffer = toArrayBuffer(glb);
  const scene = new Group();
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  const inspection = buildInspection({
    state: { status: 'ready', fileName: 'test.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index: emptySceneIndex() }, buffer },
    analysis: { status: 'done', measurements }, budgets: DEFAULT_BUDGETS, source: sourceModelFor(buffer),
  })!;
  return { inspection, measurements };
}
function withBudget<T>(patch: Partial<typeof SURFACE_BUDGET>, run: () => T): T {
  const saved = { ...SURFACE_BUDGET };
  Object.assign(SURFACE_BUDGET, patch);
  try { return run(); } finally { Object.assign(SURFACE_BUDGET, saved); }
}

describe('P1-01: the intersection test reserves an aggregate budget before allocating world-space triangles', () => {
  const glb = buildReusedMeshGlb(6000, 3000);

  it('the reproduction is a small, valid file that preflight admits', async () => {
    const f = open(glb);
    expect(glb.byteLength).toBeLessThan(320_000);
    const pre = preflightGlb(f.json, f.buffer.byteLength, headerReaderFor(f.json, f.buffers), f.chunks[0]?.length);
    expect(pre.violations).toEqual([]);
    expect(pre.estimates).toMatchObject({ nodes: 6000, vertices: 9000, renderedTriangles: 18_000_000 });
    expect((await runKhronosValidator(glb)).report.issues.numErrors).toBe(0);
  });

  it('without the budget it would materialize 1,296,000,000 bytes; with it, every allocation stays inside the budget', () => {
    let allocated = 0, largest = 0, plan: IntersectionPlan | null = null;
    // the narrow-phase test budget is lowered only to keep this test fast; the memory budgets are the shipped defaults
    const out = withBudget({ triTriTests: 20_000 }, () => surfaces(glb, {
      onAllocate: (b) => { allocated += b; largest = Math.max(largest, b); },
      onIntersectionPlan: (p) => { plan = p; },
    }));
    const p = plan as unknown as IntersectionPlan;
    expect(p.parts).toBe(6000);
    expect(p.unbudgetedBytes).toBe(6000 * 3000 * BYTES_PER_PART_TRIANGLE);
    expect(p.unbudgetedBytes).toBe(1_296_000_000);
    expect(allocated).toBe(p.reservedBytes);
    expect(allocated).toBeLessThanOrEqual(SURFACE_BUDGET.intersectionBytes);
    expect(p.reservedTriangles).toBeLessThanOrEqual(SURFACE_BUDGET.intersectionTriangles);
    expect(largest).toBe(3000 * BYTES_PER_PART_TRIANGLE); // one exactly sized array per part, no concatenation
    expect(p.deniedParts).toBeGreaterThan(0);
    const o = out['part-intersection'];
    expect(o.ran).toBe(true); // the parts that fit were tested ...
    expect(untested(o)).toMatch(/working budget for world-space triangles/); // ... and the rest is reported, not passed
    expect(untested(o)).toContain('1,296,000,000 bytes');
    // the cheap, per-mesh checks still ran on the shared mesh
    expect(out['winding-consistency'].ran).toBe(true);
  });

  it('a smaller budget lowers the allocation accordingly (the cap is what is enforced, not a fixed size)', () => {
    let allocated = 0;
    const out = withBudget({ intersectionBytes: 1024 * 1024, triTriTests: 20_000 }, () => surfaces(glb, { onAllocate: (b) => { allocated += b; } }));
    expect(allocated).toBeGreaterThan(0);
    expect(allocated).toBeLessThanOrEqual(1024 * 1024);
    expect(untested(out['part-intersection'])).toMatch(/1 MiB/);
  });

  it('when not even one part fits, nothing is allocated and the check is untested (not passed, not "fewer than two parts")', () => {
    let allocated = 0;
    const out = withBudget({ intersectionTriangles: 10 }, () => surfaces(glb, { onAllocate: (b) => { allocated += b; } }));
    expect(allocated).toBe(0);
    const o = out['part-intersection'];
    expect(o.ran).toBe(false);
    expect(reason(o)).toMatch(/working budget/);
    expect(o.ran === false && o.notApplicable).toBeFalsy();
  });

  it('small models are unaffected: the penetrating peg is still found and touching parts are not', () => {
    const hit = surfaces(buildTwoPartsGlb(0.5))['part-intersection'];
    expect(hit.ran && hit.findings.map((f) => f.id)).toEqual(['part-intersection:node=0:node=1']);
    expect(untested(hit)).toBe('');
    for (const offset of [1, 3]) expect(surfaces(buildTwoPartsGlb(offset))['part-intersection']).toEqual({ ran: true, findings: [] });
  });
});

describe('P1-02: unreadable parts are carried into UV overlap, texel density and part intersections', () => {
  const glb = buildSparseTexturedPartsGlb();

  it('the reproduction is valid for the Khronos validator', async () => {
    const run = await runKhronosValidator(glb);
    expect(run.report.issues.numErrors).toBe(0);
    expect(run.report.issues.numWarnings).toBe(0);
  });

  it('each check names the part it could not test; partial findings are kept', () => {
    const out = surfaces(glb);
    expect(untested(out['winding-consistency'])).toMatch(/mesh 1 primitive 0/);
    const uv = out['uv-overlap'];
    expect(uv.ran).toBe(true);
    expect(untested(uv)).toMatch(/mesh 1 primitive 0 UV set 0 \(sparse/);
    const density = out['texel-density'];
    expect(density.ran && density.findings[0]!.evidence).toMatchObject({ parts: 1, unmeasuredParts: 1 });
    expect(untested(density)).toMatch(/mesh 1 primitive 0/);
    const parts = out['part-intersection'];
    expect(parts.ran).toBe(false); // only one part could be read, so no pair was tested ...
    expect(reason(parts)).toMatch(/SparsePart/); // ... and it says which part, instead of
    expect(reason(parts)).not.toMatch(/fewer than two parts/); // claiming the model has fewer than two parts
    expect(parts.ran === false && parts.notApplicable).toBeFalsy();
  });

  it('in the inspection and the report, these are partial or untested, never a complete pass', async () => {
    const { inspection } = await inspectionOf(glb);
    const c = (id: string) => inspection.checks.find((x) => x.id === id)!;
    expect(c('uv-overlap')).toMatchObject({ coverage: 'partial', reason: expect.stringMatching(/mesh 1/) });
    expect(c('uv-overlap').findings.length).toBeGreaterThan(0); // the readable cube's stacked UVs are still reported
    expect(c('texel-density')).toMatchObject({ status: 'not-checked', coverage: 'partial' });
    expect(c('texel-density').findings.length).toBe(1); // the measured part stays visible
    expect(c('part-intersection')).toMatchObject({ status: 'not-checked', coverage: 'untested' });
    for (const id of ['uv-overlap', 'texel-density', 'part-intersection', 'winding-consistency', 'non-manifold-edges']) expect(c(id).status, id).not.toBe('passed');
    const report = buildReport({ inspection, budgets: DEFAULT_BUDGETS, generatedAt: '2026-11-18T00:00:00Z' });
    expect(report.coverage.partial.map((x) => x.id)).toEqual(expect.arrayContaining(['uv-overlap', 'texel-density']));
    expect(report.checks.find((x) => x.id === 'part-intersection')!.coverage).toBe('untested');
  });

  it('a model with one real part still says there is nothing to intersect, and that is "not applicable"', async () => {
    const o = surfaces(buildCleanTexturedGlb())['part-intersection'];
    expect(o).toMatchObject({ ran: false, notApplicable: true, reason: expect.stringMatching(/fewer than two parts/) });
    const { inspection } = await inspectionOf(buildCleanTexturedGlb());
    expect(inspection.checks.find((x) => x.id === 'part-intersection')).toMatchObject({ status: 'not-checked', coverage: 'not-applicable' });
  });
});

describe('P2-04: texel density uses the UV area after KHR_texture_transform', () => {
  const density = (transform: Record<string, unknown> | null) => {
    const o = surfaces(buildTextureTransformDensityGlb(transform))['texel-density'];
    return o.ran ? o.findings[0]!.evidence.minPxPerMetre : reason(o);
  };
  it('scale [10, 10] makes 32 px/m into 320 px/m', () => {
    expect(density(null)).toBe(32);
    expect(density({ scale: [10, 10] })).toBe(320);
  });
  it('rotation and offset do not change the density; a non-uniform scale uses |sx * sy|', () => {
    expect(density({ rotation: 0.7, offset: [0.3, 0.1] })).toBe(32);
    expect(density({ scale: [4, 1] })).toBe(64);
    expect(density({ scale: [-2, 2] })).toBe(64);
  });
  it('a scale that cannot be used makes the part untested, with the reason, instead of a wrong value', () => {
    expect(density({ scale: [0, 1] })).toMatch(/zero on one axis/);
    expect(density({ scale: ['a', 1] })).toMatch(/not two finite numbers/);
  });
});

describe('P2-05: a material used only by a variant is used', () => {
  const glb = buildVariantOnlyMaterialGlb();

  it('the reproduction is valid for the Khronos validator', async () => {
    expect((await runKhronosValidator(glb)).report.issues.numErrors).toBe(0);
  });

  it('only the truly unused material is reported, and the metrics count the variant material as used', async () => {
    const m = await measureGlb(toArrayBuffer(glb));
    const usage = m.outcomes['texture-usage']!;
    const unused = usage.ran ? usage.findings.find((f) => f.id === 'texture-usage:unused-materials') : undefined;
    expect(unused?.evidence.materials).toEqual([2]);
    expect(unused?.targets.map((t) => t.label)).toEqual(['Material 2 \u201cTrulyUnused\u201d']);
    expect(m.metrics!.counts.materialsUsed).toBe(2);
  });

  it('the estimate keeps the variant material\u2019s texture and drops only the unused one', async () => {
    const m = await measureGlb(toArrayBuffer(glb));
    const usage = m.outcomes['texture-usage']!;
    const unusedMaterials = (usage.ran ? usage.findings.find((f) => f.id === 'texture-usage:unused-materials')?.evidence.materials : []) as number[];
    const tex = (i: number, material: number) => ({ textureIndex: i, imageIndex: i, width: 32, height: 32, encodedBytes: 1000, usedByMaterials: [material], resizable: true, duplicateOf: null });
    const e = estimateOptimized({ fileBytes: 10_000, triangles: 12, textures: [tex(0, 1), tex(1, 2)], unusedMaterials }, { ...DEFAULT_STRIP_OPTIONS, prune: true });
    expect(e.rows[1]).toMatchObject({ id: 'textures', original: 2, optimized: 1 });
    expect(e.rows[2]).toMatchObject({ id: 'textureBytes', original: 2000, optimized: 1000 });
  });

  it('the real cleanup keeps the variant material and its texture, and removes only the unused ones', async () => {
    const r = await optimizeGlb(new Uint8Array(glb), { dedup: false, prune: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = open(r.output);
    expect((out.json.materials as Array<{ name: string }>).map((x) => x.name)).toEqual(['Default', 'UsedInVariant']);
    expect((out.json.textures as unknown[]).length).toBe(1);
    expect((await runKhronosValidator(r.output)).report.issues.numErrors).toBe(0);
  });
});