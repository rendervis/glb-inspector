// @vitest-environment jsdom
// Auto-match texture scale wiring (Requirements 14.2-14.5, 14.11): every tiled part sharing a base-colour texture ends at the group's median density on both axes; baked parts are skipped with their reason; the match is preview-only until Apply.
import { BufferAttribute, BufferGeometry, Group, Mesh } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import type { AnalysisSession } from './analysisSession';
import type { InspectorController, OptimizedPreview, PreviewVariant } from './controller';
import { setupOptimize } from './optimizeWiring';
import type { WorkerPort } from './optimize/protocol';
import type { SimplifyReply, SimplifyRequest, SimplifyRunner } from './optimize/simplifyProtocol';
import { computeAutoMatch } from './optimize/autoMatch';
import { readSourceModel } from './analysis/source';
import { resolveBuffers } from './analysis/accessors';
import { parseGlbContainer } from './glb';
import { DEFAULT_BUDGETS } from './settings';
import { InspectorView } from './ui/inspectorView';
import { SelectionStore } from './ui/selection';

// One 1 m square per mesh sharing one 1024 px base-colour texture. UV extent 2 -> 0.5 m per UV unit -> 2048 px/m; extent 4 -> 4096 px/m;
// extent 1 (inside 0-1) is a baked mapping.
// Mesh 3 uses a second texture (same pixels, other image) that nobody else shares.
const EXTENTS = [2, 4, 1, 3];
const OWN_TEXTURE_MESH = 3;
const uvOf = (e: number) => [0, 0, e, 0, 0, e, e, e];

function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(40);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w); dv.setUint32(20, h);
  return b;
}

function makeGlb(extents: number[], withTexture = true): ArrayBuffer {
  const n = extents.length;
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const indices = new Uint16Array([0, 1, 2, 2, 1, 3, 0, 0]); // 12 bytes + 4 padding
  const png = pngHeader(1024, 1024);
  const bin = new Uint8Array(48 + 16 + 32 * n + 40);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), 48);
  extents.forEach((e, i) => bin.set(new Uint8Array(new Float32Array(uvOf(e)).buffer), 64 + 32 * i));
  bin.set(png, 64 + 32 * n);
  const views: unknown[] = [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 12 }];
  const accessors: unknown[] = [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR' }];
  extents.forEach((_, i) => { views.push({ buffer: 0, byteOffset: 64 + 32 * i, byteLength: 32 }); accessors.push({ bufferView: 2 + i, componentType: 5126, count: 4, type: 'VEC2' }); });
  views.push({ buffer: 0, byteOffset: 64 + 32 * n, byteLength: 40 });
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: bin.length }], bufferViews: views, accessors,
    materials: [{ pbrMetallicRoughness: withTexture ? { baseColorTexture: { index: 0 } } : {} }, { pbrMetallicRoughness: { baseColorTexture: { index: 1 } } }],
    textures: [{ source: 0 }, { source: 1 }], images: [{ bufferView: 2 + n, mimeType: 'image/png' }, { bufferView: 2 + n, mimeType: 'image/png' }],
    meshes: extents.map((_, i) => ({ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 2 + i }, indices: 1, material: i === OWN_TEXTURE_MESH ? 1 : 0 }] })),
    nodes: extents.map((_, i) => ({ mesh: i, name: ['Top', 'Leg', 'Atlas', 'Lone'][i] ?? `P${i}` })), scenes: [{ nodes: extents.map((_, i) => i) }], scene: 0,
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
      EXTENTS.forEach((e) => {
        const g = new BufferGeometry();
        g.setAttribute('position', new BufferAttribute(new Float32Array(12), 3));
        g.setAttribute('uv', new BufferAttribute(new Float32Array(uvOf(e)), 2));
        g.setIndex(new BufferAttribute(Uint32Array.from([0, 1, 2, 2, 1, 3]), 1));
        scene.add(new Mesh(g));
        geometries.push(g);
      });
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

const flush = () => new Promise((r) => setTimeout(r, 0));
const q = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
const uvArr = (g: BufferGeometry) => Array.from((g.getAttribute('uv') as BufferAttribute).array);

async function mount() {
  document.body.innerHTML = new DOMParser().parseFromString(indexHtml, 'text/html').body.innerHTML;
  (document.getElementById('optimize-strip') as HTMLElement).scrollIntoView = vi.fn();
  const c = fakeController(makeGlb(EXTENTS));
  const selection = new SelectionStore();
  const analysis = { getState: () => ({ status: 'done', measurements: { outcomes: {}, metrics: null } }), subscribe: () => () => undefined } as unknown as AnalysisSession;
  const port: WorkerPort<SimplifyRequest, SimplifyReply> = { post: () => undefined, onReply: () => undefined, onFail: () => undefined, terminate: () => undefined };
  const runner: SimplifyRunner = { simplifyWorker: () => port };
  const toast = vi.fn();
  const wiring = setupOptimize({ controller: c.controller as unknown as InspectorController, analysis, budgets: () => DEFAULT_BUDGETS, inspector: new InspectorView(document.getElementById('inspector')!, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() }), toast, onVariantChange: vi.fn(), selection, viewMode: () => 'uv', simplifyRunner: runner });
  const start = vi.spyOn(wiring.session, 'start').mockReturnValue({ started: false } as never);
  return { ...c, selection, start, toast };
}

afterEach(() => { document.body.replaceChildren(); });

describe('computeAutoMatch', () => {
  const parsed = parseGlbContainer(makeGlb(EXTENTS));
  if (!parsed.ok) throw new Error('fixture');
  const { json, binChunk } = parsed.container;
  const ctx = { model: readSourceModel(json), buffers: resolveBuffers(json, binChunk ? new Uint8Array(makeGlb(EXTENTS).slice(binChunk.offset, binChunk.offset + binChunk.length)) : null), textureSize: () => ({ w: 1024, h: 1024 }) };

  it('matches every tiled part of a texture group to ONE median density on both axes, and skips baked', () => {
    const r = computeAutoMatch({ ...ctx, mesh: 0 });
    // Top (2048 px/m) and Leg (4096 px/m) share a texture: both end at the median of the two, 3072 px/m.
    expect(r.reference.source).toBe('parts');
    expect(r.reference.densityPxM).toBeCloseTo(3072);
    expect(r.reference.sourceParts).toEqual(['Top', 'Leg']);
    const by = (n: string) => r.changed.find((c) => c.name === n)!;
    expect(r.changed.map((c) => c.name).sort()).toEqual(['Leg', 'Lone', 'Top']);
    expect(by('Top').scaleU).toBeCloseTo(1.5);
    expect(by('Top').scaleV).toBeCloseTo(1.5);
    expect(by('Top').repeatSize.u).toBeCloseTo(1 / 3);
    expect(by('Leg').scaleU).toBeCloseTo(0.75);
    expect(by('Leg').scaleV).toBeCloseTo(0.75);
    expect(by('Top').referenceDensityPxM).toBeCloseTo(3072);
    expect(by('Leg').referenceDensityPxM).toBeCloseTo(3072);
    // Resulting density (1024 px / (0.5 m per UV unit / scale)) is 3072 on both axes for each member.
    expect(2048 * by('Top').scaleU).toBeCloseTo(3072);
    expect(4096 * by('Leg').scaleV).toBeCloseTo(3072);
    // Lone has no sibling on its texture: 3072 px/m goes to the 512 px/m default.
    expect(by('Lone').scaleU).toBeCloseTo(512 / 3072);
    expect(by('Lone').referenceDensityPxM).toBe(512);
    expect(r.skipped.map((s) => [s.mesh, s.name])).toEqual([[2, 'Atlas']]);
    expect(r.skipped[0]!.reason).not.toBe('');
  });

  it('a three-part group ends uniform at the median', () => {
    const g = makeGlb([2, 4, 8]); // 2048, 4096, 8192 px/m, all on texture 0 (own-texture mesh index 3 is absent)
    const p = parseGlbContainer(g);
    if (!p.ok) throw new Error('fixture');
    const bc = p.container.binChunk!;
    const r = computeAutoMatch({ model: readSourceModel(p.container.json), buffers: resolveBuffers(p.container.json, new Uint8Array(g.slice(bc.offset, bc.offset + bc.length))), mesh: 0, textureSize: ctx.textureSize });
    expect(r.reference.densityPxM).toBeCloseTo(4096);
    expect(r.reference.sourceParts).toEqual(['Leg']);
    const dens = [2048, 4096, 8192];
    const after = ['Top', 'Leg', 'Atlas'].map((n, i) => dens[i]! * (r.changed.find((c) => c.name === n)?.scaleU ?? 1));
    after.forEach((d) => expect(d).toBeCloseTo(4096));
  });
  it('a part already at its reference is not listed as changed', () => {
    const same = parseGlbContainer(makeGlb([2, 2]));
    if (!same.ok) throw new Error('fixture');
    const g = makeGlb([2, 2]);
    const bc = same.container.binChunk!;
    const r = computeAutoMatch({ model: readSourceModel(same.container.json), buffers: resolveBuffers(same.container.json, new Uint8Array(g.slice(bc.offset, bc.offset + bc.length))), mesh: 0, textureSize: ctx.textureSize });
    expect(r.changed).toEqual([]);
  });

  it('a baked target is not changed unless Edit anyway', () => {
    const r = computeAutoMatch({ ...ctx, mesh: 2 });
    expect(r.changed.some((c) => c.mesh === 2)).toBe(false);
    expect(r.skipped).toContainEqual(expect.objectContaining({ mesh: 2 }));
    expect(computeAutoMatch({ ...ctx, mesh: 2, editAnyway: true }).changed.some((c) => c.mesh === 2)).toBe(true);
  });
});
describe('Auto-match in the editor wiring', () => {
  it('previews every changed part only, and Apply hands one matrix per changed part to the run', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 0, label: 'Top' });
    q<HTMLButtonElement>('opt-edit-detail')!.click();
    await flush();
    q<HTMLButtonElement>('uv-auto-match')!.click();
    expect(uvArr(t.geometries[0]!)).toEqual(uvOf(2).map((x) => x * 1.5)); // preview only, on the selected part
    expect(uvArr(t.geometries[1]!)).toEqual(uvOf(4).map((x) => x * 0.75)); // and on a part that is not selected
    expect(uvArr(t.geometries[2]!)).toEqual(uvOf(1)); // baked: untouched
    expect(uvArr(t.geometries[3]!)[2]).toBeCloseTo(3 * (512 / 3072), 5);
    expect(t.start).not.toHaveBeenCalled();
    expect(q('editor-pending')!.textContent).toBe('3 parts have unapplied changes');
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).toHaveBeenCalledTimes(1);
    const ops = [...t.start.mock.calls[0]![0].uvEdits!].sort((a, b) => a.mesh - b.mesh);
    expect(ops.map((o) => o.mesh)).toEqual([0, 1, 3]);
    expect(ops[0]!.matrix.map((x) => x + 0)).toEqual([1.5, 0, 0, 0, 1.5, 0, 0, 0, 1]);
    expect(ops[1]!.matrix[0]).toBeCloseTo(0.75);
  });
  it('a baked part stays untouched while the tiled parts are still matched', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 2, label: 'Atlas' });
    q<HTMLButtonElement>('opt-edit-detail')!.click();
    await flush();
    q<HTMLButtonElement>('uv-auto-match')!.click();
    expect(uvArr(t.geometries[2]!)).toEqual(uvOf(1));
    expect(uvArr(t.geometries[0]!)).toEqual(uvOf(2).map((x) => x * 1.5));
    expect(q('editor-pending')!.textContent).toBe('3 parts have unapplied changes');
  });
});
