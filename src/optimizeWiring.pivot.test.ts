// @vitest-environment jsdom
// Pivot wiring (task 14.8): the pivot group in the dock drives the live preview of the root objects and the origin marker,
// Discard puts the roots back, Apply folds anchor and Move into the one placement of the run. Fakes stand in for the controller,
// the analysis and the worker; the strip, the dock and the edit session are the real ones.
import { BufferAttribute, BufferGeometry, Group, Mesh } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import type { Bounds } from './analysis/types';
import type { AnalysisSession } from './analysisSession';
import type { InspectorController, OptimizedPreview, PreviewVariant } from './controller';
import { setupOptimize } from './optimizeWiring';
import type { SimplifyReply, SimplifyRequest, SimplifyRunner } from './optimize/simplifyProtocol';
import type { WorkerPort } from './optimize/protocol';
import { setDestination } from './destinationState';
import { DEFAULT_BUDGETS } from './settings';
import { InspectorView } from './ui/inspectorView';

vi.mock('./profiles/verdictFor', () => ({
  verdictForBuffer: () => ({ status: 'fail', results: [{ ruleId: 'resting-on-floor', status: 'fail' }] }),
}));

const BOUNDS: Bounds = { min: [0, 0.5, 0], max: [1, 1.5, 1], size: [1, 1, 1], approximate: false, units: 'm' };
const ROOT_POSITIONS: [number, number, number][] = [[0.2, 0.5, 0.3], [0.6, 0.9, 0.1], [0, 0, 0]];

function makeGlb(extra: Record<string, unknown> = {}): ArrayBuffer {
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
    nodes: [{ mesh: 0, name: 'Leg' }, { mesh: 1, name: 'Seat' }, { name: 'Empty' }], scenes: [{ nodes: [0, 1, 2] }], scene: 0, ...extra,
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
      const nodeObjects = new Map<number, Mesh>();
      ROOT_POSITIONS.forEach((p, node) => {
        const g = new BufferGeometry();
        g.setAttribute('position', new BufferAttribute(new Float32Array(12), 3));
        g.setIndex(new BufferAttribute(Uint32Array.from([0, 1, 2, 2, 1, 3]), 1));
        const m = new Mesh(g);
        m.position.set(...p);
        scene.add(m);
        nodeObjects.set(node, m);
      });
      const primitives = scene.children.slice(0, 2).map((object, mesh) => ({ object, node: mesh, mesh, primitive: 0, material: null }));
      optimized = { fileName: name, fileSize: b.byteLength, scene, buffer: b, model: { scene, index: { nodeObjects, primitives, droppedTextures: [] }, loaderErrors: [] } } as never;
      emit();
      return optimized!;
    }),
    clearOptimized,
    subscribe: () => () => undefined,
    subscribePreview: (l: (v: PreviewVariant, o: OptimizedPreview | null) => void) => { listeners.add(l); return () => listeners.delete(l); },
  };
  return { controller, roots: () => [...(optimized?.model.index.nodeObjects.values() ?? [])] as Mesh[] };
}

const port: WorkerPort<SimplifyRequest, SimplifyReply> = { post: () => undefined, onReply: () => undefined, onFail: () => undefined, terminate: () => undefined };
const runner: SimplifyRunner = { simplifyWorker: () => port };
const flush = () => new Promise((r) => setTimeout(r, 0));
const q = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

async function mount(opts: { bounds?: Bounds | null; json?: Record<string, unknown> } = {}) {
  document.body.innerHTML = new DOMParser().parseFromString(indexHtml, 'text/html').body.innerHTML;
  (document.getElementById('optimize-strip') as HTMLElement).scrollIntoView = vi.fn();
  const inspector = new InspectorView(document.getElementById('inspector')!, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
  const c = fakeController(makeGlb(opts.json));
  const bounds = opts.bounds === undefined ? BOUNDS : opts.bounds;
  const analysis = { getState: () => ({ status: 'done', measurements: { outcomes: {}, metrics: bounds ? { bounds } : null } }), subscribe: () => () => undefined } as unknown as AnalysisSession;
  const marker = vi.fn();
  const wiring = setupOptimize({ controller: c.controller as unknown as InspectorController, analysis, budgets: () => DEFAULT_BUDGETS, inspector, toast: vi.fn(), onVariantChange: vi.fn(), viewMode: () => 'material', simplifyRunner: runner, originMarker: marker });
  const start = vi.spyOn(wiring.session, 'start').mockReturnValue({ started: true } as never);
  const open = async () => { q<HTMLButtonElement>('opt-edit-detail')!.click(); await flush(); q<HTMLButtonElement>('edit-tool-pivot')!.click(); await flush(); };
  const pick = (id: string) => { const r = q<HTMLInputElement>(id)!; r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); };
  const type = (id: string, value: string) => { const i = q<HTMLInputElement>(id)!; i.value = value; i.dispatchEvent(new Event('input', { bubbles: true })); };
  return { ...c, marker, start, open, pick, type, wiring };
}
const positions = (roots: Mesh[]) => roots.map((r) => r.position.toArray());
afterEach(() => { document.body.replaceChildren(); setDestination({ id: 'custom' }); });

describe('pivot wiring', () => {
  it('Floor puts the bottom centre of the preview at the origin and shows the marker', async () => {
    const t = await mount();
    await t.open();
    t.pick('pivot-anchor-floor');
    const [a, b] = t.roots();
    // the anchor point is (0.5, 0.5, 0.5): every root shifts by minus that
    expect(a!.position.toArray()).toEqual([expect.closeTo(-0.3), expect.closeTo(0), expect.closeTo(-0.2)]);
    expect(b!.position.toArray()).toEqual([expect.closeTo(0.1), expect.closeTo(0.4), expect.closeTo(-0.4)]);
    expect(t.marker).toHaveBeenLastCalledWith(true);
    expect(q('editor-pending')!.textContent).toBe('1 part has unapplied changes');
  });

  it('Discard restores the root transforms exactly and hides the marker', async () => {
    const t = await mount();
    await t.open();
    const roots = t.roots();
    t.pick('pivot-anchor-floor');
    t.type('pivot-move-y', '2');
    expect(positions(roots)).not.toEqual(ROOT_POSITIONS);
    q<HTMLButtonElement>('edit-discard')!.click();
    await flush();
    expect(positions(roots)).toEqual(ROOT_POSITIONS);
    expect(t.marker).toHaveBeenLastCalledWith(false);
    expect(t.start).not.toHaveBeenCalled();
  });

  it('Apply starts the run with factor, offset, roots, anchor and move', async () => {
    const t = await mount();
    await t.open();
    t.pick('pivot-anchor-floor');
    t.type('pivot-move-x', '1');
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).toHaveBeenCalledTimes(1);
    const input = t.start.mock.calls[0]![0] as { placement?: unknown };
    expect(input.placement).toEqual({ factor: 1, offset: [0.5, -0.5, -0.5], roots: [0, 1, 2], anchor: { kind: 'floor' }, move: [1, 0, 0] });
    expect(t.marker).toHaveBeenLastCalledWith(false);
  });

  it('Keep original with no move adds no placement to the run', async () => {
    const t = await mount();
    q<HTMLButtonElement>('opt-preview')!.click();
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.start.mock.calls[0]![0]).not.toHaveProperty('placement');
  });

  it('disables both controls with the refusal reason', async () => {
    const t = await mount({ json: { animations: [{ channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }], samplers: [] }] } });
    await t.open();
    expect(q<HTMLInputElement>('pivot-anchor-floor')!.disabled).toBe(true);
    expect(q<HTMLInputElement>('pivot-move-x')!.disabled).toBe(true);
    expect(q('pivot-block')!.textContent).toContain('Leg');
    expect(t.roots().map((r) => r.position.toArray())).toEqual(ROOT_POSITIONS);
  });

  it('disables both controls when the bounds are not exact', async () => {
    const t = await mount({ bounds: { ...BOUNDS, approximate: true } });
    await t.open();
    expect(q<HTMLInputElement>('pivot-anchor-floor')!.disabled).toBe(true);
    expect(q<HTMLInputElement>('pivot-move-y')!.disabled).toBe(true);
    expect(q('pivot-block')!.hidden).toBe(false);
  });

  it('the floor hint opens the editor and expands the pivot group without applying anything', async () => {
    setDestination({ id: 'web-ar' });
    const t = await mount();
    expect(q('tab-edit')).toBeNull();
    q<HTMLButtonElement>('opt-floor-hint-reveal')!.click();
    await flush();
    expect(q('tab-edit')).not.toBeNull();
    expect(q('panel-edit')!.contains(q('pivot-details'))).toBe(true);
    expect(q<HTMLDetailsElement>('pivot-details')!.open).toBe(true);
    expect(t.start).not.toHaveBeenCalled();
    expect(t.roots().map((r) => r.position.toArray())).toEqual(ROOT_POSITIONS);
  });
});