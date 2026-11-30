// @vitest-environment jsdom
// Regressions for the 0.4.0 audit, step 3 (UX): P2-06 estimates are visibly estimates; P2-07 the object tree works from
// the keyboard without a prior click; P2-08 the inspector says it describes the original, and the strip never claims a
// preview that is not on screen. Also: partly checked / not applicable are listed separately, and cards name parts and
// materials instead of three technical chips for one defect.
import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { buildCleanTexturedGlb, buildSparseTexturedPartsGlb, buildWideTextureGlb } from '../../scripts/fixtures.mjs';
import { buildSideTableGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { decodePng } from '../../scripts/pngTools.mjs';
import { measureGlb } from '../analysis/measure';
import { sourceModelFor } from '../analysis/sourceFromBuffer';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { CheckResult, Finding } from '../analysis/types';
import type { InspectorState } from '../controller';
import { buildInspection } from '../inspection';
import { DEFAULT_STRIP_OPTIONS, optionsKey } from '../optimize/stripOptions';
import { emptySceneIndex } from '../sceneIndex';
import { DEFAULT_BUDGETS } from '../settings';
import { parsedOf } from '../testUtils';
import { Hierarchy } from './hierarchy';
import { InspectorView, type InspectorContext } from './inspectorView';
import { buildCardModel } from './issueActions';
import { renderOptimizeStrip } from './optimizeStrip';
import { ESTIMATE_LABEL, ESTIMATE_NOTE, NO_PREVIEW_READY, deriveStripModel } from './optimizeStripModel';
import { done, stripState, verification, KEY, kitEstimate } from './stripTestKit';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };
async function context(glb: Uint8Array, over: Partial<InspectorContext> = {}): Promise<InspectorContext> {
  const buffer = toArrayBuffer(glb);
  const source = sourceModelFor(buffer);
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  const scene = new Group();
  const state: InspectorState = { status: 'ready', fileName: 'x.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index: emptySceneIndex() }, buffer };
  const analysis = { status: 'done', measurements } as const;
  return { inspection: buildInspection({ state, analysis, budgets: DEFAULT_BUDGETS, source })!, source, selected: null, analysis, previewAvailable: true, ...over };
}
const noop = () => ({ onCleanup: vi.fn(), onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn() });
const verified = (over = {}) => stripState({ state: done(verification(2000, 1000)), copyKey: optionsKey(DEFAULT_STRIP_OPTIONS, KEY), ...over });

describe('P2-06: estimates are visibly estimates', () => {
  it('before a run the estimate is labelled "Estimated ...", changed values carry "~", and a visible note explains it', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const model = deriveStripModel(stripState({ estimate: kitEstimate(DEFAULT_STRIP_OPTIONS, new Map([[0, 512], [1, 512]])) }));
    expect(model.column.label).toBe(ESTIMATE_LABEL);
    renderOptimizeStrip(root, model, noop());
    const note = root.querySelector('#opt-estimate-note')!;
    expect(note.textContent).toBe(ESTIMATE_NOTE);
    expect(note.classList.contains('sr-only')).toBe(false); // visible, not only for screen readers
    expect(note.textContent).toMatch(/measured when you create/);
    expect(root.querySelector('#opt-estimate')!.getAttribute('aria-describedby')).toBe('opt-estimate-note');
    expect([...root.querySelectorAll('#opt-estimate dt')].map((d) => d.textContent)).toEqual(['Estimated texture data', 'Estimated file size']);
    const cells = [...root.querySelectorAll<HTMLElement>('[data-estimate="true"]')];
    expect(cells.length).toBe(2);
    for (const c of cells) expect(c.textContent!.startsWith('~')).toBe(true);
    // triangles are never guessed: the model row is unchanged and carries no "~"
    expect(model.rows.find((r) => r.id === 'triangles')!.optimized.startsWith('~')).toBe(false);
    expect(root.querySelector('#opt-comparison')).toBeNull(); // no table of guesses
  });
  it('after verification only measured values are shown: no "~", no estimate note', () => {
    const m = deriveStripModel(verified({ variant: 'optimized' }));
    expect(m.column.label).toBe('Optimized');
    expect(m.estimateNote).toBeNull();
    for (const r of m.rows) { expect(r.estimate).toBe(false); expect(r.optimized.startsWith('~')).toBe(false); expect(r.change.startsWith('~')).toBe(false); }
  });
});

describe('P2-07: the object tree works from the keyboard without a click', () => {
  function tree() {
    const host = document.createElement('div');
    document.body.append(host);
    const onSelect = vi.fn();
    const h = new Hierarchy(host, document.createElement('span'), onSelect);
    h.setModel(sourceModelFor(toArrayBuffer(buildSideTableGlb()))!);
    const items = () => [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    const key = (k: string) => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    const label = () => (document.activeElement as HTMLElement).querySelector('.tree-label')!.textContent;
    return { host, onSelect, items, key, label };
  }
  it('Tab to the first row, then ArrowDown/Up/End/Home move focus and Enter/Space select', () => {
    const t = tree();
    t.items()[0]!.focus(); // what Tab from the search box does: the single tabindex=0 row gets focus, no click
    expect(t.label()).toBe('SideTable');
    t.key('ArrowDown');
    expect(t.label()).toBe('TableTop');
    t.key('ArrowDown');
    expect(t.label()).toBe('LowerShelf');
    t.key('ArrowUp');
    expect(t.label()).toBe('TableTop');
    t.key('End');
    expect(t.label()).toBe('Leg_BackRight');
    t.key('Home');
    expect(t.label()).toBe('SideTable');
    t.key('ArrowDown');
    t.key('Enter');
    expect(t.onSelect).toHaveBeenLastCalledWith(1);
    t.key(' ');
    expect(t.onSelect).toHaveBeenCalledTimes(2);
  });
  it('a key on a row works even if focus arrived without a focus event (current row taken from the event target)', () => {
    const t = tree();
    t.items()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(t.label()).toBe('LowerShelf');
  });
});

describe('P2-08: original and copy are never confused', () => {
  it('when a copy exists, every inspector panel says which model it shows; with no copy there is no line', async () => {
    const root = document.createElement('aside');
    document.body.append(root);
    const view = new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
    view.update(await context(buildCleanTexturedGlb(), { contextLine: 'Showing data for: Optimized copy', shown: 'copy' }));
    const notes = [...root.querySelectorAll('[data-context]')];
    expect(notes.length).toBe(3); // Issues, Materials, Textures
    for (const n of notes) expect(n.textContent).toBe('Showing data for: Optimized copy');
    view.update(await context(buildCleanTexturedGlb(), { contextLine: null }));
    expect(root.querySelectorAll('[data-context]')).toHaveLength(0);
  });
  it('without a working 3D view the strip says the copy is verified but not shown, and Download stays available', () => {
    const m = deriveStripModel(verified({ variant: 'optimized', rendering: false }));
    expect(m.status.text).toBe(NO_PREVIEW_READY);
    expect(m.status.text).not.toMatch(/previewing/);
    expect(m.actions.download.enabled).toBe(true);
    expect(deriveStripModel(verified({ variant: 'optimized', rendering: true })).status.text).toBe('Copy ready \u2014 previewing optimized model');
  });
});

describe('coverage is shown in separate lists', () => {
  it('a partial check is listed under "Partly checked" with its reason and keeps its findings; nothing partial is a pass', async () => {
    const root = document.createElement('aside');
    document.body.append(root);
    const view = new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
    const ctx = await context(buildSparseTexturedPartsGlb());
    view.update(ctx);
    const ids = (fold: string) => [...root.querySelectorAll(`[data-fold="${fold}"] li`)].map((li) => li.getAttribute('data-check-id'));
    expect(ids('partial')).toEqual(expect.arrayContaining(['uv-overlap', 'texel-density']));
    expect(root.querySelector('[data-fold="partial"] li[data-check-id="uv-overlap"]')!.textContent).toMatch(/mesh 1 primitive 0/);
    expect(root.querySelector('[data-finding-id^="uv-overlap:"]')).not.toBeNull(); // the readable part's finding is still shown
    expect(ids('passed')).not.toContain('uv-overlap');
    expect(ids('notchecked')).toContain('part-intersection'); // nothing could be tested: not checked, not "not applicable"
    expect(ids('notapplicable')).not.toContain('part-intersection');
  });
  it('a model with one part lists the intersection check under "Not applicable"', async () => {
    const root = document.createElement('aside');
    document.body.append(root);
    const view = new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
    view.update(await context(buildCleanTexturedGlb()));
    expect([...root.querySelectorAll('[data-fold="notapplicable"] li')].map((li) => li.getAttribute('data-check-id'))).toContain('part-intersection');
    expect([...root.querySelectorAll('[data-fold="notchecked"] li')].map((li) => li.getAttribute('data-check-id'))).not.toContain('part-intersection');
  });
});

describe('cards name parts and materials; image and texture ids move to Details', () => {
  it('the texture budget card shows the material as its object and lists image/texture under "Also affects"', async () => {
    const ctx = await context(buildWideTextureGlb());
    const check = ctx.inspection!.checks.find((c) => c.id === 'texture-budget') as CheckResult;
    const f = check.findings[0] as Finding;
    expect(f.targets.map((t) => t.kind)).toEqual(expect.arrayContaining(['image', 'texture', 'material']));
    const card = buildCardModel(f, check);
    expect(card.objects.map((o) => o.target.kind)).toEqual(['material']);
    const also = card.evidence.find((e) => e.key === 'Also affects')!;
    expect(also.value).toMatch(/Image 0/);
    expect(card.actions.map((a) => a.kind)).toEqual(['locate', 'resize-options']); // actions unchanged
  });
});