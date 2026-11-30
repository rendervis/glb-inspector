// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { buildLoungeChairGlb } from '../scripts/fixtures.mjs';
import { buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { decodePng } from '../scripts/pngTools.mjs';
import { measureGlb } from './analysis/measure';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import { runKhronosValidator } from './analysis/validatorAdapter';
import type { InspectorState, OptimizedPreview } from './controller';
import { buildInspection } from './inspection';
import type { CurrentCopy } from './inspectionContext';
import { buildInspectorContext, CONTEXT_COPY, CONTEXT_ORIGINAL, COPY_UNMEASURED, destinationForInspection } from './inspectionContext';
import { emptySceneIndex } from './sceneIndex';
import { DEFAULT_BUDGETS } from './settings';
import { parsedOf } from './testUtils';
import { InspectorView } from './ui/inspectorView';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };

async function setup() {
  const originalBuffer = toArrayBuffer(buildLoungeChairGlb());
  const copyBuffer = toArrayBuffer(buildSideTableGlb());
  const scene = new Group();
  const model = { ...parsedOf(scene), index: emptySceneIndex() };
  const state: InspectorState = { status: 'ready', fileName: 'chair.glb', fileSize: originalBuffer.byteLength, scene, model, buffer: originalBuffer };
  const optimized: OptimizedPreview = { fileName: 'chair-optimized.glb', fileSize: copyBuffer.byteLength, scene: new Group(), model, buffer: copyBuffer };
  const originalMeasurements = await measureGlb(originalBuffer, { decodeImage, validate: runKhronosValidator });
  const copyMeasurements = await measureGlb(copyBuffer, { decodeImage, validate: runKhronosValidator });
  const analysis = { status: 'done' as const, measurements: originalMeasurements };
  const copy: CurrentCopy = { measurements: copyMeasurements, output: new Uint8Array(copyBuffer) };
  const context = (variant: 'original' | 'optimized', over: { optimized?: OptimizedPreview | null; copy?: typeof copy | null } = {}) =>
    buildInspectorContext({ state, analysis, variant, optimized: over.optimized === undefined ? optimized : over.optimized, copy: over.copy === undefined ? copy : over.copy, sourceOf: sourceModelFor });
  const render = (variant: 'original' | 'optimized') => {
    const c = context(variant);
    const inspection = buildInspection({ state: c.state, analysis: c.analysis, budgets: DEFAULT_BUDGETS, source: c.source })!;
    const root = document.createElement('aside');
    document.body.append(root);
    new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() }).update({ inspection, source: c.source, selected: null, analysis: c.analysis, previewAvailable: false, contextLine: c.contextLine, shown: c.shown });
    return { c, inspection, root };
  };
  return { context, render, originalBuffer, copyBuffer, originalMeasurements, copyMeasurements };
}

describe('inspector context follows the Original / Optimized choice', () => {
  it('Original: the original state, analysis and source; no context line and "Export report" without a copy', async () => {
    const s = await setup();
    const c = s.context('original', { optimized: null, copy: null });
    expect(c.shown).toBe('original');
    expect(c.contextLine).toBeNull();
    expect(c.exportLabel).toBe('Export report');
    expect(c.source).toBe(sourceModelFor(s.originalBuffer));
  });
  it('with a copy and Original chosen the line says Original file', async () => {
    const c = (await setup()).context('original');
    expect(c.contextLine).toBe(CONTEXT_ORIGINAL);
    expect(c.exportLabel).toBe('Export report');
  });
  it('Optimized: a ready state of the copy, its measurements and its own source', async () => {
    const s = await setup();
    const c = s.context('optimized');
    expect(c.shown).toBe('copy');
    expect(c.contextLine).toBe(CONTEXT_COPY);
    expect(c.exportLabel).toBe('Export copy report');
    expect(c.state).toMatchObject({ status: 'ready', fileName: 'chair-optimized.glb', fileSize: s.copyBuffer.byteLength });
    expect('buffer' in c.state && c.state.buffer).toBe(s.copyBuffer);
    expect(c.analysis).toEqual({ status: 'done', measurements: s.copyMeasurements });
    expect(c.source).toBe(sourceModelFor(s.copyBuffer));
    expect(sourceModelFor(s.copyBuffer)).not.toBe(sourceModelFor(s.originalBuffer));
  });
  it('Optimized without a verified copy falls back to the original', async () => {
    const c = (await setup()).context('optimized', { copy: null });
    expect(c.shown).toBe('original');
  });
  it('a copy without measurements shows the analysis as failed with a reason', async () => {
    const s = await setup();
    const c = s.context('optimized', { copy: { measurements: null, output: new Uint8Array(1) } });
    expect(c.analysis).toEqual({ status: 'failed', message: COPY_UNMEASURED });
  });
  it('the three tabs change counts and contents when the choice changes, and never say "on screen"', async () => {
    const s = await setup();
    const a = s.render('original');
    const b = s.render('optimized');
    const count = (root: HTMLElement, tab: string) => root.querySelector(`#tab-${tab} .count`)?.textContent ?? null;
    expect(count(a.root, 'materials')).toBe(String(sourceModelFor(s.originalBuffer)!.materials.length));
    expect(count(b.root, 'materials')).toBe(String(sourceModelFor(s.copyBuffer)!.materials.length));
    expect(count(a.root, 'textures')).toBe(String(sourceModelFor(s.originalBuffer)!.images.length));
    expect(count(b.root, 'textures')).toBe(String(sourceModelFor(s.copyBuffer)!.images.length));
    expect(count(b.root, 'issues')).toBe(String(b.inspection.summary.errors + b.inspection.summary.warnings + b.inspection.summary.review));
    expect(a.inspection.fileName).toBe('chair.glb');
    expect(b.inspection.fileName).toBe('chair-optimized.glb');
    for (const id of ['issues', 'materials', 'textures']) {
      expect(a.root.querySelector(`#panel-${id}`)!.textContent).not.toBe(b.root.querySelector(`#panel-${id}`)!.textContent);
      expect(a.root.querySelector(`#panel-${id} [data-context]`)!.textContent).toBe(CONTEXT_ORIGINAL);
      expect(b.root.querySelector(`#panel-${id} [data-context]`)!.textContent).toBe(CONTEXT_COPY);
    }
    expect(a.root.textContent).not.toMatch(/on screen/i);
    expect(b.root.textContent).not.toMatch(/on screen/i);
  });
  it('the report describes the shown model', async () => {
    const s = await setup();
    expect(s.render('optimized').inspection.fileSize).toBe(s.copyBuffer.byteLength);
  });
});

describe('destinationForInspection', () => {
  it('a picked profile and a Custom based on one both evaluate that profile; plain Custom does not', () => {
    expect(destinationForInspection({ id: 'amazon' })).toMatchObject({ label: 'Amazon', profile: { id: 'amazon' } });
    expect(destinationForInspection({ id: 'custom', basedOn: 'amazon' })).toMatchObject({ label: 'Custom (based on Amazon)', profile: { id: 'amazon' } });
    expect(destinationForInspection({ id: 'custom' })).toBeNull();
  });
});

describe('context to inspector view mapping for the working preview', () => {
  const show = async (preview: { numbers: { triangles: number; materials: number; textures: number } | null } | null) => {
    const s = await setup();
    const c = buildInspectorContext({ ...(await (async () => {
      const ctx = s.context('original');
      return { state: ctx.state, analysis: ctx.analysis };
    })()), variant: 'original', optimized: null, copy: null, preview, sourceOf: sourceModelFor });
    const inspection = buildInspection({ state: c.state, analysis: c.analysis, budgets: DEFAULT_BUDGETS, source: c.source })!;
    const root = document.createElement('aside');
    document.body.append(root);
    new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() }).update({
      inspection, source: c.source, selected: null, analysis: c.analysis, previewAvailable: false, contextLine: c.contextLine, shown: c.shown,
      shownVersion: c.shownVersion, versionLabel: c.versionLabel, previewNumbers: c.previewNumbers, numbersBeingMeasured: c.numbersBeingMeasured, issuesChecked: c.shown !== 'preview' });
    return { c, root };
  };
  it('a measured preview shows its own numbers, its label, the unchecked-issues note and a disabled export reason', async () => {
    const { c, root } = await show({ numbers: { triangles: 1234, materials: 3, textures: 2 } });
    expect(c.shown).toBe('preview');
    expect(c.exportDisabledReason).not.toBeNull();
    expect(root.textContent).toContain('Work-in-progress preview');
    expect(root.textContent).toContain('1,234');
    expect(root.querySelector('[data-note="issues-unchecked"]')?.textContent).toBe('Issues are checked when the copy is created.');
  });
  it('an unmeasured preview says it is being measured and shows no other version\u2019s numbers', async () => {
    const { c, root } = await show({ numbers: null });
    expect(c.numbersBeingMeasured).toBe(true);
    expect(root.querySelector('[data-note="preview-pending"]')).not.toBeNull();
  });
  it('without a preview the original is shown and the export is not blocked', async () => {
    const { c, root } = await show(null);
    expect(c.shown).toBe('original');
    expect(c.exportDisabledReason).toBeNull();
    expect(root.querySelector('[data-note="issues-unchecked"]')).toBeNull();
  });
});
