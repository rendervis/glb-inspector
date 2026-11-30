// @vitest-environment jsdom
// Wiring of the UV panel: the UV checker shows the panel for the selected part, every callback moves the preview attribute and
// the pending count, Discard restores the UVs, Apply hands the baked matrix to session.start, and a blocked part has nothing to
// fold. Fakes stand in for the controller, the analysis and the worker; the strip, the dock and the edit session are real.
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
import { UV_NEEDS_PART } from './ui/editDetail';
import { SelectionStore } from './ui/selection';
import type { ViewMode } from './viewport/diagnosticViews';

const UVS = [0, 0, 2, 0, 0, 2, 2, 2]; // tiled (outside 0-1): never flagged as baked; one unit of UV covers 0.5 m on a 1 m square

/** Two meshes (nodes 0 and 1) of one 1 m square each, with TEXCOORD_0 and a textured material. `transform` puts KHR_texture_transform on the base colour. */
function makeGlb(transform = false, quantized = false): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const indices = new Uint16Array([0, 1, 2, 2, 1, 3]);
  const bin = new Uint8Array(92);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), 48);
  bin.set(new Uint8Array(new Float32Array(UVS).buffer), 60);
  const prim = { attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 1, material: 0 };
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: 92 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 12 }, { buffer: 0, byteOffset: 60, byteLength: 32 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR' }, { bufferView: 2, componentType: quantized ? 5123 : 5126, ...(quantized ? { normalized: true } : {}), count: 4, type: 'VEC2' }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0, ...(transform ? { extensions: { KHR_texture_transform: { scale: [2, 2] } } } : {}) } } }],
    textures: [{ source: 0 }], images: [{ uri: 'wood.png' }],
    meshes: [{ primitives: [prim] }, { primitives: [prim] }],
    nodes: [{ mesh: 0, name: 'Leg' }, { mesh: 1, name: 'Seat' }], scenes: [{ nodes: [0, 1] }], scene: 0,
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
    getState: () => ({ status: 'ready', fileName: 'table.glb', fileSize: buffer.byteLength, buffer }) as never,
    shownSource: () => (variant === 'optimized' && optimized ? { kind: 'copy' as const, variant, bytes: optimized.buffer, fileName: optimized.fileName, fileSize: optimized.fileSize } : { kind: 'original' as const, variant: 'original' as const, bytes: buffer, fileName: 'table.glb', fileSize: buffer.byteLength }) as never,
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
        g.setAttribute('uv', new BufferAttribute(new Float32Array(UVS), 2));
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
  return { controller, geometries };
}

function fakeWorker() {
  const posted: SimplifyRequest[] = [];
  const port: WorkerPort<SimplifyRequest, SimplifyReply> = { post: (m) => { posted.push(m); }, onReply: () => undefined, onFail: () => undefined, terminate: () => undefined };
  const runner: SimplifyRunner = { simplifyWorker: () => port };
  return { runner };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const q = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
const uvOf = (g: BufferGeometry) => Array.from((g.getAttribute('uv') as BufferAttribute).array);

async function mount(opts: { mode?: ViewMode; transform?: boolean; quantized?: boolean } = {}) {
  let mode: ViewMode = opts.mode ?? 'uv';
  document.body.innerHTML = new DOMParser().parseFromString(indexHtml, 'text/html').body.innerHTML;
  (document.getElementById('optimize-strip') as HTMLElement).scrollIntoView = vi.fn();
  const inspector = new InspectorView(document.getElementById('inspector')!, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
  const c = fakeController(makeGlb(opts.transform, opts.quantized));
  const selection = new SelectionStore();
  const analysis = { getState: () => ({ status: 'done', measurements: { outcomes: {}, metrics: null } }), subscribe: () => () => undefined } as unknown as AnalysisSession;
  const toast = vi.fn();
  const wiring = setupOptimize({ controller: c.controller as unknown as InspectorController, analysis, budgets: () => DEFAULT_BUDGETS, inspector, toast, onVariantChange: vi.fn(), selection, viewMode: () => mode, simplifyRunner: fakeWorker().runner });
  const start = vi.spyOn(wiring.session, 'start').mockReturnValue({ started: false } as never);
  const open = async () => { q<HTMLButtonElement>('opt-edit-detail')!.click(); await flush(); };
  const type = (id: string, value: number) => { const i = q<HTMLInputElement>(id)!; i.value = String(value); i.dispatchEvent(new Event('input')); };
  const setMode = (m: ViewMode) => { mode = m; wiring.setViewMode(m); };
  return { ...c, selection, wiring, start, open, type, setMode, toast };
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => { document.body.replaceChildren(); });

describe('the UV panel in the UV checker', () => {
  it('asks for a part while the whole model is the target, and shows the panel for a selected part', async () => {
    const t = await mount();
    await t.open();
    expect(q('uv-block')!.textContent).toBe(UV_NEEDS_PART);
    expect(q<HTMLInputElement>('uv-scale-u')!.disabled).toBe(true);
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    expect(q('editor-target')!.textContent).toBe('Seat');
    expect(q('uv-block')!.hidden).toBe(true);
    expect(q<HTMLInputElement>('uv-scale-u')!.disabled).toBe(false);
    expect(q<HTMLInputElement>('uv-scale-u')!.value).toBe('1');
    // 1 m square, UVs 0-2: one UV unit covers 0.5 m, so one repeat is 50 cm
    expect(q('uv-repeat-out')!.textContent).toContain('50 × 50 cm');
  });

  it('a scale change moves the preview UVs of that part only and counts one pending part', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await t.open();
    expect(q('editor-pending')!.textContent).toBe('No unapplied changes');
    t.type('uv-scale-u', 2);
    expect(uvOf(t.geometries[1]!)).toEqual([0, 0, 4, 0, 0, 4, 4, 4]); // lock proportions: both axes doubled
    expect(uvOf(t.geometries[0]!)).toEqual(UVS);
    expect(q('editor-pending')!.textContent).toBe('1 part has unapplied changes');
    expect(q('uv-repeat-out')!.textContent).toContain('25 × 25 cm');
  });

  it('Discard restores the original UVs and runs nothing', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await t.open();
    t.type('uv-scale-u', 3);
    expect(uvOf(t.geometries[1]!)).not.toEqual(UVS);
    q<HTMLButtonElement>('edit-discard')!.click();
    await flush();
    expect(uvOf(t.geometries[1]!)).toEqual(UVS);
    expect(t.start).not.toHaveBeenCalled();
  });

  it('Apply starts one run with the column-major matrix of the part, in original indices', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await t.open();
    t.type('uv-scale-u', 2);
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).toHaveBeenCalledTimes(1);
    const input = t.start.mock.calls[0]![0];
    expect(input.uvEdits).toHaveLength(1);
    const op = input.uvEdits![0]!;
    expect([op.mesh, op.primitive, op.uvSet]).toEqual([1, 0, 0]);
    expect(op.matrix.map((x) => x + 0)).toEqual([2, 0, 0, 0, 2, 0, 0, 0, 1]);
    expect(q('tab-edit')).toBeNull();
    expect(uvOf(t.geometries[1]!)).toEqual(UVS);
  });

  it('a part with KHR_texture_transform shows the reason, ignores input and has nothing to apply', async () => {
    const t = await mount({ transform: true });
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await t.open();
    expect(q('uv-block')!.hidden).toBe(false);
    expect(q('uv-block')!.textContent).toContain('KHR_texture_transform');
    expect(q<HTMLInputElement>('uv-scale-u')!.disabled).toBe(true);
    t.type('uv-scale-u', 2);
    expect(uvOf(t.geometries[1]!)).toEqual(UVS);
    expect(q('editor-pending')!.textContent).toBe('No unapplied changes');
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).not.toHaveBeenCalled();
  });

  it('a part with quantized UVs shows a reason naming "quantized", ignores input and Apply folds nothing', async () => {
    const t = await mount({ quantized: true });
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await t.open();
    expect(q('uv-block')!.hidden).toBe(false);
    expect(q('uv-block')!.textContent).toContain('quantized');
    expect(q<HTMLInputElement>('uv-scale-u')!.disabled).toBe(true);
    t.type('uv-scale-u', 2);
    expect(q('editor-pending')!.textContent).toBe('No unapplied changes');
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).not.toHaveBeenCalled();
  });

  it('two parts that share one UV accessor: Apply on one part lists only that part', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 0, label: 'Leg' });
    await t.open();
    t.type('uv-scale-u', 2);
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    const input = t.start.mock.calls[0]![0];
    expect(input.uvEdits!.map((o) => o.mesh)).toEqual([0]);
  });

  it('runs Apply when the same part is both UV-edited and reduced, in one request', async () => {
    const t = await mount({ mode: 'wireframe' });
    t.selection.set({ kind: 'node', node: 1, label: 'Seat' });
    await t.open();
    const slider = q<HTMLInputElement>('edit-ratio')!;
    slider.value = '50';
    slider.dispatchEvent(new Event('input'));
    t.setMode('uv');
    t.type('uv-scale-u', 2);
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).toHaveBeenCalledTimes(1);
    const input = t.start.mock.calls[0]![0];
    expect(input.uvEdits!.map((o) => o.mesh)).toEqual([1]);
  });
});
