import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Texture, type Object3D } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { InspectorController, type FileSource } from './controller';
import { bindModelDisplay, type ModelDisplay } from './modelBinding';
import { AbortedError } from './safety/abortable';
import { makeSharedScene, parsedOf, trackResources } from './testUtils';

const GOOD = toArrayBuffer(buildSideTableGlb());
const file = (name: string): FileSource => ({ name, size: GOOD.byteLength, arrayBuffer: async () => GOOD });
const flush = () => new Promise((r) => setTimeout(r, 0));

function recordingDisplay() {
  const shown: Array<{ scene: Object3D; keepCamera: boolean | undefined }> = [];
  let visible: Object3D | null = null;
  let hides = 0;
  const display: ModelDisplay = {
    show: (scene, options) => { shown.push({ scene, keepCamera: options?.keepCamera }); visible = scene; },
    hide: () => { hides++; visible = null; },
  };
  return { display, shown, visible: () => visible, hides: () => hides };
}

/** A model with a texture backed by a fake ImageBitmap, to prove bitmaps are not closed while a model is merely hidden. */
function modelWithBitmap() {
  const close = vi.fn();
  const texture = new Texture({ width: 2, height: 2, close } as unknown as HTMLImageElement);
  const material = new MeshBasicMaterial({ map: texture });
  const geometry = new BoxGeometry();
  const root = new Group();
  root.add(new Mesh(geometry, material));
  return { root, close, texture, geometry };
}

async function ready(scenes: Object3D[]) {
  const queue = [...scenes];
  const controller = new InspectorController(async () => parsedOf(queue.shift()!));
  const rec = recordingDisplay();
  bindModelDisplay(controller, rec.display);
  await controller.open(file('table.glb'));
  return { controller, rec, next: (s: Object3D) => queue.push(s) };
}

describe('one rendered model, owned by the controller', () => {
  it('shows exactly one model at a time across many toggles, always keeping the camera on a switch', async () => {
    const original = new Group(), copy = new Group();
    const { controller, rec, next } = await ready([original]);
    next(copy);
    await controller.attachOptimized(GOOD, 'table-optimized.glb');
    expect(rec.visible()).toBe(original); // attaching the copy does not change what is shown
    for (let i = 0; i < 6; i++) {
      controller.setVariant(i % 2 === 0 ? 'optimized' : 'original');
      expect(rec.visible()).toBe(i % 2 === 0 ? copy : original);
      expect(rec.shown[rec.shown.length - 1]!.keepCamera).toBe(true);
    }
    expect(rec.shown.filter((s) => s.keepCamera === false)).toHaveLength(1); // only the initial load framed the camera
  });

  it('frees the hidden model\'s GPU memory but never closes its bitmaps or disposes it permanently', async () => {
    const a = modelWithBitmap(), b = modelWithBitmap();
    const gpuA = vi.fn(), gpuB = vi.fn();
    a.geometry.addEventListener('dispose', gpuA);
    b.geometry.addEventListener('dispose', gpuB);
    const { controller, next } = await ready([a.root]);
    next(b.root);
    await controller.attachOptimized(GOOD, 'x-optimized.glb');
    controller.setVariant('optimized'); // original is now hidden
    expect(gpuA).toHaveBeenCalledTimes(1);
    expect(gpuB).not.toHaveBeenCalled();
    controller.setVariant('original'); // optimized is now hidden
    expect(gpuB).toHaveBeenCalledTimes(1);
    expect(a.close).not.toHaveBeenCalled();
    expect(b.close).not.toHaveBeenCalled(); // still displayable: nothing was permanently released
    expect(controller.getOptimized()).not.toBeNull();
  });

  it('opening another file releases the optimized copy exactly once, and the original exactly once', async () => {
    const original = makeSharedScene(), copy = makeSharedScene();
    const tOriginal = trackResources(original), tCopy = trackResources(copy);
    const { controller, next } = await ready([original]);
    next(copy);
    await controller.attachOptimized(GOOD, 'x-optimized.glb');
    next(makeSharedScene());
    await controller.open(file('other.glb'));
    expect(tOriginal.all()).toEqual(tOriginal.resources.map(() => 1));
    expect(tCopy.all()).toEqual(tCopy.resources.map(() => 1));
    expect(controller.getOptimized()).toBeNull();
    expect(controller.getVariant()).toBe('original');
  });

  it('dispose() releases both models exactly once and is idempotent', async () => {
    const original = makeSharedScene(), copy = makeSharedScene();
    const tOriginal = trackResources(original), tCopy = trackResources(copy);
    const { controller, next } = await ready([original]);
    next(copy);
    await controller.attachOptimized(GOOD, 'x-optimized.glb');
    controller.dispose();
    controller.dispose();
    expect(tOriginal.all()).toEqual(tOriginal.resources.map(() => 1));
    expect(tCopy.all()).toEqual(tCopy.resources.map(() => 1));
  });

  it('clearOptimized() switches the display back to the original before releasing the copy', async () => {
    const original = new Group(), copy = makeSharedScene();
    const tCopy = trackResources(copy);
    const { controller, rec, next } = await ready([original]);
    next(copy);
    await controller.attachOptimized(GOOD, 'x-optimized.glb');
    controller.setVariant('optimized');
    expect(rec.visible()).toBe(copy);
    controller.clearOptimized();
    expect(rec.visible()).toBe(original);
    expect(controller.getVariant()).toBe('original');
    expect(tCopy.all().every((n) => n >= 1)).toBe(true);
  });

  it('a copy parsed after the original was replaced is released once and never shown', async () => {
    const original = new Group(), stale = makeSharedScene();
    const tStale = trackResources(stale);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const queue: Object3D[] = [original];
    const controller = new InspectorController(async () => { const s = queue.shift()!; if (s === stale) await gate; return parsedOf(s); });
    const rec = recordingDisplay();
    bindModelDisplay(controller, rec.display);
    await controller.open(file('table.glb'));
    queue.push(stale);
    const attach = controller.attachOptimized(GOOD, 'x-optimized.glb');
    const caught = attach.then(() => null, (e: unknown) => e);
    await flush();
    queue.push(new Group());
    const second = controller.open(file('other.glb')); // replaces the original while the copy is still parsing
    release();
    expect(await caught).toBeInstanceOf(AbortedError);
    await second;
    expect(tStale.all()).toEqual(tStale.resources.map(() => 1));
    expect(rec.shown.some((s) => s.scene === stale)).toBe(false);
    expect(controller.getOptimized()).toBeNull();
  });

  it('refuses to attach a copy when there is no open model', async () => {
    const controller = new InspectorController(async () => parsedOf(new Group()));
    await expect(controller.attachOptimized(GOOD, 'x.glb')).rejects.toThrow('no open model');
  });

  it('shownSource() is the Original while it is shown and the copy\'s own buffer while the copy is shown; no slot is added', async () => {
    const empty = new InspectorController(async () => parsedOf(new Group()));
    expect(empty.shownSource()).toBeNull();
    const { controller, next } = await ready([new Group()]);
    const state = controller.getState();
    if (state.status !== 'ready') throw new Error('not ready');
    const shownOriginal = controller.shownSource()!;
    expect(shownOriginal).toMatchObject({ kind: 'original', variant: 'original', fileName: 'table.glb', fileSize: state.fileSize });
    expect(shownOriginal.bytes).toBe(state.buffer);
    next(new Group());
    const plainCopy = GOOD.slice(0);
    await controller.attachOptimized(plainCopy, 'table-optimized.glb');
    expect(controller.shownSource()!.kind).toBe('original'); // attaching does not change what is shown
    controller.setVariant('optimized');
    const shownCopy = controller.shownSource()!;
    expect(shownCopy).toMatchObject({ kind: 'copy', variant: 'optimized', fileName: 'table-optimized.glb', fileSize: plainCopy.byteLength });
    expect(shownCopy.bytes).toBe(controller.getOptimized()!.buffer);
    controller.setVariant('original');
    expect(controller.shownSource()!.bytes).toBe(state.buffer);
  });

  it('setVariant("optimized") is a no-op without a copy', async () => {
    const { controller } = await ready([new Group()]);
    controller.setVariant('optimized');
    expect(controller.getVariant()).toBe('original');
  });
});