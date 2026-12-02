// @vitest-environment jsdom
// Task 21.2 (Requirement 17, tests for 17.13): the version-rule sequence, driven at the wiring level (setupOptimize, the real strip, dock,
// edit session and OptimizeSession) with the REAL transform engine, resize/encode (sharp codec), analysis, semantic comparison and verifier
// running in this process. Only the Worker boundary and the 3D scene are replaced.
// Order: Original -> Create optimized copy (Budgets settings O1) -> edit on the copy -> "Optimize" -> back to the Original -> Create again.
// The new modules (copyRecord.ts, shownSource) do not exist yet: the test uses only the existing public surface (strip buttons,
// session results, controller.getOptimized, downloads). It is written against the owner's rules and FAILS on the current code.
// **Validates: Requirements 17.1, 17.3, 17.6, 17.7, 17.9, 17.10, 17.11, 17.13**
import { BufferAttribute, BufferGeometry, Group, Mesh, Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../../index.html?raw';
import { gradientPng } from '../../scripts/fixtures.mjs';
import { packGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { readFloatAccessor, readIndexAccessor, resolveBuffers } from '../analysis/accessors';
import { imageBytes } from '../analysis/images';
import { measureGlb } from '../analysis/measure';
import { readSourceModel } from '../analysis/source';
import type { Measurements } from '../analysis/types';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { AnalysisSession } from '../analysisSession';
import type { InspectorController, OptimizedPreview, PreviewVariant } from '../controller';
import { setDestination } from '../destinationState';
import { parseGlbContainer } from '../glb';
import { setupOptimize } from '../optimizeWiring';
import { DEFAULT_BUDGETS, type Budgets } from '../settings';
import { formatBytes } from '../sizeCheck';
import { InspectorView } from '../ui/inspectorView';
import { SelectionStore } from '../ui/selection';
import type { WorkerPort } from './protocol';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { encodeImage, resizeImage } from './resizeCore';
import { scanGlb, optimizeGlb } from './transform';
import { makeSimplifyFunction } from './simplifyPlan';
import type { MeshoptSimplifierLike } from './simplify';
import type { SimplifyReply, SimplifyRequest, SimplifyRunner } from './simplifyProtocol';
import { FakePort, sharpCodec } from './testKit';
import { listTextureRows } from './textureUsage';
import { loadMeshopt } from '../codecs/meshopt';

// ---- the Worker boundary: modules the wiring imports are replaced by in-process equivalents (delegating to `hooks` at call time) ----
const hooks = vi.hoisted(() => ({ runner: null as unknown as OptimizeRunner }));
vi.mock('./runner', async () => {
  const { compareBuffers } = await import('./semantics');
  return {
    workerRunner: { resizeWorker: () => hooks.runner.resizeWorker(), transformWorker: () => hooks.runner.transformWorker() },
    resizeCapabilityProblem: () => null,
    compareInWorker: async (a: ArrayBuffer, b: ArrayBuffer, expected: never) => compareBuffers(a, b, expected),
  };
});
vi.mock('../analysis/workerRunner', async () => {
  const { measureGlb: measure } = await import('../analysis/measure');
  const { runKhronosValidator: validate } = await import('../analysis/validatorAdapter');
  return {
    startWorkerAnalysis: (buffer: ArrayBuffer) => {
      let cancelled = false;
      return { result: measure(buffer, { validate, isCancelled: () => cancelled }), cancel: () => { cancelled = true; } };
    },
  };
});

// ---- the fixture: two tiled grids (Top: UV 0..3, 256 px texture; Shelf: UV 0..1) under one root, lifted 0.2 m off the floor ----
const N = 16;
function grid(size: number, y: number, repeat: number) {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) { positions.push((i / N - 0.5) * size, y, (j / N - 0.5) * size); uvs.push((i / N) * repeat, (j / N) * repeat); }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const a = j * (N + 1) + i, b = a + 1, c = a + N + 1, d = c + 1; indices.push(a, c, b, b, c, d); }
  return { positions: Float32Array.from(positions), uvs: Float32Array.from(uvs), indices: Uint16Array.from(indices) };
}
function makeGlb(): ArrayBuffer {
  const chunks: Uint8Array[] = [];
  const views: Array<{ buffer: 0; byteOffset: number; byteLength: number; target?: number }> = [];
  let offset = 0;
  const add = (bytes: Uint8Array, target?: number) => {
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, ...(target ? { target } : {}) });
    const padded = new Uint8Array(Math.ceil(bytes.byteLength / 4) * 4);
    padded.set(bytes);
    chunks.push(padded);
    offset += padded.byteLength;
    return views.length - 1;
  };
  const accessors: unknown[] = [];
  const meshes: unknown[] = [];
  for (const [name, g] of [['Top', grid(0.6, 0.7, 3)], ['Shelf', grid(0.5, 0.2, 1)]] as const) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < g.positions.length; k++) { min[k % 3] = Math.min(min[k % 3]!, g.positions[k]!); max[k % 3] = Math.max(max[k % 3]!, g.positions[k]!); }
    const p = accessors.length;
    accessors.push({ bufferView: add(new Uint8Array(g.positions.buffer), 34962), componentType: 5126, count: g.positions.length / 3, type: 'VEC3', min, max });
    accessors.push({ bufferView: add(new Uint8Array(g.uvs.buffer), 34962), componentType: 5126, count: g.uvs.length / 2, type: 'VEC2' });
    accessors.push({ bufferView: add(new Uint8Array(g.indices.buffer), 34963), componentType: 5123, count: g.indices.length, type: 'SCALAR' });
    meshes.push({ name: `${name}Mesh`, primitives: [{ attributes: { POSITION: p, TEXCOORD_0: p + 1 }, indices: p + 2, material: 0 }] });
  }
  const png = add(new Uint8Array(gradientPng(256, 256)));
  const bin = new Uint8Array(offset);
  let at = 0;
  for (const c of chunks) { bin.set(c, at); at += c.byteLength; }
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: bin.byteLength }], bufferViews: views, accessors, meshes,
    materials: [{ name: 'Wood', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.6 } }],
    textures: [{ source: 0, sampler: 0 }], images: [{ name: 'wood', bufferView: png, mimeType: 'image/png' }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    nodes: [{ name: 'Root', children: [1, 2] }, { name: 'Top', mesh: 0 }, { name: 'Shelf', mesh: 1 }], scenes: [{ nodes: [0] }], scene: 0,
  };
  return toArrayBuffer(packGlb(json, bin)) as ArrayBuffer;
}

// ---- reading a GLB back: the numbers the owner's rules are about ----
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function readGlb(bytes: ArrayBuffer | Uint8Array) {
  const ab = bytes instanceof Uint8Array ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) : bytes;
  const parsed = parseGlbContainer(ab);
  if (!parsed.ok) throw new Error('not a GLB');
  const { json: raw, binChunk } = parsed.container;
  const json = raw as Json;
  const buffers = resolveBuffers(raw, binChunk ? new Uint8Array(ab, binChunk.offset, binChunk.length) : null);
  const float = (a: number) => { const r = readFloatAccessor(raw, buffers, a); if (!r.ok) throw new Error(r.reason); return Array.from(r.data); };
  const part = (mesh: string) => {
    const prim = (json.meshes as Json[]).find((m) => m.name === `${mesh}Mesh`)!.primitives[0];
    const idx = readIndexAccessor(raw, buffers, prim.indices);
    if (!idx.ok) throw new Error(idx.reason);
    return { positions: float(prim.attributes.POSITION), uv: float(prim.attributes.TEXCOORD_0), triangles: idx.data.length / 3 };
  };
  const images = readSourceModel(raw).images;
  const rows = listTextureRows(raw, (i) => (images[i] ? imageBytes(raw, buffers, images[i]!) : null));
  const rootY = ((json.nodes[0].translation as number[] | undefined) ?? [0, 0, 0])[1]!;
  const top = part('Top'), shelf = part('Shelf');
  const ys = [...top.positions, ...shelf.positions].filter((_, i) => i % 3 === 1);
  return { top, shelf, textureSide: Math.max(rows[0]!.width ?? 0, rows[0]!.height ?? 0), rootY, worldMinY: rootY + Math.min(...ys), triangles: top.triangles + shelf.triangles };
}
const same = (a: ArrayBuffer | Uint8Array, b: ArrayBuffer | Uint8Array) => {
  const x = a instanceof Uint8Array ? a : new Uint8Array(a), y = b instanceof Uint8Array ? b : new Uint8Array(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
const closeAll = (got: number[], want: number[]) => { expect(got.length).toBe(want.length); got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 5)); };

// ---- the fake controller: keeps the opened bytes and the one attached preview; the preview scene is built from the bytes it is given ----
function previewScene(bytes: ArrayBuffer) {
  const parsed = parseGlbContainer(bytes);
  if (!parsed.ok) throw new Error('not a GLB');
  const { json: raw, binChunk } = parsed.container;
  const json = raw as Json;
  const buffers = resolveBuffers(raw, binChunk ? new Uint8Array(bytes, binChunk.offset, binChunk.length) : null);
  const scene = new Group();
  const nodeObjects = new Map<number, Object3D>();
  const primitives: Array<{ object: Object3D; node: number; mesh: number; primitive: number; material: null }> = [];
  (json.nodes as Json[]).forEach((n, node) => {
    let object: Object3D;
    if (n.mesh !== undefined) {
      const prim = json.meshes[n.mesh].primitives[0];
      const g = new BufferGeometry();
      const pos = readFloatAccessor(raw, buffers, prim.attributes.POSITION), uv = readFloatAccessor(raw, buffers, prim.attributes.TEXCOORD_0), idx = readIndexAccessor(raw, buffers, prim.indices);
      if (!pos.ok || !uv.ok || !idx.ok) throw new Error('unreadable preview');
      g.setAttribute('position', new BufferAttribute(Float32Array.from(pos.data), 3));
      g.setAttribute('uv', new BufferAttribute(Float32Array.from(uv.data), 2));
      g.setIndex(new BufferAttribute(Uint32Array.from(idx.data), 1));
      object = new Mesh(g);
      primitives.push({ object, node, mesh: n.mesh, primitive: 0, material: null });
    } else object = new Group();
    if (n.translation) object.position.set(n.translation[0], n.translation[1], n.translation[2]);
    nodeObjects.set(node, object);
  });
  (json.nodes as Json[]).forEach((n, node) => { for (const c of n.children ?? []) nodeObjects.get(node)!.add(nodeObjects.get(c)!); });
  for (const root of json.scenes[0].nodes as number[]) scene.add(nodeObjects.get(root)!);
  return { scene, nodeObjects, primitives };
}
function fakeController(buffer: ArrayBuffer) {
  let optimized: OptimizedPreview | null = null;
  let variant: PreviewVariant = 'original';
  const listeners = new Set<(v: PreviewVariant, o: OptimizedPreview | null) => void>();
  const emit = () => listeners.forEach((l) => l(variant, optimized));
  const clearOptimized = vi.fn(() => { if (!optimized) return; optimized = null; variant = 'original'; emit(); });
  const controller = {
    getState: () => ({ status: 'ready', fileName: 'table.glb', fileSize: buffer.byteLength, buffer }) as never,
    shownSource: () => (variant === 'optimized' && optimized ? { kind: 'copy' as const, variant, bytes: optimized.buffer, fileName: optimized.fileName, fileSize: optimized.fileSize } : { kind: 'original' as const, variant: 'original' as const, bytes: buffer, fileName: 'table.glb', fileSize: buffer.byteLength }) as never,
    getOptimized: () => optimized,
    getVariant: () => variant,
    setVariant: (v: PreviewVariant) => { if (v === 'optimized' && !optimized) return; variant = v; emit(); },
    attachOptimized: vi.fn(async (b: ArrayBuffer, name: string) => {
      clearOptimized();
      const { scene, nodeObjects, primitives } = previewScene(b);
      optimized = { fileName: name, fileSize: b.byteLength, scene, buffer: b, model: { scene, index: { nodeObjects, primitives, droppedTextures: [] }, loaderErrors: [] } } as never;
      emit();
      return optimized!;
    }),
    clearOptimized,
    subscribe: (l: (s: { status: string }) => void) => { queueMicrotask(() => l({ status: 'ready' })); return () => undefined; }, // the wiring probes resizing when the model is ready
    subscribePreview: (l: (v: PreviewVariant, o: OptimizedPreview | null) => void) => { listeners.add(l); return () => listeners.delete(l); },
  };
  return controller;
}

// ---- the in-process engine behind the worker ports ----
let simplifier: MeshoptSimplifierLike | null = null;
const control = { failNextTransform: false };
/** The wiring spreads the port it gets ({ ...port }), which drops class methods: hand it plain function properties. */
const plain = <Q, R>(p: FakePort<Q, R>): WorkerPort<Q, R> => ({ post: (m) => p.post(m), onReply: (cb) => p.onReply(cb), onFail: (cb) => p.onFail(cb), terminate: () => p.terminate() });
function engine(): OptimizeRunner {
  const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  return {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      port.post = (m) => {
        void (async () => {
          await Promise.resolve();
          if (m.type === 'scan') { const s = scanGlb(new Uint8Array(m.bytes)); port.emit(s.ok ? { type: 'scan-ok' } : { type: 'scan-refused', error: s.error }); return; }
          if (m.type !== 'transform') return;
          if (control.failNextTransform) { control.failNextTransform = false; port.emit({ type: 'failed', error: { kind: 'transform-failed', message: 'injected failure' } }); return; }
          const resizedImages = new Map(m.resized.map((r) => [r.index, { bytes: new Uint8Array(r.bytes), mimeType: r.mimeType, width: r.width, height: r.height, fromBytes: r.fromBytes }] as const));
          const simplify = m.simplify ? makeSimplifyFunction(simplifier!, { maxDeviationM: m.simplify.maxDeviationM, budget: m.simplify.budget, perMesh: new Map(m.simplify.perMesh ?? []) }) : undefined;
          const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, resizedImages, compression: m.compression ?? 'none', ...(m.placement ? { placement: m.placement } : {}), ...(m.uvEdits && m.uvEdits.length > 0 ? { uvEdits: m.uvEdits } : {}), ...(simplify ? { simplify } : {}) });
          if (!r.ok) port.emit({ type: 'failed', error: r.error });
          else port.emit({ type: 'transformed', bytes: ab(r.output), report: r.report });
        })();
      };
      return plain(port);
    },
    resizeWorker: () => {
      const port = new FakePort<ResizeRequest, ResizeReply>();
      port.post = (m) => {
        void (async () => {
          await Promise.resolve();
          if (m.type === 'probe') { port.emit({ type: 'probe-result', ok: true, webp: false }); return; }
          if (m.type === 'encode') {
            const j = m.job;
            const out = await encodeImage(sharpCodec, { ...j, bytes: new Uint8Array(j.bytes) }, { onDecoded: (width, height) => port.emit({ type: 'decoded', id: m.id, width, height }) });
            if (out.kind === 'unchanged') port.emit({ type: 'encode-result', id: m.id, imageIndex: j.imageIndex, kind: 'unchanged', reason: out.reason });
            else port.emit({ type: 'encode-result', id: m.id, imageIndex: j.imageIndex, kind: 'encoded', bytes: ab(out.bytes), mimeType: out.mimeType, width: out.width, height: out.height, measured: out.measured, fromBytes: out.fromBytes, fromMime: out.fromMime });
            return;
          }
          if (m.type !== 'resize') return;
          const out = await resizeImage(sharpCodec, { bytes: new Uint8Array(m.bytes), mimeType: m.mimeType, maxDimension: m.maxDimension, mode: m.mode, declared: m.declared, maxPixels: m.maxPixels }, { onDecoded: (width, height) => port.emit({ type: 'decoded', id: m.id, width, height }) });
          if (out.kind === 'unchanged') port.emit({ type: 'unchanged', id: m.id, imageIndex: m.imageIndex, reason: out.reason });
          else port.emit({ type: 'result', id: m.id, imageIndex: m.imageIndex, bytes: ab(out.bytes), mimeType: out.mimeType, width: out.width, height: out.height, fromBytes: out.fromBytes, toBytes: out.toBytes });
        })();
      };
      return plain(port);
    },
  };
}

// ---- the page ----
const idle: WorkerPort<SimplifyRequest, SimplifyReply> = { post: () => undefined, onReply: () => undefined, onFail: () => undefined, terminate: () => undefined };
const previewRunner: SimplifyRunner = { simplifyWorker: () => idle };
const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const q = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
async function until(cond: () => boolean, what: string, ms = 90_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await flush(5); }
}
const debug = () => (window as unknown as { __optimizeDebug: { resizeJobs(): number; comparison(): Array<{ id: string; original: string; optimized: string }> | null } }).__optimizeDebug;

async function mount(budgets: Partial<Budgets>, mode: 'uv' | 'material' | 'wireframe' = 'uv') {
  hooks.runner = engine();
  simplifier ??= (await loadMeshopt()).MeshoptSimplifier as unknown as MeshoptSimplifierLike;
  document.body.innerHTML = new DOMParser().parseFromString(indexHtml, 'text/html').body.innerHTML;
  (document.getElementById('optimize-strip') as HTMLElement).scrollIntoView = vi.fn();
  window.confirm = vi.fn(() => true); // "Create again" over a copy with hand edits asks first; the user agrees
  const original = makeGlb();
  const originalBefore = original.slice(0);
  const measurements: Measurements = await measureGlb(original, { validate: runKhronosValidator });
  const controller = fakeController(original);
  const selection = new SelectionStore();
  const analysis = { getState: () => ({ status: 'done', measurements }), subscribe: () => () => undefined } as unknown as AnalysisSession;
  const toast = vi.fn();
  const live = { ...DEFAULT_BUDGETS, ...budgets };
  const wiring = setupOptimize({ controller: controller as unknown as InspectorController, analysis, budgets: () => live, inspector: new InspectorView(document.getElementById('inspector')!, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() }), toast, onVariantChange: vi.fn(), selection, viewMode: () => mode, simplifyRunner: previewRunner });
  await flush(30); // the resize capability probe answers
  const start = vi.spyOn(wiring.session, 'start'); // calls through: the real run
  const startedBytes = (call: number) => new Uint8Array(start.mock.calls[call]![0].bytes);

  /** Waits for a run that the last click started (or returns null when none started). */
  const finishRun = async (before: number) => {
    if (start.mock.calls.length === before) return null;
    await until(() => wiring.session.getState().status !== 'running', 'the run to end');
    await flush(20);
    const s = wiring.session.getState();
    if (s.status === 'failed') toast(`run failed: ${s.message}`); // visible in the assertion messages that print the toasts
    return s;
  };
  const press = async (id: string) => { const before = start.mock.calls.length; q<HTMLButtonElement>(id)!.click(); await flush(); return { before, state: await finishRun(before) }; };
  const showVariant = (v: 'original' | 'optimized') => { const r = q<HTMLInputElement>(`opt-variant-${v}`)!; r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); };
  const type = (id: string, value: number) => { const i = q<HTMLInputElement>(id)!; i.value = String(value); i.dispatchEvent(new Event('input', { bubbles: true })); };
  const copy = () => { const o = controller.getOptimized(); return o ? new Uint8Array(o.buffer) : null; };
  const open = async () => { q<HTMLButtonElement>('opt-edit-detail')!.click(); await flush(20); };
  const apply = async () => { const before = start.mock.calls.length; q<HTMLButtonElement>('edit-apply')!.click(); await flush(20); return { before, state: await finishRun(before) }; };
  return { controller, wiring, start, startedBytes, press, apply, open, showVariant, type, copy, selection, toast, original, originalBefore, budgets: live };
}

const label = () => q<HTMLButtonElement>('opt-preview')!.textContent;
const stripText = () => document.getElementById('strip-body')!.textContent ?? '';
const REPLACES = 'Replaces the current optimized copy.';

afterEach(() => { document.body.replaceChildren(); setDestination({ id: 'custom' }); control.failNextTransform = false; });

describe('geometry slider on the copy works relative to the shown copy (preview and Apply agree)', () => {
  it('Original 1024 -> 50 % = 512; on the copy 25 % -> 128, then 50 % reduces again', async () => {
    const t = await mount({ maxTextureDimension: 8192 }, 'wireframe');
    expect(readGlb(t.original).triangles).toBe(1024);
    const drag = (percent: number) => { const s = q<HTMLInputElement>('edit-ratio')!; s.value = String(percent); s.dispatchEvent(new Event('input')); };
    const near = (n: number, target: number) => Math.abs(n - target) <= Math.max(8, target * 0.06);

    await t.open();
    drag(50);
    const first = await t.apply();
    expect(first.state?.status, `Apply did not run (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    const bytes1 = t.copy()!;
    const c1 = readGlb(bytes1);
    expect(near(c1.triangles, 512), `50 % of 1024 gave ${c1.triangles}`).toBe(true);

    await t.open();
    drag(25);
    const second = await t.apply();
    expect(second.state?.status, `Apply on the copy did not run (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    expect.soft(same(t.startedBytes(second.before), bytes1), 'the run starts from the shown copy').toBe(true);
    const c2 = readGlb(t.copy()!);
    expect(near(c2.triangles, c1.triangles * 0.25), `25 % of the copy (${c1.triangles}) gave ${c2.triangles}; 256 would mean Original-relative`).toBe(true);

    expect(same(t.original, t.originalBefore)).toBe(true);
  }, 240_000);

  it('Original 1024 -> 50 % = 512; on the copy 50 % reduces again to 256 (not "Nothing changed")', async () => {
    const t = await mount({ maxTextureDimension: 8192 }, 'wireframe');
    const drag = (percent: number) => { const s = q<HTMLInputElement>('edit-ratio')!; s.value = String(percent); s.dispatchEvent(new Event('input')); };
    const near = (n: number, target: number) => Math.abs(n - target) <= Math.max(8, target * 0.06);
    await t.open();
    drag(50);
    expect((await t.apply()).state?.status).toBe('done');
    const c1 = readGlb(t.copy()!);
    await t.open();
    drag(50);
    const again = await t.apply();
    expect(t.toast.mock.calls.flat(), 'not "Nothing changed"').not.toContain('Nothing changed, so there is nothing to apply.');
    expect(again.state?.status, `toasts: ${JSON.stringify(t.toast.mock.calls)}`).toBe('done');
    const c2 = readGlb(t.copy()!);
    expect(near(c2.triangles, c1.triangles * 0.5), `50 % of the copy (${c1.triangles}) gave ${c2.triangles}`).toBe(true);
  }, 240_000);
});

describe('the editor Apply applies only the edits; Budgets apply on "Optimize"', () => {
  it('UV edit from the Original: the copy keeps texture size and triangles; Optimize then applies Budgets and keeps the UV once', async () => {
    const t = await mount({ maxTriangles: 400, maxTextureDimension: 128 });
    const ref = readGlb(t.original);
    t.selection.set({ kind: 'node', node: 1, label: 'Top' });
    await t.open();
    t.type('uv-scale-u', 2);
    const applied = await t.apply();
    expect(applied.state?.status, `toasts: ${JSON.stringify(t.toast.mock.calls)}`).toBe('done');
    const c1 = readGlb(t.copy()!);
    expect(c1.textureSide, 'no Budgets texture limit in the editor Apply').toBe(ref.textureSide);
    expect(c1.triangles, 'no Budgets triangle limit in the editor Apply').toBe(ref.triangles);
    closeAll(c1.top.uv, ref.top.uv.map((v) => v * 2));
    expect(t.start.mock.calls[applied.before]![0].plan!.candidates.map((c) => c.label)).toEqual(['Your edits']);
    expect(label()).toBe('Optimize');
    expect(stripText(), 'a UV edit is never redone by Budgets: no warning').not.toMatch(/Optimize applies Budgets/);

    const optimized = await t.press('opt-preview');
    expect(optimized.state?.status).toBe('done');
    const c2 = readGlb(t.copy()!);
    expect(c2.textureSide).toBe(128);
    expect(c2.triangles).toBeLessThan(ref.triangles);
    expect(same(t.original, t.originalBefore)).toBe(true);
  }, 240_000);

  it('a hand reduction is kept by Apply; before Optimize the strip warns that the triangle limit will reduce those parts again', async () => {
    const t = await mount({ maxTriangles: 300, maxTextureDimension: 8192 }, 'wireframe');
    await t.open();
    const s = q<HTMLInputElement>('edit-ratio')!; s.value = '50'; s.dispatchEvent(new Event('input'));
    expect((await t.apply()).state?.status).toBe('done');
    const c1 = readGlb(t.copy()!);
    expect(Math.abs(c1.triangles - 512), 'exactly the hand reduction, not the 300-triangle limit').toBeLessThanOrEqual(32);
    expect(stripText()).toMatch(/Optimize applies Budgets to this copy\. The triangle limit in Budgets \(300\) will reduce triangles again, also on parts you reduced by hand/);
    const optimized = await t.press('opt-preview');
    expect(optimized.state?.status).toBe('done');
    expect(readGlb(t.copy()!).triangles).toBeLessThan(c1.triangles);
  }, 240_000);
});

describe('a failed Apply keeps the edits', () => {
  it('the run fails: the editor opens again with the same edit pending, and says why', async () => {
    const t = await mount({ maxTextureDimension: 8192 }, 'wireframe');
    await t.open();
    const s = q<HTMLInputElement>('edit-ratio')!; s.value = '50'; s.dispatchEvent(new Event('input'));
    control.failNextTransform = true;
    const applied = await t.apply();
    expect(applied.state?.status, 'no verified copy came out of the failing run').not.toBe('done');
    expect(t.wiring.session.currentResult(), 'no verified copy is kept').toBeNull();
    await until(() => q('tab-edit') !== null, 'the editor to open again', 30_000);
    await flush(50);
    expect(q('editor-pending')!.textContent).toBe('2 parts have unapplied changes'); // the whole-model 50 % on both parts, as before Apply
    expect(t.toast.mock.calls.flat().some((m) => typeof m === 'string' && /Your edits are kept in the editor/.test(m))).toBe(true);
    // Apply again (no failure now): the same reduction becomes the copy
    const again = await t.apply();
    expect(again.state?.status).toBe('done');
    expect(Math.abs(readGlb(t.copy()!).triangles - 512)).toBeLessThanOrEqual(32);
  }, 240_000);
});

describe('explicit edits work with cleanup switched off', () => {
  it('dedup, prune and texture encoding OFF: Reduce triangles 50 % -> Apply makes a verified copy (not "refused")', async () => {
    const t = await mount({ maxTextureDimension: 8192 }, 'wireframe');
    q<HTMLButtonElement>('opt-advanced')!.click();
    await flush();
    for (const id of ['opt-dedup', 'opt-prune', 'opt-encode']) {
      const box = q<HTMLInputElement>(id)!;
      if (box.checked) { box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true })); await flush(); }
      expect(q<HTMLInputElement>(id)!.checked, id).toBe(false);
    }
    await t.open();
    const s = q<HTMLInputElement>('edit-ratio')!; s.value = '50'; s.dispatchEvent(new Event('input'));
    const applied = await t.apply();
    expect(applied.state?.status, `state: ${JSON.stringify(applied.state && 'reason' in applied.state ? applied.state.reason : applied.state?.status)}`).toBe('done');
    const c = readGlb(t.copy()!);
    expect(Math.abs(c.triangles - 512)).toBeLessThanOrEqual(32);
  }, 240_000);
});

describe('version rules: Original -> Create copy -> edit on the copy -> Optimize -> Original -> Create again (R17.13)', () => {
  it('texture cap + UV edit: Create / Apply on the copy / Optimize / back to the Original / Create again', async () => {
    const t = await mount({ maxTextureDimension: 128 });
    const ref = readGlb(t.original);
    expect(ref.textureSide).toBe(256);

    // 1. Original shown -> "Create optimized copy" (O1: texture limit 128 px from Budgets)
    expect.soft(label()).toBe('Create optimized copy');
    const created = await t.press('opt-preview');
    expect(created.state?.status, `Create did not finish (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    const copy1 = t.copy()!;
    const c1 = readGlb(copy1);
    expect(c1.textureSide).toBe(128); // O1 applied once
    expect.soft(same(copy1, (t.wiring.session.currentResult()!).output)).toBe(true); // 17.9: the shown copy IS the session's result (one copy)
    const resizeAfterCreate = debug().resizeJobs();

    // 2. the copy is shown: "Optimize" label; edit a UV (scale x2 on Top) on the copy and Apply
    expect.soft(t.controller.getVariant()).toBe('optimized');
    expect.soft(label(), 'R17.5: the button reads "Optimize" while the copy is shown').toBe('Optimize');
    t.selection.set({ kind: 'node', node: 1, label: 'Top' });
    await t.open();
    t.type('uv-scale-u', 2);
    const applied = await t.apply();
    expect(applied.state?.status, `Apply did not run (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    expect.soft(same(t.startedBytes(applied.before), copy1), 'R17.7/12.2: Apply starts from the bytes of the shown copy, not from the Original').toBe(true);
    const copy2 = t.copy()!;
    const c2 = readGlb(copy2);
    closeAll(c2.top.uv, c1.top.uv.map((v) => v * 2)); // the UV matrix is applied exactly once, on top of the copy
    closeAll(c2.top.positions, c1.top.positions);
    closeAll(c2.shelf.uv, c1.shelf.uv);
    expect.soft(c2.textureSide).toBe(128);
    expect.soft(debug().resizeJobs(), 'the copy already is at the texture limit: Apply must not resize again').toBe(resizeAfterCreate);

    // 3. "Optimize" from the copy: starts from the copy's bytes, keeps the edit, applies nothing a second time
    expect.soft(label()).toBe('Optimize');
    const optimized = await t.press('opt-preview');
    expect.soft(optimized.before).toBeLessThan(t.start.mock.calls.length);
    const call = t.start.mock.calls[optimized.before]![0];
    expect.soft(same(t.startedBytes(optimized.before), copy2), 'R17.6: "Optimize" starts from the copy\'s bytes').toBe(true);
    expect.soft(call.uvEdits ?? [], 'R17.11: the UV edit is already in the copy and is not sent again').toEqual([]);
    expect.soft(debug().resizeJobs(), 'R17.11: a texture already at the limit is not resized again').toBe(resizeAfterCreate);
    const copy3 = t.copy();
    expect.soft(copy3, 'the copy stays (updated or unchanged), never lost').not.toBeNull();
    const c3 = readGlb(copy3!);
    closeAll(c3.top.uv, c2.top.uv); // kept once, not x4
    closeAll(c3.top.positions, c2.top.positions);
    expect.soft(c3.textureSide).toBe(128);
    expect.soft(t.wiring.session.currentResult(), 'the session result and the shown copy are the same version').not.toBeNull();
    expect.soft(same(copy3!, t.wiring.session.currentResult()!.output)).toBe(true);

    // 4. back to the Original: label, replace note, and the second Create contains none of the copy's edits
    t.showVariant('original');
    await flush();
    expect.soft(t.controller.getVariant()).toBe('original');
    expect.soft(label()).toBe('Create optimized copy');
    expect.soft(stripText(), 'R17.4').toContain(REPLACES);
    const again = await t.press('opt-preview');
    expect.soft(window.confirm, 'the copy has a hand UV edit: replacing it is confirmed first').toHaveBeenCalledWith(expect.stringMatching(/UV mapping on 1 part/));
    expect.soft(same(t.startedBytes(again.before), t.original), 'R17.3: Create starts from the Original').toBe(true);
    expect.soft(t.start.mock.calls[again.before]![0].uvEdits ?? [], 'R17.3: no operation that only the copy contains (the UV edit)').toEqual([]);
    expect.soft(again.state?.status).toBe('done');
    const copy4 = readGlb(t.copy()!);
    closeAll(copy4.top.uv, c1.top.uv); // identical to the reference copy made from the Original with O1 only
    closeAll(copy4.top.positions, c1.top.positions);
    expect.soft(copy4.textureSide).toBe(c1.textureSide);

    // R17.1: the Original was never modified
    expect.soft(same(t.original, t.originalBefore)).toBe(true);
  }, 240_000);

  it('simplification (Budgets triangle limit) + pivot edit on the copy: nothing moves or simplifies twice, Create again has no pivot', async () => {
    const t = await mount({ maxTriangles: 400, maxTextureDimension: 8192 }, 'material');
    const ref = readGlb(t.original);
    expect(ref.triangles).toBe(1024);
    expect(ref.worldMinY).toBeCloseTo(0.2, 5);

    const created = await t.press('opt-preview');
    expect(created.state?.status, `Create did not finish (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    const copy1 = t.copy()!;
    const c1 = readGlb(copy1);
    expect(c1.triangles, 'precondition: the Budgets limit simplified the copy').toBeLessThan(ref.triangles);
    expect(c1.worldMinY).toBeCloseTo(0.2, 5);

    // edit on the copy: pivot "Floor" (puts the lowest point on Y = 0) and Apply
    expect.soft(label()).toBe('Optimize');
    await t.open();
    q<HTMLButtonElement>('edit-tool-pivot')!.click(); // Pivot is its own tool in the Edit tab
    await flush();
    const floor = q<HTMLInputElement>('pivot-anchor-floor')!;
    floor.checked = true;
    floor.dispatchEvent(new Event('change', { bubbles: true }));
    const applied = await t.apply();
    expect(applied.state?.status, `Apply did not run (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    expect.soft(same(t.startedBytes(applied.before), copy1), 'R17.7/12.2: Apply starts from the bytes of the shown copy').toBe(true);
    const copy2 = t.copy()!;
    const c2 = readGlb(copy2);
    expect.soft(c2.worldMinY).toBeCloseTo(0, 4);
    expect.soft(c2.triangles, 'the copy was already at the triangle target: not simplified again').toBe(c1.triangles);
    // the statistics follow the new copy (17.9)
    const rows = debug().comparison()!;
    expect.soft(rows.find((r) => r.id === 'bytes')?.optimized).toBe(formatBytes(copy2.byteLength));
    expect.soft(rows.find((r) => r.id === 'triangles')?.optimized).toBe(c2.triangles.toLocaleString('en-US'));

    // "Optimize" from the copy: an already placed model moves by 0 m, nothing is simplified or moved twice
    const optimized = await t.press('opt-preview');
    expect.soft(same(t.startedBytes(optimized.before), copy2), 'R17.6: "Optimize" starts from the copy\'s bytes').toBe(true);
    const placement = t.start.mock.calls[optimized.before]![0].placement;
    expect.soft((placement?.offset ?? [0, 0, 0]).map((v: number) => Math.abs(v)), 'R17.11: placement is computed from the copy\'s bounds, so it moves by 0 m').toEqual([0, 0, 0].map(() => expect.closeTo(0, 6)));
    const c3 = readGlb(t.copy()!);
    expect.soft(c3.worldMinY).toBeCloseTo(0, 4);
    expect.soft(c3.rootY).toBeCloseTo(c2.rootY, 6);
    expect.soft(c3.triangles).toBe(c2.triangles);

    // back to the Original: the second Create has no placement and the reference geometry
    t.showVariant('original');
    await flush();
    expect.soft(stripText()).toContain(REPLACES);
    const again = await t.press('opt-preview');
    expect.soft(t.start.mock.calls[again.before]![0].placement, 'R17.3: no placement, which only the copy contains').toBeUndefined();
    const c4 = readGlb(t.copy()!);
    expect.soft(c4.worldMinY).toBeCloseTo(0.2, 5);
    expect.soft(c4.rootY).toBeCloseTo(c1.rootY, 6);
    expect.soft(c4.triangles).toBe(c1.triangles);
    expect.soft(same(t.original, t.originalBefore)).toBe(true);
  }, 240_000);

  it('a failed run and Discard keep the last valid copy; after success the download follows the updated copy', async () => {
    const t = await mount({ maxTextureDimension: 128 });
    const created = await t.press('opt-preview');
    expect(created.state?.status).toBe('done');
    const copy1 = t.copy()!;

    // Discard in the editor: the copy is byte-identical and still shown (R12.6, R17.10)
    t.selection.set({ kind: 'node', node: 1, label: 'Top' });
    await t.open();
    t.type('uv-scale-u', 3);
    q<HTMLButtonElement>('edit-discard')!.click();
    await flush(20);
    expect.soft(t.copy() && same(t.copy()!, copy1), 'Discard keeps the copy byte-identical').toBe(true);
    expect.soft(t.controller.getVariant()).toBe('optimized');

    // a failing run (R17.10): the last valid copy stays, still shown, still downloadable
    control.failNextTransform = true;
    const failed = await t.press('opt-preview');
    expect(['failed', 'unchanged'], 'the injected failure ends the run without a new copy (budget mode reports it as unchanged when the Original already meets the target)').toContain(failed.state?.status);
    expect.soft(t.copy(), 'R17.10: a failed run keeps the last valid copy attached').not.toBeNull();
    expect.soft(t.copy() && same(t.copy()!, copy1)).toBe(true);
    expect.soft(t.wiring.session.currentResult(), 'R17.10: the session still holds the last valid copy').not.toBeNull();
    expect.soft(t.controller.getVariant()).toBe('optimized');
    // R17.5/17.10: the label and the note describe the kept copy after the failed run
    expect.soft(label()).toBe('Optimize');
    expect.soft(stripText()).not.toContain(REPLACES);
    t.showVariant('original');
    await flush();
    expect.soft(label()).toBe('Create optimized copy');
    expect.soft(stripText()).toContain(REPLACES);
    t.showVariant('optimized');
    await flush();
    expect.soft(label()).toBe('Optimize');

    // a successful edit: the shown copy, the session result and the download are the same bytes
    t.selection.set({ kind: 'node', node: 1, label: 'Top' });
    await t.open();
    t.type('uv-scale-u', 2);
    const applied = await t.apply();
    expect(applied.state?.status, `Apply did not run (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toBe('done');
    const copy2 = t.copy()!;
    const blobs: Blob[] = [];
    const original = URL.createObjectURL;
    URL.createObjectURL = (b: Blob | MediaSource) => { blobs.push(b as Blob); return 'blob:copy'; };
    URL.revokeObjectURL = () => undefined;
    try {
      q<HTMLButtonElement>('opt-download')!.click();
    } finally { URL.createObjectURL = original; }
    expect(blobs, `the download link was not made (toasts: ${JSON.stringify(t.toast.mock.calls)})`).toHaveLength(1);
    const bytes = await new Promise<Uint8Array>((resolve) => { const fr = new FileReader(); fr.onload = () => resolve(new Uint8Array(fr.result as ArrayBuffer)); fr.readAsArrayBuffer(blobs[0]!); });
    expect.soft(same(bytes, copy2), 'R17.9: the download is the updated copy').toBe(true);
    expect.soft(debug().comparison()!.find((r) => r.id === 'bytes')?.optimized).toBe(formatBytes(copy2.byteLength));
  }, 240_000);

  it('Discard copy removes the copy: the label reads "Create optimized copy" and there is no replace note (R17.2, R17.4)', async () => {
    const t = await mount({ maxTextureDimension: 128 });
    expect((await t.press('opt-preview')).state?.status).toBe('done');
    expect.soft(label()).toBe('Optimize');
    q<HTMLButtonElement>('opt-advanced')!.click();
    await flush();
    q<HTMLButtonElement>('opt-discard')!.click();
    await flush(20);
    expect.soft(t.controller.getOptimized()).toBeNull();
    expect.soft(label()).toBe('Create optimized copy');
    expect.soft(stripText()).not.toContain(REPLACES);
  }, 240_000);
});
