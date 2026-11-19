import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three';
import { buildGlbWithExternalReferences, buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import type { FileSource, InspectorState } from './controller';
import { makeController } from './testUtils';
import { buildInspection } from './inspection';
import { DEFAULT_BUDGETS } from './settings';

const GOOD = toArrayBuffer(buildSideTableGlb());
const inspect = (state: InspectorState, mib = 10) => buildInspection({ state, analysis: { status: 'idle' }, budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: mib }, source: null })!;
const check = (state: InspectorState, id: string, mib = 10) => inspect(state, mib).checks.find((c) => c.id === id)!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const source = (name: string, data: Promise<ArrayBuffer> | ArrayBuffer = GOOD): FileSource => ({
  name,
  arrayBuffer: () => Promise.resolve(data),
});

function trackedModel() {
  const geometry = new BoxGeometry();
  const material = new MeshStandardMaterial();
  const disposed = { geometry: vi.fn(), material: vi.fn() };
  geometry.addEventListener('dispose', disposed.geometry);
  material.addEventListener('dispose', disposed.material);
  const scene = new Group();
  scene.add(new Mesh(geometry, material));
  return { scene, disposed };
}

describe('InspectorController', () => {
  it('loads a valid GLB through the parser and reports ready', async () => {
    const { scene } = trackedModel();
    const parse = vi.fn().mockResolvedValue(scene);
    const controller = makeController(parse);
    await controller.open(source('table.glb'));
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0]![0]).toBe(GOOD);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'table.glb', fileSize: GOOD.byteLength });
  });

  it('reports invalid files without calling the parser', async () => {
    const parse = vi.fn();
    const controller = makeController(parse);
    await controller.open(source('notes.glb', new TextEncoder().encode('hello world, not a glb').buffer as ArrayBuffer));
    expect(parse).not.toHaveBeenCalled();
    const state = controller.getState();
    expect(state.status).toBe('invalid');
    expect(check(state, 'glb-container').status).toBe('issues');
    expect(check(state, 'glb-container').findings[0]!.severity).toBe('error');
  });

  it('blocks external references before the parser is ever called', async () => {
    const parse = vi.fn();
    const controller = makeController(parse);
    const glb = buildGlbWithExternalReferences({ bufferUris: ['https://tracker.test/x.bin'], imageUris: ['tex/oak.png'] });
    await controller.open(source('external.glb', toArrayBuffer(glb)));
    expect(parse).not.toHaveBeenCalled();
    const state = controller.getState();
    expect(state.status).toBe('blocked');
    const refs = check(state, 'external-references');
    expect(refs.status).toBe('issues');
    expect(refs.findings.map((f) => f.id)).toEqual(['external-reference:buffer:0', 'external-reference:image:0']);
    expect(refs.findings.every((f) => f.severity === 'error' && /preview is unavailable/.test(f.summary))).toBe(true);
    expect(refs.findings[0]!.summary).toContain('https://tracker.test/x.bin');
    expect(refs.findings[1]!.summary).toContain('tex/oak.png');
  });

  it('turns read and parse failures into error states', async () => {
    const controller = makeController(vi.fn().mockRejectedValue(new Error('boom')));
    await controller.open({ name: 'a.glb', arrayBuffer: () => Promise.reject(new Error('disk')) });
    expect(controller.getState()).toMatchObject({ status: 'error', fileSize: null });
    await controller.open(source('b.glb'));
    expect(controller.getState()).toMatchObject({ status: 'error', message: expect.stringContaining('boom') });
  });

  it('lets only the last selected file become active when reads finish out of order', async () => {
    const slow = deferred<ArrayBuffer>();
    const parse = vi.fn().mockImplementation(async () => trackedModel().scene);
    const controller = makeController(parse);
    const first = controller.open(source('slow.glb', slow.promise));
    await controller.open(source('fast.glb'));
    slow.resolve(GOOD);
    await first;
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'fast.glb' });
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('disposes a model whose parse finished after a newer file was chosen', async () => {
    const stale = trackedModel();
    const fresh = trackedModel();
    const slowParse = deferred<Object3D>();
    const parse = vi.fn().mockReturnValueOnce(slowParse.promise).mockResolvedValueOnce(fresh.scene);
    const controller = makeController(parse);
    const first = controller.open(source('first.glb'));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    const secondOpen = controller.open(source('second.glb'));
    slowParse.resolve(stale.scene);
    await first;
    await secondOpen;
    await new Promise((r) => setTimeout(r, 0)); // let the abandoned parse settle and be released
    await first;
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'second.glb' });
    expect(stale.disposed.geometry).toHaveBeenCalled();
    expect(stale.disposed.material).toHaveBeenCalled();
    expect(fresh.disposed.geometry).not.toHaveBeenCalled();
  });

  it('ignores a late failure from a superseded load', async () => {
    const slowParse = deferred<Object3D>();
    const parse = vi.fn().mockReturnValueOnce(slowParse.promise).mockResolvedValueOnce(trackedModel().scene);
    const controller = makeController(parse);
    const first = controller.open(source('first.glb'));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    const secondOpen = controller.open(source('second.glb'));
    slowParse.reject(new Error('late failure'));
    await first;
    await secondOpen;
    await first;
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'second.glb' });
  });

  it('disposes the replaced model only after subscribers have detached it', async () => {
    const first = trackedModel();
    const parse = vi.fn().mockResolvedValueOnce(first.scene).mockResolvedValueOnce(trackedModel().scene);
    const controller = makeController(parse);
    await controller.open(source('first.glb'));
    const disposedWhenLoadingAnnounced: boolean[] = [];
    controller.subscribe((state: InspectorState) => {
      if (state.status === 'loading') disposedWhenLoadingAnnounced.push(first.disposed.geometry.mock.calls.length > 0);
    });
    await controller.open(source('second.glb'));
    expect(disposedWhenLoadingAnnounced).toEqual([false]);
    expect(first.disposed.geometry).toHaveBeenCalled();
    expect(first.disposed.material).toHaveBeenCalled();
  });

  it('re-evaluates the size finding for a new threshold without reloading', async () => {
    const parse = vi.fn().mockResolvedValue(trackedModel().scene);
    const controller = makeController(parse);
    await controller.open(source('table.glb'));
    const sizeStatus = (mib: number) => (check(controller.getState(), 'file-size', mib).status === 'passed' ? 'pass' : 'warning');
    expect(sizeStatus(10)).toBe('pass');
    expect(sizeStatus(0.001)).toBe('warning');
    expect(sizeStatus(10)).toBe('pass');
    expect(parse).toHaveBeenCalledTimes(1);
  });
});
