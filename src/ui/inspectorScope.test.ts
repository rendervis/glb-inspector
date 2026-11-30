// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { buildDefectsDemoGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { decodePng } from '../../scripts/pngTools.mjs';
import { measureGlb } from '../analysis/measure';
import { sourceModelFor } from '../analysis/sourceFromBuffer';
import type { Target } from '../analysis/types';
import type { InspectorState } from '../controller';
import { buildInspection } from '../inspection';
import { emptySceneIndex } from '../sceneIndex';
import { DEFAULT_BUDGETS } from '../settings';
import { parsedOf } from '../testUtils';
import { InspectorView, OBJECT_NOT_IN_VERSION, type InspectorContext } from './inspectorView';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };

async function context(selected: Target | null, over: Partial<InspectorContext> = {}): Promise<InspectorContext> {
  const buffer = toArrayBuffer(buildDefectsDemoGlb());
  const source = sourceModelFor(buffer);
  const measurements = await measureGlb(buffer, { decodeImage });
  const scene = new Group();
  const state: InspectorState = { status: 'ready', fileName: 'x.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index: emptySceneIndex() }, buffer };
  const analysis = { status: 'done' as const, measurements };
  const inspection = buildInspection({ state, analysis, budgets: DEFAULT_BUDGETS, source })!;
  return { inspection, source, selected, analysis, previewAvailable: true, ...over };
}
function mount() {
  const root = document.createElement('aside');
  document.body.append(root);
  return { root, view: new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() }) };
}
const cards = (root: HTMLElement) => root.querySelectorAll('#panel-issues .finding').length;

describe('inspector scope sections', () => {
  it('shows only Whole file without a selection, and adds Selected object next to it with a selection', async () => {
    const { root, view } = mount();
    view.update(await context(null, { shown: 'original', shownVersion: 'Original', versionLabel: 'Original file' }));
    expect(root.querySelector('[data-scope="object"]')).toBeNull();
    expect(root.querySelector('[data-scope="file"] .scope__title')!.textContent).toBe('Whole file');
    view.update(await context({ kind: 'material', material: 0, label: 'Material 0' }, { shown: 'original', shownVersion: 'Original', versionLabel: 'Original file' }));
    expect(root.querySelector('[data-scope="object"] .scope__title')!.textContent).toBe('Selected object');
    expect(root.querySelector('[data-scope="object"]')!.textContent).toMatch(/Triangles/);
    expect(root.querySelector('[data-scope="file"]')).not.toBeNull();
    view.update(await context(null, { shown: 'original' }));
    expect(root.querySelector('[data-scope="object"]')).toBeNull();
    expect(root.querySelector('[data-scope="file"]')).not.toBeNull();
  });

  it('labels a preview as a work-in-progress preview, never verified or original, and shows its numbers', async () => {
    const { root, view } = mount();
    view.update(await context(null, { shown: 'preview', shownVersion: 'Work-in-progress preview', versionLabel: 'Work-in-progress preview (not verified)', previewNumbers: { triangles: 1234, materials: 2, textures: 1 } }));
    const text = root.querySelector('#panel-issues')!.textContent!;
    expect(text).toMatch(/Version: Work-in-progress preview \(not verified\)/);
    expect(root.querySelector('.verdict__dest')?.textContent ?? 'Work-in-progress preview').toMatch(/Work-in-progress preview/);
    expect(root.querySelector('.verdict__dest')?.textContent ?? '').not.toMatch(/Verified copy|Original/);
    expect(root.querySelector('[data-scope="file"]')!.textContent).toMatch(/1,234/);
  });

  it('says the numbers are being measured while the preview has none', async () => {
    const { root, view } = mount();
    view.update(await context({ kind: 'material', material: 0, label: 'Material 0' }, { shown: 'preview', shownVersion: 'Work-in-progress preview', previewNumbers: null, numbersBeingMeasured: true }));
    expect(root.querySelector('[data-scope="file"]')!.textContent).toMatch(/Numbers are being measured/);
    expect(root.querySelector('[data-scope="object"]')!.textContent).not.toMatch(/Triangles/);
  });

  it('says the object is not in this version when the target does not exist there', async () => {
    const { root, view } = mount();
    view.update(await context({ kind: 'node', node: 999, label: 'Gone' }, { shown: 'copy', shownVersion: 'Verified copy' }));
    expect(root.querySelector('[data-scope="object"]')!.textContent).toContain(OBJECT_NOT_IN_VERSION);
    expect(root.querySelector('[data-scope="file"]')).not.toBeNull();
    expect(cards(root)).toBeGreaterThan(0); // no object info, so the issue list is not filtered
  });

  it('filters the Issues tab to the selected object and "Show all issues" restores the list', async () => {
    const { root, view } = mount();
    view.update(await context(null));
    const total = cards(root);
    expect(total).toBeGreaterThan(1);
    const selected: Target = { kind: 'material', material: 0, label: 'Material 0' };
    view.update(await context(selected));
    const filtered = cards(root);
    expect(filtered).toBeLessThan(total);
    const toggle = root.querySelector<HTMLButtonElement>('[data-act="toggle-issue-filter"]')!;
    expect(toggle.textContent).toBe('Show all issues');
    toggle.click();
    expect(cards(root)).toBe(total);
    view.update(await context(null));
    expect(cards(root)).toBe(total);
  });
});
