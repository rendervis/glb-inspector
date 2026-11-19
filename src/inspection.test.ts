import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import { buildDenseSideTableGlb, buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import {
  buildCleanTexturedGlb, buildCorruptTextureGlb, buildDefectsDemoGlb, buildDracoLikeGlb, buildMissingUvGlb, buildWideTextureGlb,
} from '../scripts/fixtures.mjs';
import { decodePng } from '../scripts/pngTools.mjs';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import { measureGlb } from './analysis/measure';
import { runKhronosValidator } from './analysis/validatorAdapter';
import type { Measurements } from './analysis/types';
import type { InspectorState } from './controller';
import { NOT_IMPLEMENTED, buildInspection, type AnalysisState, type Inspection } from './inspection';
import { emptySceneIndex, type DroppedTexture, type SceneIndex } from './sceneIndex';
import { DEFAULT_BUDGETS, type Budgets } from './settings';
import { parsedOf } from './testUtils';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };

async function scenario(glb: Uint8Array, options: { dropped?: DroppedTexture[]; analysis?: 'done' | 'running' | 'failed' | 'cancelled'; budgets?: Partial<Budgets>; mutate?: (m: Measurements) => void } = {}) {
  const buffer = toArrayBuffer(glb);
  const scene = new Group();
  const index: SceneIndex = { ...emptySceneIndex(), droppedTextures: options.dropped ?? [] };
  const state: InspectorState = { status: 'ready', fileName: 'test.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index }, buffer };
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  options.mutate?.(measurements);
  const kind = options.analysis ?? 'done';
  const analysis: AnalysisState = kind === 'done' ? { status: 'done', measurements } : kind === 'running' ? { status: 'running', stage: 'x', fraction: 0.3 } : kind === 'failed' ? { status: 'failed', message: 'worker crashed' } : { status: 'cancelled' };
  const inspect = (budgets: Partial<Budgets> = options.budgets ?? {}) => buildInspection({ state, analysis, budgets: { ...DEFAULT_BUDGETS, ...budgets }, source: sourceModelFor(buffer) })!;
  return { inspect, state, measurements };
}

const check = (i: Inspection, id: string) => i.checks.find((c) => c.id === id)!;
const allFindings = (i: Inspection) => i.checks.flatMap((c) => c.findings);

describe('buildInspection: states', () => {
  it('returns nothing while no file is loaded or loading', () => {
    const base = { analysis: { status: 'idle' } as const, budgets: DEFAULT_BUDGETS, source: null };
    expect(buildInspection({ ...base, state: { status: 'idle' } })).toBeNull();
    expect(buildInspection({ ...base, state: { status: 'loading', fileName: 'a.glb' } })).toBeNull();
  });

  it('an invalid file has one error and nothing is reported as passed', () => {
    const i = buildInspection({ state: { status: 'invalid', fileName: 'x.glb', fileSize: 5, errors: ['bad magic'] }, analysis: { status: 'idle' }, budgets: DEFAULT_BUDGETS, source: null })!;
    expect(i.summary).toMatchObject({ errors: 1, passed: 1 }); // only the file-size check can run
    expect(check(i, 'glb-container').status).toBe('issues');
    expect(check(i, 'khronos-validator')).toMatchObject({ status: 'not-checked' });
    expect(check(i, 'external-references').status).toBe('not-checked');
  });

  it('while the analysis runs, dependent checks are pending, not passed', async () => {
    const { inspect } = await scenario(buildCleanTexturedGlb(), { analysis: 'running' });
    const i = inspect();
    expect(check(i, 'khronos-validator').status).toBe('pending');
    expect(check(i, 'uv-coverage').status).toBe('pending');
    expect(i.summary.pending).toBeGreaterThan(0);
    expect(i.analysis).toBe('pending');
    expect(check(i, 'file-size').status).toBe('passed'); // does not need the analysis
  });

  it('a failed or cancelled analysis leaves its checks "not checked" with the reason', async () => {
    const failed = (await scenario(buildCleanTexturedGlb(), { analysis: 'failed' })).inspect();
    expect(check(failed, 'uv-values')).toMatchObject({ status: 'not-checked', reason: expect.stringContaining('worker crashed') });
    const cancelled = (await scenario(buildCleanTexturedGlb(), { analysis: 'cancelled' })).inspect();
    expect(check(cancelled, 'uv-values')).toMatchObject({ status: 'not-checked', reason: expect.stringContaining('cancelled') });
    expect(cancelled.summary.pending).toBe(0);
  });
});

describe('buildInspection: structure', () => {
  it('lists every check exactly once, in every state, so nothing is counted twice', async () => {
    const states = [
      (await scenario(buildCleanTexturedGlb())).inspect(),
      (await scenario(buildMissingUvGlb(), { analysis: 'running' })).inspect(),
      (await scenario(buildCorruptTextureGlb(), { analysis: 'failed' })).inspect(),
      buildInspection({ state: { status: 'invalid', fileName: 'x.glb', fileSize: 5, errors: ['bad'] }, analysis: { status: 'idle' }, budgets: DEFAULT_BUDGETS, source: null })!,
    ];
    for (const i of states) {
      const ids = i.checks.map((c) => c.id);
      expect(new Set(ids).size, ids.join(',')).toBe(ids.length);
      const findingIds = i.checks.flatMap((c) => c.findings.map((f) => f.id));
      expect(new Set(findingIds).size).toBe(findingIds.length);
      expect(i.summary.errors + i.summary.warnings + i.summary.review + i.summary.info).toBe(findingIds.length);
    }
  });
});

describe('buildInspection: results', () => {
  it('a clean model has no errors or warnings; the surface checks run and report only what is really there', async () => {
    const i = (await scenario(buildCleanTexturedGlb())).inspect();
    expect(i.summary).toMatchObject({ errors: 0, warnings: 0, pending: 0 });
    expect(NOT_IMPLEMENTED).toEqual([]); // every agreed check is now performed
    // The test cube maps all six faces onto the same UV square: stacked UVs, honestly reported as a review item.
    expect(allFindings(i).filter((f) => f.severity === 'review').map((f) => f.id)).toEqual(['uv-overlap:mesh=0:prim=0:set=0']);
    expect(check(i, 'winding-consistency').status).toBe('passed');
    expect(check(i, 'non-manifold-edges').status).toBe('passed');
    expect(check(i, 'part-intersection')).toMatchObject({ status: 'not-checked', reason: expect.stringContaining('fewer than two parts') });
    for (const c of i.checks.filter((x) => x.status === 'not-checked')) expect(c.reason, c.id).toMatch(/\w{4}/);
    expect(check(i, 'khronos-validator').status).toBe('passed');
    expect(check(i, 'texture-load').status).toBe('passed');
    expect(i.analysis).toBe('complete');
    // counts are derived from the checks, not stored separately
    expect(i.summary.passed).toBe(i.checks.filter((c) => c.status === 'passed').length);
    // every not-checked check is in exactly one of: untested, partly checked, not applicable
    const notCheckedStatus = i.checks.filter((c) => c.status === 'not-checked');
    expect(i.summary.notChecked + notCheckedStatus.filter((c) => c.coverage === 'partial' || c.coverage === 'not-applicable').length).toBe(notCheckedStatus.length);
    expect(i.summary.passed + notCheckedStatus.length + i.checks.filter((c) => c.status === 'issues').length).toBe(i.checks.length);
    expect(i.summary.notApplicable).toBe(i.checks.filter((c) => c.coverage === 'not-applicable').length);
    expect(i.summary.partial).toBe(i.checks.filter((c) => c.coverage === 'partial').length);
  });

  it('a missing UV set is exactly one error, with no duplicate from the validator', async () => {
    const i = (await scenario(buildMissingUvGlb())).inspect();
    expect(i.summary.errors).toBe(1);
    expect(check(i, 'uv-coverage').findings[0]).toMatchObject({ id: 'uv-missing:mesh=0:prim=0:set=0', severity: 'error' });
    expect(i.validator!.duplicatesSuppressed).toEqual(['MESH_PRIMITIVE_TOO_FEW_TEXCOORDS']);
  });

  it('data-dependent checks on compressed geometry are not checked, never passed', async () => {
    const i = (await scenario(buildDracoLikeGlb())).inspect();
    for (const id of ['geometry-validity', 'geometry-degenerate', 'uv-values', 'uv-degenerate']) expect(check(i, id).status, id).toBe('not-checked');
    expect(check(i, 'geometry-validity').reason).toMatch(/draco/i);
  });

  it('an outcome with untested items cannot be a plain pass', async () => {
    const { inspect } = await scenario(buildCleanTexturedGlb(), { mutate: (m) => { m.outcomes['uv-values'] = { ran: true, findings: [], untested: '2 of 3 primitives could not be read' }; } });
    expect(check(inspect(), 'uv-values')).toMatchObject({ status: 'not-checked', reason: '2 of 3 primitives could not be read' });
  });

  it('flags an implausible model size for review, never as an error', async () => {
    const { inspect } = await scenario(buildSideTableGlb(), { mutate: (m) => { m.metrics!.bounds = { ...m.metrics!.bounds!, size: [82, 60, 60] }; } });
    const f = check(inspect(), 'world-dimensions').findings.find((x) => x.id === 'world-dimensions:unusual-size')!;
    expect(f.severity).toBe('review');
    expect(inspect().summary.errors).toBe(0);
  });

  it('reports measured dimensions without a finding for ordinary furniture sizes', async () => {
    const i = (await scenario(buildSideTableGlb())).inspect();
    expect(check(i, 'world-dimensions')).toMatchObject({ status: 'passed', findings: [] });
    expect(i.metrics!.bounds!.size[1]).toBeCloseTo(0.74, 6);
  });
});

describe('texture failures are never silently green', () => {
  const dropped: DroppedTexture[] = [{ material: 0, slot: 'pbrMetallicRoughness.baseColorTexture', texture: 0, property: 'map' }];

  it('decode failure + dropped slot = one error that records the viewer confirmation', async () => {
    const i = (await scenario(buildCorruptTextureGlb(), { dropped })).inspect();
    expect(i.summary.errors).toBe(1);
    const f = check(i, 'texture-decode').findings[0]!;
    expect(f.severity).toBe('error');
    expect(f.summary).toMatch(/The viewer confirmed it/);
    expect(f.evidence.viewerDroppedSlots).toEqual(['Material 0 \u201cFabric\u201d \u2192 pbrMetallicRoughness.baseColorTexture']);
    expect(check(i, 'texture-load').findings).toEqual([]); // explained by the decode failure, not counted twice
  });

  it('if the analysis never finishes, the dropped slot still produces an error', async () => {
    for (const analysis of ['failed', 'cancelled', 'running'] as const) {
      const i = (await scenario(buildCorruptTextureGlb(), { dropped, analysis })).inspect();
      expect(i.summary.errors, analysis).toBe(1);
      expect(check(i, 'texture-load').findings[0]).toMatchObject({ id: 'texture-load:material=0:slot=pbrMetallicRoughness.baseColorTexture', severity: 'error' });
    }
  });

  it('a loader error without an identified slot is still reported', async () => {
    const { state, measurements } = await scenario(buildCleanTexturedGlb());
    if (state.status !== 'ready') throw new Error('unexpected');
    const withError: InspectorState = { ...state, model: { ...state.model, loaderErrors: ['blob:x'] } };
    const i = buildInspection({ state: withError, analysis: { status: 'done', measurements }, budgets: DEFAULT_BUDGETS, source: null })!;
    expect(check(i, 'texture-load').findings[0]).toMatchObject({ id: 'texture-load:loader-errors', severity: 'error' });
  });

  it('without a preview (load failed) texture-load is not checked, and analysis checks still run', async () => {
    const buffer = toArrayBuffer(buildCorruptTextureGlb());
    const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
    const i = buildInspection({ state: { status: 'error', fileName: 'x.glb', fileSize: buffer.byteLength, message: 'boom', buffer }, analysis: { status: 'done', measurements }, budgets: DEFAULT_BUDGETS, source: sourceModelFor(buffer) })!;
    expect(check(i, 'texture-load').status).toBe('not-checked');
    expect(check(i, 'texture-decode').status).toBe('issues');
  });
});

describe('budgets are applied to stored measurements, so changing them needs no re-analysis', () => {
  it('triangle budget', async () => {
    const s = await scenario(buildSideTableGlb());
    expect(check(s.inspect({ maxTriangles: 100_000 }), 'triangle-budget').status).toBe('passed');
    const over = check(s.inspect({ maxTriangles: 40 }), 'triangle-budget');
    expect(over.findings[0]).toMatchObject({ id: 'triangle-budget', severity: 'warning' });
    expect(over.findings[0]!.evidence).toMatchObject({ rendered: 72, limit: 40 });
  });

  it('the dense sample is over the default triangle budget', async () => {
    const buffer = toArrayBuffer(buildDenseSideTableGlb());
    const measurements = await measureGlb(buffer, {});
    const state: InspectorState = { status: 'ready', fileName: 'd.glb', fileSize: buffer.byteLength, scene: new Group(), model: parsedOf(new Group()), buffer };
    const i = buildInspection({ state, analysis: { status: 'done', measurements }, budgets: DEFAULT_BUDGETS, source: null })!;
    expect(check(i, 'triangle-budget').findings).toHaveLength(1);
    expect(check(i, 'file-size').findings).toHaveLength(1); // 12.36 MiB > 10 MiB
  });

  it('material budget', async () => {
    const s = await scenario(buildDefectsDemoGlb());
    expect(check(s.inspect({ maxMaterials: 5 }), 'material-budget').status).toBe('passed');
    const f = check(s.inspect({ maxMaterials: 3 }), 'material-budget').findings[0]!;
    expect(f).toMatchObject({ severity: 'warning' });
    expect(f.evidence).toMatchObject({ materials: 4, limit: 3 });
  });

  it('texture dimension budget targets the image, texture and materials', async () => {
    const s = await scenario(buildWideTextureGlb());
    expect(check(s.inspect({ maxTextureDimension: 4096 }), 'texture-budget').status).toBe('passed');
    const f = check(s.inspect({ maxTextureDimension: 2048 }), 'texture-budget').findings[0]!;
    expect(f).toMatchObject({ id: 'texture-budget:image=0', severity: 'warning' });
    expect(f.evidence).toMatchObject({ width: 2560, height: 256, limit: 2048 });
    expect(f.targets.map((t) => t.kind)).toEqual(['image', 'texture', 'material']);
  });

  it('file size budget', async () => {
    const s = await scenario(buildSideTableGlb());
    expect(check(s.inspect({ fileSizeMiB: 10 }), 'file-size').status).toBe('passed');
    expect(check(s.inspect({ fileSizeMiB: 0.001 }), 'file-size').findings[0]).toMatchObject({ severity: 'warning' });
  });

  it('finding ids are stable across budget changes for unrelated findings', async () => {
    const s = await scenario(buildDefectsDemoGlb());
    const ids = (i: Inspection) => allFindings(i).filter((f) => !f.id.startsWith('triangle') && !f.id.startsWith('material-budget')).map((f) => f.id);
    expect(ids(s.inspect({ maxTriangles: 10 }))).toEqual(ids(s.inspect({ maxTriangles: 99999 })));
  });
});

describe('the demo sample', () => {
  it('shows the expected defects with the right targets', async () => {
    const i = (await scenario(buildDefectsDemoGlb(), { dropped: [{ material: 1, slot: 'pbrMetallicRoughness.baseColorTexture', texture: 1, property: 'map' }] })).inspect({ maxTextureDimension: 2048 });
    expect(allFindings(i).filter((f) => f.severity === 'error').map((f) => f.id).sort()).toEqual(['texture-decode:image=1', 'uv-missing:mesh=0:prim=0:set=0']);
    expect(allFindings(i).filter((f) => f.severity === 'warning').map((f) => f.id)).toEqual(['texture-budget:image=2']);
    const uv = check(i, 'uv-coverage').findings[0]!;
    expect(uv.targets.map((t) => t.label)).toContain('Node 1 \u201cSeat\u201d \u00b7 primitive 0');
    expect(i.summary).toMatchObject({ errors: 2, warnings: 1, pending: 0 });
    // nothing silently fell out of coverage: every check that did not run says why
    for (const c of i.checks.filter((x) => x.status === 'not-checked')) expect(c.reason, c.id).toMatch(/\w{4}/);
    expect(i.checks.some((c) => c.status === 'pending')).toBe(false);
  });
});