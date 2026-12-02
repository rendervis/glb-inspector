// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BufferAttribute, BufferGeometry, Group, Mesh } from 'three';
import type { OptimizedPreview, PreviewVariant } from '../controller';
import type { Previewer, PreviewerCallbacks } from '../optimize/simplifyPreview';
import { createPreviewer } from '../optimize/simplifyPreview';
import type { SimplifyLoad, SimplifyReply, SimplifyRequest } from '../optimize/simplifyProtocol';
import type { WorkerPort } from '../optimize/protocol';
import { EDIT_ABOVE_LIMIT, EDIT_DOWNLOAD_WHY, EDIT_NEEDS_3D, EDIT_PREVIEW_LABEL, createEditMode, createEditorDock, headerSummaryText, patchEditPanel, readoutText, renderEditPanel, renderEditorPanel, viewerLabelText, UV_AUTO_MATCH_NONE, type EditModeDeps, type UvCommit } from './editDetail';
import { EDIT_NO_NORMAL_REPAIR, createUvEditState, uvSetScale, type AutoMatchResult, LABEL_ADJUST_UV, LABEL_APPLY, LABEL_DISCARD, LABEL_REDUCE_TRIANGLES, type EditViewState, type SelectionInfo } from './editDetailModel';
import type { ViewMode } from '../viewport/diagnosticViews';
import { IDENTITY_UV, type UvTransform } from '../optimize/uvEdit';
import type { UvPreview } from '../optimize/uvPreview';
import type { UvTargetFacts } from '../optimize/uvFacts';
import { deriveStripModel } from './optimizeStripModel';
import { stripState } from './stripTestKit';

const ORIGINAL = new ArrayBuffer(16);
const tri = (n: number) => Uint32Array.from({ length: n * 3 }, (_, i) => i % 4);

/** A controller that parses nothing: each attach builds a scene of real Three.js meshes (mesh 0 and mesh 1, one primitive each). */
function fakeController() {
  let optimized: OptimizedPreview | null = null;
  let variant: PreviewVariant = 'original';
  const listeners = new Set<(v: PreviewVariant, o: OptimizedPreview | null) => void>();
  const emit = () => listeners.forEach((l) => l(variant, optimized));
  const attached: Array<{ name: string; buffer: ArrayBuffer }> = [];
  const geometries: BufferGeometry[][] = [];
  const clearOptimized = vi.fn(() => { if (!optimized) return; optimized = null; variant = 'original'; emit(); });
  const controller = {
    getState: () => ({ status: 'ready', fileName: 'chair.glb', fileSize: 16, buffer: ORIGINAL }) as never,
    shownSource: () => (variant === 'optimized' && optimized ? { kind: 'copy' as const, variant, bytes: optimized.buffer, fileName: optimized.fileName, fileSize: optimized.fileSize } : { kind: 'original' as const, variant: 'original' as const, bytes: ORIGINAL, fileName: 'chair.glb', fileSize: 16 }),
    getOptimized: () => optimized,
    getVariant: () => variant,
    setVariant: (v: PreviewVariant) => { if (v === 'optimized' && !optimized) return; variant = v; emit(); },
    attachOptimized: vi.fn(async (buffer: ArrayBuffer, name: string) => {
      clearOptimized();
      const scene = new Group();
      const gs = [0, 1].map((m) => { const g = new BufferGeometry(); g.setAttribute('position', new BufferAttribute(new Float32Array(12), 3)); g.setIndex(new BufferAttribute(tri(m === 0 ? 10 : 20), 1)); scene.add(new Mesh(g)); return g; });
      geometries.push(gs);
      const primitives = scene.children.map((object, mesh) => ({ object, node: mesh, mesh, primitive: 0, material: null }));
      attached.push({ name, buffer });
      optimized = { fileName: name, fileSize: buffer.byteLength, scene, buffer, model: { scene, index: { nodeObjects: new Map(), primitives, droppedTextures: [] }, loaderErrors: [] } };
      emit();
      return optimized;
    }),
    clearOptimized,
    subscribePreview: (l: (v: PreviewVariant, o: OptimizedPreview | null) => void) => { listeners.add(l); return () => listeners.delete(l); },
  };
  return { controller, attached, geometries };
}

const LOAD: SimplifyLoad = {
  type: 'load', fixedTriangles: 0,
  meshes: [
    { mesh: 0, worldScale: 1, drawCount: 1, primitives: [{ prim: 0, positions: new Float32Array(12), indices: tri(10) }] },
    { mesh: 1, worldScale: 1, drawCount: 1, primitives: [{ prim: 0, positions: new Float32Array(12), indices: tri(20) }] },
  ],
};

function fakePreviewer() {
  const calls: Array<{ kind: string; args?: unknown[] }> = [];
  let callbacks!: PreviewerCallbacks;
  const previewer: Previewer = {
    load: (l) => calls.push({ kind: 'load', args: [l] }),
    request: (t, r) => calls.push({ kind: 'request', args: [t, r] }),
    cancel: () => calls.push({ kind: 'cancel' }),
    dispose: () => calls.push({ kind: 'dispose' }),
  };
  return { previewer, calls, callbacks: () => callbacks, make: (cb: PreviewerCallbacks) => { callbacks = cb; return previewer; } };
}

function setup(over: Omit<Partial<EditModeDeps>, 'applied'> & { selected?: { mesh: number; label: string } | null; applied?: Map<number, number> } = {}) {
  const c = fakeController();
  const p = fakePreviewer();
  const commit = vi.fn();
  const toast = vi.fn();
  const changed = vi.fn();
  let selected = over.selected ?? null;
  const { applied, selected: _s, ...deps } = over;
  const edit = createEditMode({
    controller: c.controller, makePreviewer: p.make, extract: () => ({ ok: true, load: structuredClone(LOAD) }), selectedPart: () => selected, limitMm: () => 1,
    applied: () => applied ?? new Map(), commit, changed, toast, ...deps,
  });
  return { ...c, ...p, edit, commit, toast, changed, select: (s: typeof selected) => { selected = s; } };
}
const result = (meshes: Array<{ mesh: number; indices: Uint32Array }>, maxM = 0.0005): Extract<SimplifyReply, { type: 'preview-result' }> => ({
  type: 'preview-result', id: 1, meshes: meshes.map((m) => ({ mesh: m.mesh, primitives: [{ prim: 0, indices: m.indices }] })), triangles: { before: 30, after: 0 }, deviationM: { max: maxM, p99: maxM }, ms: 1,
});

afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

describe('entering Edit mode', () => {
  it('attaches the ORIGINAL bytes as an unverified working preview, shows it, and Download says why it is off', async () => {
    const t = setup();
    await t.edit.enter();
    expect(t.attached).toEqual([{ name: 'chair.glb (edit preview)', buffer: ORIGINAL }]);
    expect(t.controller.getVariant()).toBe('optimized');
    expect(t.calls.map((c) => c.kind)).toEqual(['load']);
    const view = t.edit.view();
    expect(view).toMatchObject({ phase: 'active', trianglesBefore: 30, trianglesAfter: 30, ratio: 1 });
    const model = deriveStripModel(stripState({ edit: view }));
    expect(model.actions.download).toEqual({ enabled: false, why: EDIT_DOWNLOAD_WHY });
    expect(model.actions.edit.active).toBe(true);
    expect(viewerLabelText(true, true)).toBe(EDIT_PREVIEW_LABEL);
  });

  it('is refused with the reason when the model is too large, and attaches nothing', async () => {
    const t = setup({ extract: () => ({ ok: false, reason: 'Too many triangles.' }) });
    await t.edit.enter();
    expect(t.toast).toHaveBeenCalledWith('Too many triangles.');
    expect(t.attached).toEqual([]);
    expect(t.edit.isOpen()).toBe(false);
  });

  it('is disabled without a 3D view, with the reason', () => {
    const a = deriveStripModel(stripState({ rendering: false })).actions.edit;
    expect(a).toMatchObject({ enabled: false, why: EDIT_NEEDS_3D });
    expect(deriveStripModel(stripState({ rendering: true })).actions.edit.enabled).toBe(true);
  });
});

describe('the slider and the live preview', () => {
  it('requests the whole model, then calls setIndex on the mapped geometry when the result arrives', async () => {
    const t = setup();
    await t.edit.enter();
    const [g0, g1] = t.geometries[0]!;
    const original0 = g0!.getIndex();
    const spy = vi.spyOn(g0!, 'setIndex');
    t.edit.setRatio(0.3);
    expect(t.calls.at(-1)).toEqual({ kind: 'request', args: [{ kind: 'model' }, 0.3] });
    const a = tri(3), b = tri(6);
    t.callbacks().onResult(result([{ mesh: 0, indices: a }, { mesh: 1, indices: b }], 0.0004));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(g0!.getIndex()!.array).toBe(a);
    expect(g1!.getIndex()!.array).toBe(b);
    expect(g0!.boundingSphere).not.toBeNull();
    expect(original0!.count).toBe(30);
    expect(t.edit.view()).toMatchObject({ trianglesBefore: 30, trianglesAfter: 9, deviationMm: 0.4 });
  });

  it('sends the selected part as the target and keeps the other part\'s ratio (ratios accumulate)', async () => {
    const t = setup({ selected: { mesh: 1, label: 'Seat' } });
    await t.edit.enter();
    expect(t.edit.view()).toMatchObject({ partName: 'Seat', partWhy: null });
    t.select(null); t.edit.selectionChanged(); // a selected part is the target at once, so clear it to edit the whole model
    t.edit.setRatio(0.5); // whole model
    t.callbacks().onResult(result([{ mesh: 0, indices: tri(5) }, { mesh: 1, indices: tri(10) }]));
    t.select({ mesh: 1, label: 'Seat' }); t.edit.selectionChanged();
    expect(t.edit.view()).toMatchObject({ target: 'mesh', ratio: 0.5 }); // the whole-model edit set this part too
    t.edit.setRatio(0.25);
    expect(t.calls.at(-1)).toEqual({ kind: 'request', args: [{ kind: 'mesh', mesh: 1 }, 0.25] });
    t.callbacks().onResult(result([{ mesh: 1, indices: tri(5) }]));
    expect(t.geometries[0]![0]!.getIndex()!.count).toBe(15); // mesh 0 keeps its whole-model result
    expect(t.edit.view().trianglesAfter).toBe(10);
    t.edit.apply();
    expect(t.commit).toHaveBeenCalledWith(new Map([[0, 0.5], [1, 0.25]]));
  });

  it('a selection change during a drag leaves the new part unchanged, and the old part asks for its preview again when selected again', async () => {
    const t = setup({ selected: { mesh: 1, label: 'Seat' } });
    await t.edit.enter();
    t.edit.setRatio(0.25); // Seat, request pending
    t.select({ mesh: 0, label: 'Leg' }); t.edit.selectionChanged();
    expect(t.edit.view().trianglesAfter).toBe(30); // nothing was applied to the Leg
    t.select({ mesh: 1, label: 'Seat' }); t.edit.selectionChanged();
    expect(t.calls.at(-1)).toEqual({ kind: 'request', args: [{ kind: 'mesh', mesh: 1 }, 0.25] });
  });

  it('part target: the readout names the part\'s own triangles and the whole file separately, and only that part changes', async () => {
    const t = setup({ selected: { mesh: 1, label: 'Seat' } });
    await t.edit.enter();
    t.edit.setRatio(0.25);
    t.callbacks().onResult(result([{ mesh: 1, indices: tri(5) }]));
    const v = t.edit.view();
    expect(v.part).toEqual({ name: 'Seat', before: 20, after: 5, cannotReduce: false });
    expect(readoutText(v)).toBe('Seat: 20 \u2192 5 triangles \u00b7 Whole file: 30 \u2192 15 \u00b7 Largest shape change 0.50 mm (limit 1.00 mm)');
    expect(t.geometries[0]![0]!.getIndex()!.count).toBe(30); // mesh 0 untouched
    expect(t.geometries[0]![1]!.getIndex()!.count).toBe(15);
  });

  it('part target: a part that cannot be reduced says so instead of showing "A \u2192 A"', async () => {
    const t = setup({ selected: { mesh: 0, label: 'Top' } });
    await t.edit.enter();
    t.edit.setRatio(0.25);
    expect(t.edit.view().part!.cannotReduce).toBe(false); // still waiting
    t.callbacks().onResult(result([{ mesh: 0, indices: tri(10) }]));
    const v = t.edit.view();
    expect(v.part).toMatchObject({ before: 10, after: 10, cannotReduce: true });
    expect(readoutText(v)).toMatch(/^This part has 10 triangles; it cannot be reduced further within the limit\./);
  });

  it('puts the original geometry back at 100 % without asking the worker', async () => {
    const t = setup();
    await t.edit.enter();
    const g = t.geometries[0]![0]!;
    const original = g.getIndex();
    t.edit.setRatio(0.4);
    t.callbacks().onResult(result([{ mesh: 0, indices: tri(2) }, { mesh: 1, indices: tri(2) }]));
    t.edit.setRatio(1);
    expect(g.getIndex()).toBe(original);
    expect(t.calls.filter((c) => c.kind === 'request')).toHaveLength(1);
    expect(t.edit.view().trianglesAfter).toBe(30);
  });

  it('disables "Selected part" without a mesh selection, with the reason', async () => {
    const t = setup({ selected: null });
    await t.edit.enter();
    const panel = renderEditPanel(t.edit.view(), {});
    const radio = panel.querySelector<HTMLInputElement>('#edit-target-mesh')!;
    expect(radio.disabled).toBe(true);
    expect(radio.title).toMatch(/Select a part/);
    t.edit.setTarget('mesh');
    expect(t.edit.view().target).toBe('model');
  });

  it('shows the readout and the above-limit warning', async () => {
    const t = setup();
    await t.edit.enter();
    t.edit.setRatio(0.2);
    t.callbacks().onResult(result([{ mesh: 0, indices: tri(2) }, { mesh: 1, indices: tri(4) }], 0.002));
    const v = t.edit.view();
    expect(readoutText(v)).toBe('Triangles: 30 \u2192 6 \u00b7 Largest shape change 2.00 mm (limit 1.00 mm)');
    const panel = renderEditPanel(v, {});
    expect(panel.querySelector('#edit-warn')!.textContent).toBe(EDIT_ABOVE_LIMIT);
    expect(panel.querySelector('#edit-readout')!.textContent).toBe(readoutText(v));
    t.edit.setRatio(1);
    patchEditPanel(panel, t.edit.view());
    expect((panel.querySelector('#edit-warn') as HTMLElement).hidden).toBe(true);
  });

  it('keeps the last good preview and shows the error when an update fails', async () => {
    const t = setup();
    await t.edit.enter();
    t.edit.setRatio(0.5);
    t.callbacks().onError!('boom');
    expect(t.edit.view().error).toMatch(/boom/);
    expect(t.edit.view().phase).toBe('active');
  });
});

describe('leaving Edit mode', () => {
  it('Discard restores the indices and the previous verified copy', async () => {
    const t = setup();
    const prevBytes = new ArrayBuffer(32);
    await t.controller.attachOptimized(prevBytes, 'chair-optimized.glb');
    t.controller.setVariant('optimized');
    await t.edit.enter();
    const g = t.geometries[1]![0]!;
    const original = g.getIndex();
    t.edit.setRatio(0.3);
    t.callbacks().onResult(result([{ mesh: 0, indices: tri(3) }, { mesh: 1, indices: tri(3) }]));
    expect(g.getIndex()).not.toBe(original);
    await t.edit.discard();
    expect(g.getIndex()).toBe(original);
    expect(t.calls.at(-1)).toEqual({ kind: 'dispose' });
    expect(t.attached.at(-1)).toEqual({ name: 'chair-optimized.glb', buffer: prevBytes });
    expect(t.controller.getVariant()).toBe('optimized');
    expect(t.edit.isOpen()).toBe(false);
    expect(t.commit).not.toHaveBeenCalled();
  });

  it('Discard without a previous copy removes the working preview', async () => {
    const t = setup();
    await t.edit.enter();
    await t.edit.discard();
    expect(t.controller.getOptimized()).toBeNull();
    expect(t.controller.getVariant()).toBe('original');
  });

  it('Apply composes the slider ratio (relative to the shown copy) with what the copy keeps, leaves Edit mode first, clears the preview and commits', async () => {
    const order: string[] = [];
    const t = setup({ applied: new Map([[5, 0.8], [0, 0.9]]), commit: (r) => order.push(`commit:${t.edit.isOpen()}:${[...r].join(';')}`) });
    await t.edit.enter();
    t.edit.setRatio(0.6);
    t.callbacks().onResult(result([{ mesh: 0, indices: tri(6) }, { mesh: 1, indices: tri(12) }]));
    t.edit.apply();
    // mesh 0 already keeps 0.9 of the Original: 60 % of the shown copy is 0.54 of the Original; mesh 5 is untouched and keeps 0.8
    expect(order).toEqual(['commit:false:5,0.8;0,0.54;1,0.6']);
    expect(t.calls.at(-1)).toEqual({ kind: 'dispose' });
    expect(t.controller.getOptimized()).toBeNull();
  });

  it('exiting because the model is gone disposes the previewer and touches nothing else', async () => {
    const t = setup();
    await t.edit.enter();
    const calls = t.controller.clearOptimized.mock.calls.length;
    t.edit.reset();
    expect(t.calls.at(-1)).toEqual({ kind: 'dispose' });
    expect(t.controller.clearOptimized.mock.calls.length).toBe(calls);
    expect(t.edit.isOpen()).toBe(false);
  });

  it('ends when something else replaces the working preview', async () => {
    const t = setup();
    await t.edit.enter();
    t.controller.clearOptimized();
    expect(t.edit.isOpen()).toBe(false);
    expect(t.calls.at(-1)).toEqual({ kind: 'dispose' });
  });
});

describe('the previewer', () => {
  it('throttles slider moves: the first posts at once, the latest ratio posts at the end of the window', () => {
    vi.useFakeTimers();
    const posted: SimplifyRequest[] = [];
    const port: WorkerPort<SimplifyRequest, SimplifyReply> = { post: (m) => { posted.push(m); }, onReply: () => {}, onFail: () => {}, terminate: () => {} };
    const p = createPreviewer({ simplifyWorker: () => port }, { onResult: () => {}, throttleMs: 250 });
    p.load(structuredClone(LOAD));
    p.request({ kind: 'model' }, 0.9);
    vi.advanceTimersByTime(100);
    p.request({ kind: 'mesh', mesh: 1 }, 0.4);
    expect(posted.filter((m) => m.type === 'preview')).toMatchObject([{ ratio: 0.9 }]);
    vi.advanceTimersByTime(150);
    expect(posted.filter((m) => m.type === 'preview')).toMatchObject([{ ratio: 0.9 }, { target: { kind: 'mesh', mesh: 1 }, ratio: 0.4 }]);
  });
});
import { renderOptimizeStrip, type OptimizeStripCallbacks } from './optimizeStrip';
import { DEFAULT_STRIP_OPTIONS } from '../optimize/stripOptions';
import { OFF_VIEW } from './editDetailModel';

describe('in the strip', () => {
  const cb = (): OptimizeStripCallbacks => ({ onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn(), onEditDetail: vi.fn(), onClearEdited: vi.fn() });
  it('offers an entry button naming the operation, keeps the panel out of the strip and lists the edited parts in Advanced with Clear', () => {
    const root = document.createElement('div');
    const callbacks = cb();
    renderOptimizeStrip(root, deriveStripModel(stripState()), callbacks);
    root.querySelector<HTMLButtonElement>('#opt-edit-detail')!.click();
    expect(callbacks.onEditDetail).toHaveBeenCalled();
    expect(root.querySelector('#opt-edit-detail')!.textContent).toBe('Adjust UV mapping');
    for (const [viewMode, label, off] of [['wireframe', 'Reduce triangles', false], ['uv', 'Adjust UV mapping', false], ['normals', 'Inspection only: no normal repair exists', true]] as const) {
      const r = document.createElement('div');
      renderOptimizeStrip(r, deriveStripModel(stripState({ viewMode })), callbacks);
      const b = r.querySelector<HTMLButtonElement>('#opt-edit-detail')!;
      expect([b.textContent, b.disabled]).toEqual([label, off]);
    }
    expect(root.querySelector('#edit-panel')).toBeNull();
    const options = { ...DEFAULT_STRIP_OPTIONS, perMesh: new Map([[0, 0.5], [3, 0.2]]) };
    renderOptimizeStrip(root, deriveStripModel(stripState({ options, advancedOpen: true, edit: { ...OFF_VIEW, phase: 'active', trianglesBefore: 10, trianglesAfter: 10 } })), callbacks);
    expect(root.querySelector('#edit-panel')).toBeNull();
    expect(root.querySelector('#opt-edit-detail')!.hasAttribute('disabled')).toBe(true);
    expect(root.querySelector('#opt-download-why')!.textContent).toBe(EDIT_DOWNLOAD_WHY);
    expect(root.querySelector('#opt-edited')!.textContent).toContain('Edited detail: 2 parts');
  });
});

describe('the editor dock', () => {
  const view: EditViewState = { ...OFF_VIEW, phase: 'active', trianglesBefore: 30, trianglesAfter: 30 };
  function mount() {
    const cb = { onEditRatio: vi.fn(), onEditApply: vi.fn(), onEditDiscard: vi.fn(), onAdjustUv: vi.fn(), onConfirmWhole: vi.fn() };
    const dock = createEditorDock(cb);
    document.body.replaceChildren(dock.content()); // mounted as the Edit tab does
    return { dock, cb, root: dock.content() };
  }

  it('opens and closes: the panel is rendered into the content element and removed again', () => {
    const { dock, root } = mount();
    dock.open(view);
    expect(root.hidden).toBe(false);
    expect(root.querySelector('.editor-panel')).not.toBeNull();
    dock.close();
    expect(root.childElementCount).toBe(0);
  });

  it('renders the header and Apply and Discard in the footer', () => {
    const { dock, cb, root } = mount();
    dock.open(view);
    expect(root.querySelector('.editor-panel__header #editor-target')!.textContent).toBe('Whole model');
    expect(root.querySelector('.editor-panel__header')!.textContent).toContain('Edit preview, not verified');
    const footer = root.querySelector('.editor-panel__footer')!;
    expect(footer.querySelector('#edit-apply')!.textContent).toBe(LABEL_APPLY);
    expect(footer.querySelector('#edit-discard')!.textContent).toBe(LABEL_DISCARD);
    footer.querySelector<HTMLButtonElement>('#edit-apply')!.click();
    footer.querySelector<HTMLButtonElement>('#edit-discard')!.click();
    expect(cb.onEditApply).toHaveBeenCalledTimes(1);
    expect(cb.onEditDiscard).toHaveBeenCalledTimes(1);
  });

  const modes: Array<[ViewMode, string]> = [['wireframe', 'geometry'], ['uv', 'uv'], ['material', 'material-link'], ['normals', 'inspect-only']];
  it.each(modes)('shows the section for the %s view', (mode, section) => {
    const { dock, root } = mount();
    dock.open(view);
    dock.setViewMode(mode, view);
    expect(root.querySelector('#editor-section')!.getAttribute('data-section')).toBe(section);
    expect(root.querySelector('#edit-apply')).not.toBeNull();
    expect(root.querySelector('#edit-discard')).not.toBeNull();
    expect(!!root.querySelector('#edit-ratio')).toBe(mode === 'wireframe');
    expect(!!root.querySelector('#editor-uv')).toBe(mode === 'uv');
    expect(!!root.querySelector('#edit-adjust-uv')).toBe(mode === 'material');
    if (mode === 'wireframe') expect(root.querySelector('#editor-section')!.textContent).toBe(LABEL_REDUCE_TRIANGLES);
    if (mode === 'uv') expect(root.querySelector('#editor-section')!.textContent).toBe(LABEL_ADJUST_UV);
  });

  it('Material view: the button switches to the UV view through the callback', () => {
    const { dock, cb, root } = mount();
    dock.open(view);
    dock.setViewMode('material', view);
    const button = root.querySelector<HTMLButtonElement>('#edit-adjust-uv')!;
    expect(button.textContent).toBe(LABEL_ADJUST_UV);
    button.click();
    expect(cb.onAdjustUv).toHaveBeenCalled();
  });

  it('switching the view mode re-renders the section and keeps the pending count', () => {
    const { dock, root } = mount();
    dock.open(view);
    dock.setPending(2, view);
    for (const mode of ['material', 'uv', 'normals', 'wireframe'] as ViewMode[]) {
      dock.setViewMode(mode, view);
      expect(root.querySelector('#editor-pending')!.textContent).toBe('2 parts have unapplied changes');
    }
  });

  it('moves focus into the panel on open and exposes the opener for the Edit tab', () => {
    document.body.innerHTML = '<button id="opt-edit-detail">Reduce triangles</button><div id="panel-edit"></div>';
    const entry = document.getElementById('opt-edit-detail')!;
    entry.focus();
    const dock = createEditorDock({});
    const root = dock.content();
    document.getElementById('panel-edit')!.append(root);
    dock.open(view);
    expect(root.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement).id).toBe('edit-ratio');
    expect(dock.opener()).toBe(entry);
    dock.close();
    expect(dock.opener()).toBeNull();
    expect(root.childElementCount).toBe(0);
  });

  it('takes the opener from the caller when one is given, and stays open whichever tab is shown', () => {
    document.body.innerHTML = '<button id="entry">Edit</button><div id="panel-edit"></div>';
    const entry = document.getElementById('entry')!;
    const dock = createEditorDock({}, null, () => entry);
    document.getElementById('panel-edit')!.append(dock.content());
    dock.open(view);
    expect(dock.opener()).toBe(entry);
    document.getElementById('panel-edit')!.hidden = true; // another tab selected
    expect(dock.isOpen()).toBe(true);
    expect(dock.content().querySelector('#edit-apply')).not.toBeNull();
  });
  it('keeps focus on the same control across a re-render', () => {
    const { dock, root } = mount();
    dock.open(view);
    root.querySelector<HTMLButtonElement>('#edit-apply')!.focus();
    dock.setPending(1, view);
    expect(document.activeElement?.id).toBe('edit-apply');
  });

  it('D3: a pending UV edit is counted in the text now and after every later re-render (target change, UV panel)', () => {
    const { dock, root } = mount();
    dock.open(view);
    expect(root.querySelector('#editor-pending')!.textContent).toBe('No unapplied changes');
    dock.notePending(1);
    expect(root.querySelector('#editor-pending')!.textContent).toBe('1 part has unapplied changes');
    dock.setTarget({ kind: 'none' }, view); // a re-render must not fall back to the count of the last structure change
    expect(root.querySelector('#editor-pending')!.textContent).toBe('1 part has unapplied changes');
    dock.setUv(createUvEditState(), view);
    expect(root.querySelector('#editor-pending')!.textContent).toBe('1 part has unapplied changes');
    dock.notePending(0);
    expect(root.querySelector('#editor-pending')!.textContent).toBe('No unapplied changes');
  });

  it('Escape inside the panel does not discard and does not reach the page; Apply and Discard are real buttons', () => {
    const { dock, cb, root } = mount();
    dock.open(view);
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    root.querySelector<HTMLElement>('#edit-apply')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.removeEventListener('keydown', outside);
    expect(cb.onEditDiscard).not.toHaveBeenCalled();
    expect(outside).not.toHaveBeenCalled();
    for (const id of ['edit-apply', 'edit-discard']) expect(root.querySelector(`#${id}`)!.tagName).toBe('BUTTON');
  });

  it('Normals view: the sentence, no repair button and no slider', () => {
    const { dock, root } = mount();
    dock.open(view);
    dock.setViewMode('normals', view);
    expect(root.querySelector('#editor-normals-note')!.textContent).toBe(EDIT_NO_NORMAL_REPAIR);
    const body = root.querySelector('.editor-panel__body')!;
    expect([...body.querySelectorAll('button, input')].every((b) => b.id.startsWith('edit-tool-'))).toBe(true); // only the tool row
    expect(root.querySelector('.editor-panel__footer')!.querySelectorAll('button')).toHaveLength(2);
  });

  it('the slider updates the readout and the percentage on every input event and reports the ratio', () => {
    const { dock, cb, root } = mount();
    dock.open(view);
    const slider = root.querySelector<HTMLInputElement>('#edit-ratio')!;
    expect([slider.min, slider.max]).toEqual(['5', '100']);
    slider.value = '40';
    slider.dispatchEvent(new Event('input'));
    expect(cb.onEditRatio).toHaveBeenCalledWith(0.4);
    expect(root.querySelector('#edit-ratio-out')!.textContent).toBe('40 %');
    dock.patch({ ...view, trianglesAfter: 12, deviationMm: 0.5 });
    expect(root.querySelector('#edit-readout')!.textContent).toBe('Triangles: 30 \u2192 12 \u00b7 Largest shape change 0.50 mm (limit 1.00 mm)');
  });

  it('shows the selected part, the pending count, and the reason with a confirm button for a non-editable selection', () => {
    const { dock, cb, root } = mount();
    dock.open(view);
    const part: SelectionInfo = { kind: 'part', mesh: 2, label: 'Leg' };
    dock.setTarget(part, view);
    expect(root.querySelector('#editor-target')!.textContent).toBe('Leg');
    dock.setPending(2, view);
    expect(root.querySelector('#editor-pending')!.textContent).toBe('2 parts have unapplied changes');
    dock.setTarget({ kind: 'not-editable', label: 'Lamp', reason: 'Lamp has no triangles.' }, view);
    expect(root.querySelector('#editor-target')!.textContent).toBe('Leg');
    expect(root.querySelector('#editor-target-why')!.textContent).toBe('Lamp has no triangles.');
    root.querySelector<HTMLButtonElement>('#editor-confirm-whole')!.click();
    expect(cb.onConfirmWhole).toHaveBeenCalled();
    dock.setTarget({ kind: 'not-editable', label: 'Lamp', reason: 'x' }, view, true);
    expect(root.querySelector('#editor-target')!.textContent).toBe('Whole model');
  });

  it('keeps the pivot placeholder for task 14.5 and the UV container for task 12.7', () => {
    const el = renderEditorPanel({ view, mode: 'uv', target: { key: 'model', name: 'Whole model', reason: null, canConfirmWhole: false }, pending: 0 }, {});
    expect(el.querySelector('#editor-pivot')).toBeNull(); // Pivot is its own tool, not part of the UV section
    expect(el.querySelector('#editor-uv')).not.toBeNull();
    const pivot = renderEditorPanel({ view, mode: 'uv', target: { key: 'model', name: 'Whole model', reason: null, canConfirmWhole: false }, pending: 0, tool: 'pivot' }, {});
    expect(pivot.querySelector('#editor-pivot')).not.toBeNull();
    expect(pivot.querySelector('#editor-uv')).toBeNull();
  });
});

describe('compact editor panel', () => {
  it('puts the section control first in the body, with a one-line header and the secondary text after it', () => {
    const view: EditViewState = { ...OFF_VIEW, phase: 'active', trianglesBefore: 30, trianglesAfter: 30 };
    const el = renderEditorPanel({ view, mode: 'wireframe', target: { key: 'model', name: 'Whole model', reason: null, canConfirmWhole: false }, pending: 0 }, {});
    const header = el.querySelector('.editor-panel__header')!;
    expect([...header.children].map((c) => c.id)).toEqual(['editor-target', 'editor-shown', 'editor-summary']);
    const body = el.querySelector('.editor-panel__body')!;
    const order = [...body.querySelectorAll('#edit-ratio, #edit-target-model, #editor-target-note, #editor-pending')].map((n) => n.id);
    expect(order[0]).toBe('edit-ratio');
    expect(order.indexOf('edit-target-model')).toBeGreaterThan(0);
    expect(order.indexOf('editor-target-note')).toBeGreaterThan(order.indexOf('edit-target-model'));
  });
});


describe('dock header summary', () => {
  it('names the version, the object and its triangles before and after', () => {
    const v = { trianglesBefore: 1200, trianglesAfter: 600, part: null } as unknown as EditViewState;
    expect(headerSummaryText('Whole model', v)).toBe('Whole model: 1,200 \u2192 600 triangles');
    const p = { trianglesBefore: 1200, trianglesAfter: 600, part: { name: 'TableTop', before: 300, after: 150 } } as unknown as EditViewState;
    expect(headerSummaryText('TableTop', p)).toContain('TableTop: 300 \u2192 150 triangles');
  });
});

describe('Auto-match texture scale in the editor (Requirements 14.1, 14.3, 14.5, 14.12)', () => {
  const facts = (): UvTargetFacts => ({ prims: [{ prim: 0, uvSet: 0 }], worldPerUv: { u: 1, v: 1 }, baseDensity: { u: 100, v: 100 }, baked: null, blockReason: null, start: IDENTITY_UV, textureSizePx: { w: 100, h: 100 }, skip: null });
  const MATCH: AutoMatchResult = {
    reference: { densityPxM: 200, source: 'default' },
    changed: [{ mesh: 0, name: 'Top', scaleU: 2, scaleV: 3, repeatSize: { u: 0.5, v: 0.3 } }, { mesh: 1, name: 'Leg', scaleU: 4, scaleV: 4, repeatSize: { u: 0.25, v: 0.25 } }],
    skipped: [{ mesh: 2, name: 'Atlas', reason: 'baked' }],
  };
  function uvSetup(match: AutoMatchResult | null | 'absent' = MATCH) {
    const updates: Array<[number, number]> = [];
    const restore = vi.fn();
    const uv = {
      facts: () => facts(), applied: () => new Map<number, UvTransform>(),
      makePreview: () => ({ begin: () => 1, update: (t: UvTransform) => { updates.push([t.scaleU, t.scaleV]); }, restore }) as unknown as UvPreview,
    };
    const uvAutoMatch = vi.fn(() => (match === 'absent' ? null : match));
    const t = setup({ selected: { mesh: 0, label: 'Top' }, uv, ...(match === 'absent' ? {} : { uvAutoMatch }) });
    return { ...t, updates, restore, uvAutoMatch };
  }

  it('one click previews every changed part at once and starts no run', async () => {
    const t = uvSetup();
    await t.edit.enter();
    t.edit.setMode('uv');
    t.edit.uvAutoMatch();
    expect(t.uvAutoMatch).toHaveBeenCalledWith(0, null, null); // the selected part, matched to the median (no reference part chosen)
    expect(t.updates).toEqual([[2, 3], [4, 4]]);
    expect(t.edit.uvView()!.transform).toMatchObject({ scaleU: 2, scaleV: 3 });
    expect(t.edit.uvView()!.match?.result).toBe(MATCH);
    expect(t.edit.pending()).toBe(2);
    expect(t.commit).not.toHaveBeenCalled();
  });

  it('Apply commits once with the matched scales of the changed parts only', async () => {
    const t = uvSetup();
    await t.edit.enter();
    t.edit.setMode('uv');
    t.edit.uvAutoMatch();
    t.edit.apply();
    expect(t.commit).toHaveBeenCalledTimes(1);
    const uv = t.commit.mock.calls[0]![1] as UvCommit;
    expect([...uv.transforms].map(([m, x]) => [m, x.scaleU, x.scaleV])).toEqual([[0, 2, 3], [1, 4, 4]]);
    expect(uv.ops.map((o) => o.mesh)).toEqual([0, 1]);
  });

  it('Discard drops the match and commits nothing', async () => {
    const t = uvSetup();
    await t.edit.enter();
    t.edit.setMode('uv');
    t.edit.uvAutoMatch();
    await t.edit.discard();
    expect(t.commit).not.toHaveBeenCalled();
    expect(t.restore).toHaveBeenCalled();
    expect(t.edit.uvView()).toBeNull();
    await t.edit.enter();
    t.edit.setMode('uv');
    expect(t.edit.uvView()!.match).toBeNull();
    expect(t.edit.pending()).toBe(0);
  });

  it('a manual change after the match wins over the matched value', async () => {
    const t = uvSetup();
    await t.edit.enter();
    t.edit.setMode('uv');
    t.edit.uvAutoMatch();
    t.edit.uvEdit((s) => uvSetScale(s, 'u', 7));
    expect(t.edit.uvView()!.match?.manualOverride).toBe(true);
    t.edit.apply();
    const uv = t.commit.mock.calls[0]![1] as UvCommit;
    expect(uv.transforms.get(0)!.scaleU).toBe(7);
  });

  it('shows a short message and changes nothing without a match function or without changed parts', async () => {
    for (const m of ['absent', null, { ...MATCH, changed: [] }] as Array<AutoMatchResult | null | 'absent'>) {
      const t = uvSetup(m);
      await t.edit.enter();
      t.edit.setMode('uv');
      t.edit.uvAutoMatch();
      // no result at all: the generic sentence; a result with no changed part: the reason, in words
      expect(t.toast).toHaveBeenCalledWith(m === 'absent' || m === null ? UV_AUTO_MATCH_NONE : expect.stringMatching(/nothing to match this part to|unchanged|already at/));
      expect(t.edit.pending()).toBe(0);
      expect(t.updates).toEqual([]);
    }
  });
});
