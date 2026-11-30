import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import { buildInspectorContext, CONTEXT_COPY, CONTEXT_ORIGINAL, CONTEXT_PREVIEW, PREVIEW_EXPORT_BLOCKED } from './inspectionContext';
import type { CurrentCopy } from './inspectionContext';
import type { InspectorState, OptimizedPreview } from './controller';
import { emptySceneIndex } from './sceneIndex';
import { parsedOf } from './testUtils';

const buffer = new ArrayBuffer(8);
const scene = new Group();
const model = { ...parsedOf(scene), index: emptySceneIndex() };
const state: InspectorState = { status: 'ready', fileName: 'a.glb', fileSize: 8, scene, model, buffer };
const optimized: OptimizedPreview = { fileName: 'a-optimized.glb', fileSize: 8, scene: new Group(), model, buffer: new ArrayBuffer(8) };
const copy: CurrentCopy = { measurements: null, output: new Uint8Array(8) };
const build = (over: Partial<Parameters<typeof buildInspectorContext>[0]> = {}) =>
  buildInspectorContext({ state, analysis: { status: 'idle' } as never, variant: 'original', optimized: null, copy: null, sourceOf: () => null, ...over });

describe('shown-version context has three states', () => {
  it('Original file', () => {
    const c = build();
    expect(c).toMatchObject({ shown: 'original', shownVersion: 'Original', versionLabel: 'Original file', exportDisabledReason: null });
    expect(build({ optimized, copy }).contextLine).toBe(CONTEXT_ORIGINAL);
  });
  it('Verified copy', () => {
    const c = build({ variant: 'optimized', optimized, copy });
    expect(c).toMatchObject({ shown: 'copy', shownVersion: 'Verified copy', versionLabel: 'Verified copy', contextLine: CONTEXT_COPY, exportDisabledReason: null });
  });
  it('Work-in-progress preview carries its own numbers, is never verified and cannot be exported', () => {
    const numbers = { triangles: 120, materials: 2, textures: 1, issues: 3 };
    const c = build({ preview: { numbers } });
    expect(c).toMatchObject({ shown: 'preview', shownVersion: 'Work-in-progress preview', contextLine: CONTEXT_PREVIEW, previewNumbers: numbers, numbersBeingMeasured: false, exportDisabledReason: PREVIEW_EXPORT_BLOCKED });
    expect(c.versionLabel).toBe('Work-in-progress preview (not verified)');
    expect(c.versionLabel).not.toMatch(/^Verified/);
    expect(c.contextLine).toContain('not verified');
  });
  it('preview wins over a verified copy and null numbers mean being measured', () => {
    const c = build({ variant: 'optimized', optimized, copy, preview: { numbers: null } });
    expect(c).toMatchObject({ shown: 'preview', previewNumbers: null, numbersBeingMeasured: true });
  });
});
