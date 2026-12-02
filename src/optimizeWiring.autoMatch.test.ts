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
import { autoMatchChoices, computeAutoMatch, computeMatchToPart } from './optimize/autoMatch';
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

  // Densities: Top 2048, Leg 4096, Lone 3072 px/m; Atlas is baked (skipped).
  it('a selected part changes alone, matched to the median of the OTHER tiled parts', () => {
    const r = computeAutoMatch({ ...ctx, mesh: 0 });
    // others: Leg 4096 and Lone 3072 -> 3584 px/m
    expect(r.reference.densityPxM).toBeCloseTo(3584);
    expect(r.reference.sourceParts).toEqual(['Lone', 'Leg']);
    expect(r.changed.map((c) => c.name)).toEqual(['Top']);
    expect(r.changed[0]!.scaleU).toBeCloseTo(3584 / 2048);
    expect(r.changed[0]!.scaleV).toBeCloseTo(3584 / 2048);
    expect(r.skipped.map((s) => [s.mesh, s.name])).toEqual([[2, 'Atlas']]);
  });

  it('with no part selected every tiled part ends at ONE density (the median of all), baked parts skipped', () => {
    const r = computeAutoMatch({ ...ctx, mesh: null });
    expect(r.reference.densityPxM).toBeCloseTo(3072);
    expect(r.reference.sourceParts).toEqual(['Lone']);
    const by = (n: string) => r.changed.find((c) => c.name === n)!;
    expect(r.changed.map((c) => c.name).sort()).toEqual(['Leg', 'Top']); // Lone is already at 3072
    expect(2048 * by('Top').scaleU).toBeCloseTo(3072);
    expect(2048 * by('Top').scaleV).toBeCloseTo(3072);
    expect(4096 * by('Leg').scaleU).toBeCloseTo(3072);
    expect(r.changed.some((c) => c.name === 'Atlas')).toBe(false);
  });

  it('a three-part model with no selection ends uniform at the median', () => {
    const g = makeGlb([2, 4, 8]); // 2048, 4096, 8192 px/m
    const p = parseGlbContainer(g);
    if (!p.ok) throw new Error('fixture');
    const bc = p.container.binChunk!;
    const r = computeAutoMatch({ model: readSourceModel(p.container.json), buffers: resolveBuffers(p.container.json, new Uint8Array(g.slice(bc.offset, bc.offset + bc.length))), mesh: null, textureSize: ctx.textureSize });
    expect(r.reference.densityPxM).toBeCloseTo(4096);
    const dens = [2048, 4096, 8192];
    ['Top', 'Leg', 'Atlas'].forEach((n, i) => expect(dens[i]! * (r.changed.find((c) => c.name === n)?.scaleU ?? 1)).toBeCloseTo(4096));
  });

  it('parts already at the reference are not listed as changed', () => {
    const g = makeGlb([2, 2]);
    const same = parseGlbContainer(g);
    if (!same.ok) throw new Error('fixture');
    const bc = same.container.binChunk!;
    const r = computeAutoMatch({ model: readSourceModel(same.container.json), buffers: resolveBuffers(same.container.json, new Uint8Array(g.slice(bc.offset, bc.offset + bc.length))), mesh: null, textureSize: ctx.textureSize });
    expect(r.changed).toEqual([]);
  });

  it('matches the selected part to a CHOSEN reference part, and lists the parts that can be one', () => {
    const r = computeAutoMatch({ ...ctx, mesh: 0, reference: 1 }); // Top (2048) to Leg (4096)
    expect(r.reference.sourcePart).toBe('Leg');
    expect(r.changed.map((c) => c.name)).toEqual(['Top']);
    expect(2048 * r.changed[0]!.scaleU).toBeCloseTo(4096);
    expect(autoMatchChoices(ctx).map((c) => c.name)).toEqual(['Top', 'Leg', 'Lone']); // Atlas is baked: not a reference
  });

  it('Match to a part works without textures: the edited part gets the picked part\'s UV checker size', () => {
    const g = makeGlb(EXTENTS, false); // material 0 has no base-colour texture
    const p = parseGlbContainer(g);
    if (!p.ok) throw new Error('fixture');
    const bc = p.container.binChunk!;
    const c = { model: readSourceModel(p.container.json), buffers: resolveBuffers(p.container.json, new Uint8Array(g.slice(bc.offset, bc.offset + bc.length))), textureSize: ctx.textureSize };
    const r = computeMatchToPart({ ...c, mesh: 0, reference: 1 }); // Top: 0.5 m per UV unit, Leg: 0.25 m
    expect(r.reference.mode).toBe('uv');
    expect(r.changed[0]!.scaleU).toBeCloseTo(2);
    expect(r.changed[0]!.repeatSize.u).toBeCloseTo(0.25);
    expect(computeMatchToPart({ ...c, mesh: 0, reference: 0 }).changed).toEqual([]); // itself: nothing, with a reason
  });

  it('a typed target density wins over the median', () => {
    const r = computeAutoMatch({ ...ctx, mesh: 0, targetDensityPxM: 1024 }); // Top is at 2048 px/m
    expect(r.reference.densityPxM).toBe(1024);
    expect(r.changed[0]!.scaleU).toBeCloseTo(0.5);
  });

  it('a selected baked part is not changed unless Edit anyway', () => {
    expect(computeAutoMatch({ ...ctx, mesh: 2 }).changed).toEqual([]);
    const anyway = computeAutoMatch({ ...ctx, mesh: 2, editAnyway: true });
    expect(anyway.changed.map((c) => c.mesh)).toEqual([2]);
    expect(1024 * anyway.changed[0]!.scaleU).toBeCloseTo(3072); // matched to the median of the other three
  });
});
describe('Auto-match in the editor wiring', () => {
  it('with a part selected, only THAT part changes in the preview, and Apply sends one matrix for it', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 0, label: 'Top' });
    q<HTMLButtonElement>('opt-edit-detail')!.click();
    await flush();
    q<HTMLButtonElement>('uv-auto-match')!.click();
    const s = 3584 / 2048;
    uvArr(t.geometries[0]!).forEach((x, i) => expect(x).toBeCloseTo(uvOf(2)[i]! * s, 5));
    expect(uvArr(t.geometries[1]!)).toEqual(uvOf(4));
    expect(uvArr(t.geometries[2]!)).toEqual(uvOf(1));
    expect(uvArr(t.geometries[3]!)).toEqual(uvOf(3));
    expect(t.start).not.toHaveBeenCalled();
    expect(q('editor-pending')!.textContent).toBe('1 part has unapplied changes');
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect(t.start).toHaveBeenCalledTimes(1);
    const ops = t.start.mock.calls[0]![0].uvEdits!;
    expect(ops.map((o) => o.mesh)).toEqual([0]);
    expect(ops[0]!.matrix[0]).toBeCloseTo(s);
  });

  it('with no part selected the button is enabled and every tiled part gets the same density', async () => {
    const t = await mount();
    q<HTMLButtonElement>('opt-edit-detail')!.click();
    await flush();
    const button = q<HTMLButtonElement>('uv-auto-match')!;
    expect(button.disabled).toBe(false);
    button.click();
    uvArr(t.geometries[0]!).forEach((x, i) => expect(x).toBeCloseTo(uvOf(2)[i]! * 1.5, 5));
    uvArr(t.geometries[1]!).forEach((x, i) => expect(x).toBeCloseTo(uvOf(4)[i]! * 0.75, 5));
    expect(uvArr(t.geometries[2]!)).toEqual(uvOf(1)); // baked: untouched
    expect(uvArr(t.geometries[3]!)).toEqual(uvOf(3)); // already at the reference
    expect(q('editor-pending')!.textContent).toBe('2 parts have unapplied changes');
    q<HTMLButtonElement>('edit-apply')!.click();
    await flush();
    expect([...t.start.mock.calls[0]![0].uvEdits!].map((o) => o.mesh).sort()).toEqual([0, 1]);
  });

  it('a selected baked part: nothing changes and the user is told why', async () => {
    const t = await mount();
    t.selection.set({ kind: 'node', node: 2, label: 'Atlas' });
    q<HTMLButtonElement>('opt-edit-detail')!.click();
    await flush();
    q<HTMLButtonElement>('uv-auto-match')!.click();
    EXTENTS.forEach((e, i) => expect(uvArr(t.geometries[i]!)).toEqual(uvOf(e)));
    expect(t.toast).toHaveBeenCalled();
  });
});
