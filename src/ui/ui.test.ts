// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { buildDefectsDemoGlb, buildCorruptTextureGlb, buildMissingUvGlb } from '../../scripts/fixtures.mjs';
import { buildSideTableGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { decodePng } from '../../scripts/pngTools.mjs';
import { measureGlb } from '../analysis/measure';
import { sourceModelFor } from '../analysis/sourceFromBuffer';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { Target } from '../analysis/types';
import type { InspectorState } from '../controller';
import { NOT_IMPLEMENTED, buildInspection, type AnalysisState, type Inspection } from '../inspection';
import { emptySceneIndex } from '../sceneIndex';
import { DEFAULT_BUDGETS } from '../settings';
import { parsedOf } from '../testUtils';
import { Hierarchy, buildRows, visibleRows } from './hierarchy';
import { InspectorView, formatEvidence, type InspectorContext } from './inspectorView';
import { SelectionStore, selectedNode } from './selection';
import { renderSummary } from './summaryView';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };

async function context(glb: Uint8Array, options: { analysis?: AnalysisState; dropped?: boolean; previewAvailable?: boolean; selected?: Target | null } = {}): Promise<InspectorContext & { inspection: Inspection }> {
  const buffer = toArrayBuffer(glb);
  const source = sourceModelFor(buffer);
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  const scene = new Group();
  const index = { ...emptySceneIndex(), droppedTextures: options.dropped ? [{ material: 1, slot: 'pbrMetallicRoughness.baseColorTexture', texture: 1, property: 'map' }] : [] };
  const state: InspectorState = { status: 'ready', fileName: 'x.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index }, buffer };
  const analysis = options.analysis ?? { status: 'done', measurements };
  const inspection = buildInspection({ state, analysis, budgets: DEFAULT_BUDGETS, source })!;
  return { inspection, source, selected: options.selected ?? null, analysis, previewAvailable: options.previewAvailable ?? true };
}

function mount(callbacks = { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() }) {
  const root = document.createElement('aside');
  document.body.append(root);
  return { root, view: new InspectorView(root, callbacks), callbacks };
}

describe('hierarchy rows', () => {
  it('lists nodes depth-first with authored names and nested counts', () => {
    const rows = buildRows(sourceModelFor(toArrayBuffer(buildSideTableGlb()))!);
    expect(rows.map((r) => [r.label, r.depth])).toEqual([['SideTable', 0], ['TableTop', 1], ['LowerShelf', 1], ['Legs', 1], ['Leg_FrontLeft', 2], ['Leg_FrontRight', 2], ['Leg_BackLeft', 2], ['Leg_BackRight', 2]]);
    expect(rows[0]).toMatchObject({ descendantCount: 7, hasMesh: false });
    expect(rows[1]).toMatchObject({ hasMesh: true, descendantCount: 0 });
  });

  it('search keeps matches with their ancestors; collapsing hides descendants', () => {
    const rows = buildRows(sourceModelFor(toArrayBuffer(buildSideTableGlb()))!);
    expect(visibleRows(rows, 'front', new Set()).map((r) => r.label)).toEqual(['SideTable', 'Legs', 'Leg_FrontLeft', 'Leg_FrontRight']);
    expect(visibleRows(rows, 'nothing matches', new Set())).toEqual([]);
    expect(visibleRows(rows, '', new Set([3])).map((r) => r.label)).toEqual(['SideTable', 'TableTop', 'LowerShelf', 'Legs']);
  });
});

describe('Hierarchy view', () => {
  it('renders an accessible tree, selects on click and Enter, and moves with arrow keys', () => {
    const tree = document.createElement('div');
    const count = document.createElement('span');
    const onSelect = vi.fn();
    const h = new Hierarchy(tree, count, onSelect);
    h.setModel(sourceModelFor(toArrayBuffer(buildSideTableGlb())));
    expect(count.textContent).toBe('8 objects');
    const items = () => Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(items().every((i) => i.hasAttribute('aria-level'))).toBe(true);
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1); // roving tabindex
    items()[1]!.click();
    expect(onSelect).toHaveBeenLastCalledWith(1);
    items()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement === null || items().some((i) => i.tabIndex === 0)).toBe(true);
    const focused = items().find((i) => i.tabIndex === 0)!;
    expect(focused.dataset.node).toBe('2');
    focused.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onSelect).toHaveBeenLastCalledWith(2);
    h.setSelected(2);
    expect(tree.querySelector('[aria-selected="true"]')!.getAttribute('data-node')).toBe('2');
  });

  it('shows a message when nothing matches or no file is open', () => {
    const tree = document.createElement('div');
    const h = new Hierarchy(tree, document.createElement('span'), vi.fn());
    h.setModel(null);
    expect(tree.textContent).toMatch(/Open a GLB/);
    h.setModel(sourceModelFor(toArrayBuffer(buildSideTableGlb())));
    h.setFilter('zzz');
    expect(tree.textContent).toMatch(/No objects match/);
  });
});

describe('summary strip', () => {
  it('derives every number from the inspection and pluralises labels', async () => {
    const c = await context(buildMissingUvGlb());
    const root = document.createElement('div');
    renderSummary(root, c.inspection, c.analysis);
    const stat = (k: string) => root.querySelector(`[data-stat="${k}"]`)!.textContent;
    expect(stat('errors')).toBe('1Error');
    expect(stat('warnings')).toBe('0Warnings');
    expect(stat('notChecked')).toBe(`${c.inspection.summary.notChecked}Not checked`);
    expect(NOT_IMPLEMENTED).toEqual([]);
    expect(Number(root.querySelector('[data-stat="passed"] strong')!.textContent)).toBe(c.inspection.summary.passed);
    expect(root.textContent).toMatch(/1 errors, 0 warnings/); // screen-reader sentence
  });

  it('shows nothing invented without a file, and a progress chip while the analysis runs', async () => {
    const root = document.createElement('div');
    renderSummary(root, null, { status: 'idle' });
    expect(root.querySelector('[data-stat]')).toBeNull();
    const c = await context(buildMissingUvGlb(), { analysis: { status: 'running', stage: 'Geometry', fraction: 0.4 } });
    renderSummary(root, c.inspection, c.analysis);
    expect(root.querySelector('[data-stat="pending"]')!.textContent).toMatch(/Analysing… 40%/);
  });
});

describe('InspectorView: issues', () => {
  it('shows errors first, every card collapsed behind a Details toggle, passed checks collapsed, and not-checked reasons', async () => {
    const { root, view } = mount();
    view.update(await context(buildDefectsDemoGlb(), { dropped: true }));
    const groups = Array.from(root.querySelectorAll<HTMLElement>('.group')).map((g) => g.dataset.group);
    expect(groups).toEqual(['error', 'warning', 'review']); // the surface checks add review items (stacked UVs, texel density)
    const toggleOf = (id: string) => root.querySelector<HTMLButtonElement>(`[data-finding-id="${id}"] .finding__toggle`)!;
    const errorId = 'uv-missing:mesh=0:prim=0:set=0';
    expect(toggleOf(errorId).getAttribute('aria-expanded')).toBe('false'); // no card is expanded by default, errors included
    expect(toggleOf('texture-budget:image=2').getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector(`[data-finding-id="${errorId}"] .finding__head`)!.tagName).not.toBe('BUTTON'); // header is not a button
    const toggle = toggleOf(errorId);
    const body = root.querySelector<HTMLElement>(`[id="${toggle.getAttribute('aria-controls')}"]`)!;
    expect(body.hidden).toBe(true);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(body.hidden).toBe(false);
    expect((root.querySelector('[data-fold="passed"]') as HTMLDetailsElement).open).toBe(false);
    const notChecked = Array.from(root.querySelectorAll('[data-fold="notchecked"] li')).map((li) => li.getAttribute('data-check-id'));
    const inspection = (await context(buildDefectsDemoGlb(), { dropped: true })).inspection;
    // partly checked and not-applicable items have their own lists; "Not checked" holds the rest
    expect(notChecked).toEqual(inspection.checks.filter((c) => c.status === 'not-checked' && c.coverage !== 'partial' && c.coverage !== 'not-applicable').map((c) => c.id));
    const partly = Array.from(root.querySelectorAll('[data-fold="partial"] li')).map((li) => li.getAttribute('data-check-id'));
    expect(partly).toEqual(inspection.checks.filter((c) => c.coverage === 'partial').map((c) => c.id));
    const na = Array.from(root.querySelectorAll('[data-fold="notapplicable"] li')).map((li) => li.getAttribute('data-check-id'));
    expect(na).toEqual(inspection.checks.filter((c) => c.coverage === 'not-applicable').map((c) => c.id));
    expect(notChecked.length + partly.length + na.length).toBeGreaterThan(0);
    for (const li of root.querySelectorAll('[data-fold="notchecked"] li, [data-fold="partial"] li, [data-fold="notapplicable"] li')) expect(li.textContent!.length).toBeGreaterThan(20); // each with its reason
  });

  it('every card names what is affected, gives evidence and a recommended action', async () => {
    const { root, view } = mount();
    view.update(await context(buildMissingUvGlb()));
    const card = root.querySelector('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"]')!;
    expect(card.querySelector('.finding__summary')!.textContent).toMatch(/TEXCOORD_0/);
    const labels = Array.from(card.querySelectorAll('.chip')).map((c) => c.textContent);
    // the part and the material are the Object chips; the texture of the same defect is named in Details ("Also affects")
    expect(labels).toEqual(['Node 0 \u201cSeatCushion\u201d \u00b7 primitive 0', 'Material 0 \u201cUpholstery\u201d']);
    expect(card.querySelector('.finding__body')!.textContent).toMatch(/Also affects\s*Texture 0/);
    expect(card.textContent).toMatch(/Recommended action/i);
    expect(card.textContent).toMatch(/Missing attribute\s*TEXCOORD_0/);
  });

  it('"Locate object" selects the first affected object and asks to frame it; chips select without framing', async () => {
    const { root, view, callbacks } = mount();
    view.update(await context(buildMissingUvGlb()));
    root.querySelector<HTMLButtonElement>('[data-act="locate"]')!.click();
    expect(callbacks.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'primitive', node: 0, mesh: 0, primitive: 0 }), true);
    root.querySelector<HTMLButtonElement>('.chip[data-target^="material"]')!.click();
    expect(callbacks.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'material', material: 0 }), false);
  });

  it('without a preview, locating is disabled with an explanation', async () => {
    const { root, view } = mount();
    view.update(await context(buildMissingUvGlb(), { previewAvailable: false }));
    const locate = root.querySelector<HTMLButtonElement>('[data-act="locate"]')!;
    expect(locate.disabled).toBe(true);
    expect(locate.title).toMatch(/No 3D preview/);
  });

  it('marks the selected target and its related findings', async () => {
    const { root, view } = mount();
    const selected: Target = { kind: 'material', material: 0, label: 'Material 0' };
    view.update(await context(buildMissingUvGlb(), { selected }));
    expect(root.querySelector('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"]')!.classList.contains('finding--related')).toBe(true);
    expect(root.querySelector('.chip[data-target="material:0"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('progress ticks do not rebuild the lists, so open cards and scroll positions survive', async () => {
    const { root, view } = mount();
    const c = await context(buildMissingUvGlb());
    view.update(c);
    const card = root.querySelector('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"]')!;
    view.setProgress({ status: 'running', stage: 'Textures', fraction: 0.65 });
    expect(root.querySelector('.analysis')!.textContent).toMatch(/Analysing: Textures.*65%/);
    expect(root.querySelector('progress')!.getAttribute('value')).toBe('65');
    expect(root.contains(card)).toBe(true);
    view.setProgress({ status: 'done', measurements: { outcomes: {}, metrics: null, validator: null, limitations: [], durationMs: 0 } });
    expect((root.querySelector('.analysis') as HTMLElement).hidden).toBe(true);
  });

  it('offers cancellation while running, and explains a cancelled or failed analysis', async () => {
    const { root, view, callbacks } = mount();
    view.setProgress({ status: 'running', stage: 'Geometry', fraction: 0.1 });
    root.querySelector<HTMLButtonElement>('#cancel-analysis')!.click();
    expect(callbacks.onCancelAnalysis).toHaveBeenCalledTimes(1);
    view.setProgress({ status: 'cancelled' });
    expect(root.querySelector('.analysis')!.textContent).toMatch(/cancelled.*Not checked/i);
    view.setProgress({ status: 'failed', message: 'worker crashed' });
    expect(root.querySelector('.analysis')!.textContent).toMatch(/worker crashed/);
  });

  it('a clean result is described cautiously, never as "all good"', async () => {
    const { root, view } = mount();
    view.update(await context(buildSideTableGlb()));
    expect(root.querySelector('.note--calm')!.textContent).toMatch(/does not show that the model looks right/);
    expect(root.querySelector('.disclaimer')!.textContent).toMatch(/do not show that a model looks correct, is AR-compatible/);
  });

  it('tabs switch with the arrow keys and carry counts', async () => {
    const { root, view } = mount();
    view.update(await context(buildDefectsDemoGlb()));
    const tabs = root.querySelector('[role="tablist"]')!;
    const s = (await context(buildDefectsDemoGlb())).inspection.summary;
    expect(root.querySelector('#tab-issues .count')!.textContent).toBe(String(s.errors + s.warnings + s.review));
    expect(s.errors + s.warnings).toBe(3);
    expect(root.querySelector('#tab-materials .count')!.textContent).toBe('4');
    expect(root.querySelector('#tab-textures .count')!.textContent).toBe('3');
    tabs.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(root.querySelector('#tab-materials')!.getAttribute('aria-selected')).toBe('true');
    expect((root.querySelector('#panel-materials') as HTMLElement).hidden).toBe(false);
    expect((root.querySelector('#panel-issues') as HTMLElement).hidden).toBe(true);
  });
});

describe('InspectorView: materials and textures', () => {
  it('lists materials with measured primitive and triangle counts and selects them', async () => {
    const { root, view, callbacks } = mount();
    view.update(await context(buildDefectsDemoGlb()));
    const rows = root.querySelectorAll('#panel-materials [data-material]');
    expect(rows).toHaveLength(4);
    expect(rows[0]!.textContent).toMatch(/Upholstery.*1 texture slot.*1 primitive.*12 triangles/);
    (rows[2] as HTMLButtonElement).click();
    expect(callbacks.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'material', material: 2 }), false);
  });

  it('lists textures with real sizes, encoded bytes and a decode status', async () => {
    const { root, view } = mount();
    view.update(await context(buildDefectsDemoGlb(), { dropped: true }));
    const text = (i: number) => root.querySelector(`#panel-textures [data-image="${i}"]`)!.textContent!;
    expect(text(0)).toMatch(/32 × 32 px.*image\/png.*Decodes/);
    expect(text(1)).toMatch(/Cannot decode/);
    expect(text(2)).toMatch(/2560 × 256 px/);
    expect(root.querySelector('#panel-textures [data-image="1"] .badge--error')).not.toBeNull();
  });

  it('before the analysis finishes, sizes say "measuring…" rather than inventing values', async () => {
    const { root, view } = mount();
    view.update(await context(buildCorruptTextureGlb(), { analysis: { status: 'running', stage: 'x', fraction: 0.1 } }));
    expect(root.querySelector('#panel-textures')!.textContent).toMatch(/measuring…/);
    expect(root.querySelector('#panel-materials')!.textContent).toMatch(/measuring…/);
  });
});

describe('helpers', () => {
  it('formatEvidence is compact and safe', () => {
    expect(formatEvidence(null)).toBe('–');
    expect(formatEvidence(12345)).toBe('12,345');
    expect(formatEvidence(0.123456789)).toBe('0.123457');
    expect(formatEvidence([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe('1, 2, 3, 4, 5, 6, 7, 8 (+2 more)');
    expect(formatEvidence('x'.repeat(300))).toHaveLength(221);
  });

  it('SelectionStore notifies only on real changes', () => {
    const store = new SelectionStore();
    const seen = vi.fn();
    store.subscribe(seen);
    const t: Target = { kind: 'node', node: 3, label: 'Node 3' };
    store.set(t); store.set({ ...t }); store.set(null); store.set(null);
    expect(seen).toHaveBeenCalledTimes(2);
    expect(selectedNode({ kind: 'primitive', node: 4, mesh: 0, primitive: 0, label: '' })).toBe(4);
    expect(selectedNode({ kind: 'material', material: 1, label: '' })).toBeNull();
  });
});