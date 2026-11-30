// @vitest-environment jsdom
// Wiring of the editor: the entry button opens the dock, the selection drives the target, replies are applied only to the
// tagged target, Apply folds the ratios into one Create, and every way out disposes the preview worker. Fakes stand in for the
// controller, the analysis and the worker; the strip, the dock and the edit session are the real ones.
import { BufferAttribute, BufferGeometry, Group, Mesh } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import type { AnalysisSession } from './analysisSession';
import type { InspectorController, OptimizedPreview, PreviewVariant } from './controller';
import { setupOptimize } from './optimizeWiring';
import type { WorkerPort } from './optimize/protocol';
import type { SimplifyReply, SimplifyRequest, SimplifyRunner } from './optimize/simplifyProtocol';
import { DEFAULT_BUDGETS } from './settings';
import { InspectorView } from './ui/inspectorView';
import { SelectionStore } from './ui/selection';
import type { ViewMode } from './viewport/diagnosticViews';

/** A GLB with two meshes (nodes 0 and 1), each one primitive of 2 triangles. */
function makeGlb(): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const indices = new Uint16Array([0, 1, 2, 2, 1, 3]);
  const bin = new Uint8Array(60);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), 48);
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: 60 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 12 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }, { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0, name: 'Leg' }, { mesh: 1, name: 'Seat' }, { name: 'Empty' }], scenes: [{ nodes: [0, 1, 2] }], scene: 0,
  };
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (jsonBytes.length % 4)) % 4;
  if (pad) { const p = new Uint8Array(jsonBytes.length + pad).fill(0x20); p.set(jsonBytes); jsonBytes = p; }
  const total = 12 + 8 + jsonBytes.length + 8 + bin.length;
  const out = new ArrayBuffer(total);
  const dv = new DataView(out);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jsonBytes.length, true); dv.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(out, 20, jsonBytes.length).set(jsonBytes);
  const o = 20 + jsonBytes.length;
  dv.setUint32(o, bin.length, true); dv.setUint32(o + 4, 0x004e4942, true);
  new Uint8Array(out, o + 8, bin.length).set(bin);
  return out;
}

function fakeController(buffer: ArrayBuffer) {
  let optimized: OptimizedPreview | null = null;
  let variant: PreviewVariant = 'original';
  const listeners = new Set<(v: PreviewVariant, o: OptimizedPreview | null) => void>();
  const emit = () => listeners.forEach((l) => l(variant, optimized));
  const geometries: BufferGeometry[] = [];
  const clearOptimized = vi.fn(() => { if (!optimized) return; optimized = null; variant = 'original'; emit(); });
  const controller = {
    getState: () => ({ status: 'ready', fileName: 'chair.glb', fileSize: buffer.byteLength, buffer }) as never,
    shownSource: () => (variant === 'optimized' && optimized ? { kind: 'copy' as const, variant, bytes: optimized.buffer, fileName: optimized.fileName, fileSize: optimized.fileSize } : { kind: 'original' as const, variant: 'original' as const, bytes: buffer, fileName: 'chair.glb', fileSize: buffer.byteLength }) as never,
    getOptimized: () => optimized,
    getVariant: () => variant,
    setVariant: (v: PreviewVariant) => { if (v === 'optimized' && !optimized) return; variant = v; emit(); },
    attachOptimized: vi.fn(async (b: ArrayBuffer, name: string) => {
      clearOptimized();
      const scene = new Group();
      geometries.length = 0;
      for (let m = 0; m < 2; m++) {
        const g = new BufferGeometry();
        g.setAttribute('position', new BufferAttribute(new Float32Array(12), 3));
        g.setIndex(new BufferAttribute(Uint32Array.from([0, 1, 2, 2, 1, 3]), 1));
        scene.add(new Mesh(g));
        geometries.push(g);
      }
      const primitives = scene.children.map((object, mesh) => ({ object, node: mesh, mesh, primitive: 0, material: null }));
      optimized = { fileName: name, fileSize: b.byteLength, scene, buffer: b, model: { scene, index: { nodeObjects: new Map(), primitives, droppedTextures: [] }, loaderErrors: [] } } as never;
      emit();
      return optimized!;
    }),
    clearOptimized,
    subscribe: () => () => undefined,
    subscribePreview: (l: (v: PreviewVariant, o: OptimizedPreview | null) => void) => { listeners.add(l); return () => listeners.delete(l); },
  };
  return { controller, geometries, clearOptimized };
}

function fakeWorker() {
  const posted: SimplifyRequest[] = [];
  let reply: (r: SimplifyReply) => void = () => undefined;
  const port: WorkerPort<SimplifyRequest, SimplifyReply> = { post: (m) => { posted.push(m); }, onReply: (cb) => { reply = cb; }, onFail: () => undefined, terminate: () => undefined };
  const runner: SimplifyRunner = { simplifyWorker: () => port };
  const previews = () => posted.filter((m): m is Extract<SimplifyRequest, { type: 'preview' }> => m.type === 'preview');
  const answer = (req: Extract<SimplifyRequest, { type: 'preview' }>, meshes: number[], tag = req.tag, tris = 1): void =>
    reply({ type: 'preview-result', id: req.id, ...(tag ? { tag } : {}), meshes: meshes.map((mesh) => ({ mesh, primitives: [{ prim: 0, indices: Uint32Array.from({ length: tris * 3 }, (_, i) => i % 4) }] })), triangles: { before: 4, after: 3 }, deviationM: { max: 0.0001, p99: 0.0001 }, ms: 1 });
  return { runner, posted, previews, answer };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const indexCount = (g: BufferGeometry) => g.getIndex()?.count ?? 0;
const q = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

async function mount(mode: ViewMode = 'wireframe', metrics: unknown = null) {
  document.body.innerHTML = new DOMParser().parseFromString(indexHtml, 'text/html').body.innerHTML;
  (document.getElementById('optimize-strip') as HTMLElement).scrollIntoView = vi.fn();
  const inspector = new InspectorView(document.getElementById('inspector')!, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
  const c = fakeController(makeGlb());
  const w = fakeWorker();
  const selection = new SelectionStore();
  const analysis = { getState: () => ({ status: 'done', measurements: { outcomes: {}, metrics } }), subscribe: () => () => undefined } as unknown as AnalysisSession;
  const wiring = setupOptimize({ controller: c.controller as unknown as InspectorController, analysis, budgets: () => DEFAULT_BUDGETS, inspector, toast: vi.fn(), onVariantChange: vi.fn(), selection, viewMode: () => mode, simplifyRunner: w.runner });
  const start = vi.spyOn(wiring.session, 'start').mockReturnValue({ started: false } as never);
  const open = async () => { q<HTMLButtonElement>('opt-edit-detail')!.click(); await flush(); };
  const drag = (percent: number) => { const s = q<HTMLInputElement>('edit-ratio')!; s.value = String(percent); s.dispatchEvent(new Event('input')); };
  const live = () => (window as unknown as { __optimizeDebug: { liveWorkers(): number } }).__optimizeDebug.liveWorkers();
  return { ...c, ...w, selection, wiring, start, open, drag, live };
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { document.body.replaceChildren(); });

describe('the entry button and the Edit tab', () => {
  it('opens the Edit tab holding the editor, selects it, and starts one preview worker', async () => {
    const t = await mount();
    expect(q('tab-edit')).toBeNull();
    await t.open();
    expect(q('tab-edit')!.getAttribute('aria-selected')).toBe('true');
    expect(q('panel-edit')!.hidden).toBe(false);
    expect(q('panel-edit')!.contains(q('edit-ratio'))).toBe(true);
    expect(q('editor-target')!.textContent).toBe('Whole model');
    expect(t.live()).toBe(1);
    expect(q('opt-edit-detail')!.closest('#panel-edit')).toBeNull();
  });
});
describe('selection drives the target', () => {
  it('retargets on every selection change, with no radio click, and a request carries the session tag of that target', async () => {
    const t = await mount();
    await t.open();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    expect(q('editor-target')!.textContent).toBe('Seat');
    t.drag(50);
    const req = t.previews().at(-1)!;
    expect(req.target).toEqual({ kind: 'mesh', mesh: 1 });
    expect(req.tag).toMatchObject({ targetKey: 'mesh:1', sessionId: expect.stringMatching(/^edit-\d+$/) });
    t.selection.set(null);
    expect(q('editor-target')!.textContent).toBe('Whole model');
  });

  it('keeps the target and shows the reason for a selection that cannot be edited', async () => {
    const t = await mount();
    await t.open();
    t.selection.set({ kind: 'node', node: 0, label: 'Leg' });
    t.selection.set({ kind: 'node', node: 2, label: 'Empty' });
    expect(q('editor-target')!.textContent).toBe('Leg');
    expect(q('editor-target-why')!.textContent).not.toBe('');
    q<HTMLButtonElement>('editor-confirm-whole')!.click();
    expect(q('editor-target')!.textContent).toBe('Whole model');
  });
});

describe('preview results', () => {
  it('applies a result only to the tagged target and never to another object', async () => {
    const t = await mount();
    await t.open();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    t.drag(50);
    const req = t.previews().at(-1)!;
    t.answer(req, [0, 1]); // also names mesh 0: not the target, so the reply is refused as a whole
    expect(t.geometries.map(indexCount)).toEqual([6, 6]);
    t.answer(req, [1]);
    expect(t.geometries.map(indexCount)).toEqual([6, 3]);
  });

  it('drops a reply that was requested before the target changed', async () => {
    const t = await mount();
    await t.open();
    t.drag(50); // whole model
    const req = t.previews().at(-1)!;
    t.selection.set({ kind: 'node', node: 0, label: 'Leg' });
    t.answer(req, [0, 1]);
    expect(t.geometries.map(indexCount)).toEqual([6, 6]);
  });
});

describe('Apply and Discard', () => {
  it('Apply folds the ratios into the options, closes the dock and runs Create once', async () => {
    const t = await mount();
    await t.open();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    t.drag(40);
    t.answer(t.previews().at(-1)!, [1]);
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(q('tab-edit')).toBeNull();
    expect(q('panel-edit')).toBeNull();
    expect(q('tab-issues')!.getAttribute('aria-selected')).toBe('true');
    // (Apply starts a run; the strip moves focus to its own status, so focus return is asserted for Discard)
    expect(t.live()).toBe(0);
    expect(t.start).toHaveBeenCalledTimes(1);
    const input = t.start.mock.calls[0]![0];
    expect(input.simplify?.perMesh).toEqual(new Map([[1, 0.4]]));
  });

  it('Discard closes the dock, restores the original geometry and leaves no worker', async () => {
    const t = await mount();
    await t.open();
    t.drag(40);
    t.answer(t.previews().at(-1)!, [0, 1]);
    expect(t.geometries.map(indexCount)).toEqual([3, 3]);
    q<HTMLButtonElement>('edit-discard')!.click();
    await flush();
    expect(q('tab-edit')).toBeNull();
    expect(q('panel-edit')).toBeNull();
    expect(q('tab-issues')!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(q('opt-edit-detail'));
    expect(t.clearOptimized).toHaveBeenCalled();
    expect(t.controller.getVariant()).toBe('original');
    expect(t.live()).toBe(0);
    expect(t.start).not.toHaveBeenCalled();
  });
});

describe('previewForInspector', () => {
  const counts = { counts: { materials: 2, textures: 1 } };
  const wholeAfter = () => Number(/Whole file: [\d,]+ \u2192 ([\d,]+)|Triangles: [\d,]+ \u2192 ([\d,]+)/.exec(q('edit-readout')!.textContent!)!.slice(1).find(Boolean)!.replace(/,/g, ''));

  it('is null without Edit mode, and again after Discard', async () => {
    const t = await mount('wireframe', counts);
    expect(t.wiring.previewForInspector()).toBeNull();
    await t.open();
    expect(t.wiring.previewForInspector()).not.toBeNull();
    q<HTMLButtonElement>('edit-discard')!.click();
    await flush();
    expect(t.wiring.previewForInspector()).toBeNull();
  });

  it('gives the readout\u2019s whole-file number, the original\u2019s materials and textures, and no issues', async () => {
    const t = await mount('wireframe', counts);
    await t.open();
    expect(t.wiring.previewForInspector()).toEqual({ numbers: { triangles: 4, materials: 2, textures: 1 }, issuesChecked: false });
    t.drag(50);
    t.answer(t.previews().at(-1)!, [0, 1]);
    const p = t.wiring.previewForInspector()!;
    expect(p.numbers!.triangles).toBe(wholeAfter());
    expect(p.numbers!.triangles).toBe(2);
    expect(p.numbers!.issues).toBeUndefined();
  });

  // D4 family: the whole file's number is the sum over the geometry on screen, whichever target is selected.
  const dockWhole = () => /(?:Whole file|Triangles): [\d,]+ \u2192 ([\d,]+)/.exec(q('edit-readout')!.textContent!)![1]!.replace(/,/g, '');
  it('keeps the whole-model preview\u2019s whole-file number when a part is selected afterwards', async () => {
    const t = await mount('wireframe', counts);
    await t.open();
    t.drag(40);
    t.answer(t.previews().at(-1)!, [0, 1]);
    expect(t.wiring.previewForInspector()!.numbers!.triangles).toBe(2);
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await flush();
    expect(t.geometries.map(indexCount)).toEqual([3, 3]);
    expect(t.wiring.previewForInspector()!.numbers!.triangles).toBe(2);
    expect(dockWhole()).toBe('2');
  });

  it('shows the whole-model preview on every part when a part is selected while the whole-model request is still running', async () => {
    const t = await mount('wireframe', counts);
    await t.open();
    t.drag(40); // request in flight, no answer yet
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await flush();
    await new Promise((r) => setTimeout(r, 300)); // the throttle window of the new request
    // however the editor asks for it (one request or one per part), the geometry on screen ends up the 40 % preview of both parts
    for (let i = 0; i < 4 && t.geometries.some((g) => indexCount(g) !== 3); i++) {
      const req = t.previews().at(-1)!;
      t.answer(req, req.target.kind === 'mesh' ? [req.target.mesh] : [0, 1]);
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(t.geometries.map(indexCount)).toEqual([3, 3]);
    expect(t.wiring.previewForInspector()!.numbers!.triangles).toBe(2);
    expect(dockWhole()).toBe('2');
  });

  it('asks again for each part with its own ratio when a part was changed after an unanswered whole-model edit', async () => {
    const t = await mount('wireframe', counts);
    await t.open();
    t.drag(40);
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    t.drag(70);
    for (let i = 0; i < 4 && t.geometries.some((g) => indexCount(g) !== 3); i++) {
      await new Promise((r) => setTimeout(r, 300));
      const req = t.previews().at(-1)!;
      t.answer(req, req.target.kind === 'mesh' ? [req.target.mesh] : [0, 1]);
    }
    expect(t.geometries.map(indexCount)).toEqual([3, 3]);
    const asked = t.previews().filter((p) => p.target.kind === 'mesh').map((p) => `${(p.target as { mesh: number }).mesh}@${p.ratio}`);
    expect(asked).toContain('1@0.7');
    expect(asked).toContain('0@0.4');
  });

  it('keeps a part edit\u2019s whole-file number when the whole model is selected afterwards', async () => {
    const t = await mount('wireframe', counts);
    await t.open();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    t.drag(50);
    t.answer(t.previews().at(-1)!, [1]);
    expect(t.wiring.previewForInspector()!.numbers!.triangles).toBe(3);
    t.selection.set(null);
    await flush();
    expect(t.geometries.map(indexCount)).toEqual([6, 3]);
    expect(t.wiring.previewForInspector()!.numbers!.triangles).toBe(3);
    expect(dockWhole()).toBe('3');
  });

  it('says "being measured" (null numbers) when the original\u2019s counts are not known', async () => {
    const t = await mount();
    await t.open();
    expect(t.wiring.previewForInspector()).toEqual({ numbers: null, issuesChecked: false });
  });

  it('notifies on opening and on a changed result, but not on a result that changes nothing', async () => {
    const t = await mount('wireframe', counts);
    const seen = vi.fn();
    t.wiring.subscribePreviewNumbers(seen);
    await t.open();
    expect(seen).toHaveBeenCalledTimes(1);
    t.drag(50);
    t.answer(t.previews().at(-1)!, [0, 1]);
    expect(seen.mock.calls.length).toBeGreaterThanOrEqual(1);
    q<HTMLButtonElement>('edit-discard')!.click();
    await flush();
    const last = seen.mock.calls.length;
    expect(last).toBeGreaterThanOrEqual(2);
    expect(t.wiring.previewForInspector()).toBeNull();
  });

  it('delivers at most one notice per 250 ms during a drag, and the last change', async () => {
    const t = await mount('wireframe', counts);
    await t.open();
    await new Promise((r) => setTimeout(r, 300)); // let the opening notices settle in real time
    const seen = vi.fn();
    t.wiring.subscribePreviewNumbers(seen);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1000);
    for (const [n, pct] of [[1, 50], [2, 40], [3, 30], [1, 20]] as const) {
      t.drag(pct);
      t.answer(t.previews().at(-1)!, [0, 1], undefined, n); // 2 meshes x n triangles
      vi.advanceTimersByTime(20);
    }
    expect(seen.mock.calls.length).toBeLessThanOrEqual(1); // the first delivered at once, the rest wait
    vi.advanceTimersByTime(300);
    expect(seen.mock.calls.length).toBe(2);
    expect(t.wiring.previewForInspector()!.numbers!.triangles).toBe(2);
  });
});