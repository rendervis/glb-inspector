import { describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { buildGlbWithExternalReferences, buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import type { FileSource } from './controller';
import { bindModelDisplay, type ModelDisplay } from './modelBinding';
import { ModelSlot } from './modelSlot';
import { Scene } from 'three';
import { makeController, makeSharedScene, trackResources } from './testUtils';

const GOOD = toArrayBuffer(buildSideTableGlb());
const source = (name: string, data: ArrayBuffer = GOOD): FileSource => ({ name, arrayBuffer: () => Promise.resolve(data) });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

/** The real display path used by the app (ModelSlot + bindModelDisplay), instrumented. */
function setup(parse: (buffer: ArrayBuffer) => Promise<Object3D>) {
  const stage = new Scene();
  const slot = new ModelSlot(stage);
  const events: string[] = [];
  const display: ModelDisplay = {
    show: (model) => { slot.attach(model); events.push('show'); },
    hide: () => { slot.detach(); events.push('hide'); },
  };
  const controller = makeController(parse);
  bindModelDisplay(controller, display);
  return { controller, slot, stage, events };
}

describe('model ownership: exactly one disposal per unique resource', () => {
  it('replacing a model: detached first, then released once; the new model is untouched', async () => {
    const first = makeSharedScene();
    const second = makeSharedScene();
    const trackFirst = trackResources(first);
    const trackSecond = trackResources(second);
    const { controller, slot } = setup(vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second));

    await controller.open(source('a.glb'));
    expect(slot.model).toBe(first);

    let disposalsWhenDetached: number[] = [];
    controller.subscribe((state) => {
      if (state.status === 'loading') disposalsWhenDetached = trackFirst.all(); // display has already hidden `first`
    });
    await controller.open(source('b.glb'));

    expect(disposalsWhenDetached.every((n) => n === 0)).toBe(true);
    expect(trackFirst.all()).toEqual(trackFirst.resources.map(() => 1));
    expect(trackSecond.all().every((n) => n === 0)).toBe(true);
    expect(slot.model).toBe(second);
    expect(first.parent).toBeNull();
  });

  it('the display never disposes: hiding and re-showing leaves resources untouched', async () => {
    const model = makeSharedScene();
    const tracker = trackResources(model);
    const { slot } = setup(vi.fn());
    slot.attach(model);
    slot.detach();
    slot.attach(model);
    slot.attach(makeSharedScene()); // replaces `model`
    expect(tracker.all().every((n) => n === 0)).toBe(true);
  });

  it('a model from a superseded asynchronous load is released once and never shown', async () => {
    const stale = makeSharedScene();
    const fresh = makeSharedScene();
    const trackStale = trackResources(stale);
    const trackFresh = trackResources(fresh);
    const slowParse = deferred<Object3D>();
    const parse = vi.fn().mockReturnValueOnce(slowParse.promise).mockResolvedValueOnce(fresh);
    const { controller, slot, events } = setup(parse);

    const first = controller.open(source('first.glb'));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    const secondOpen = controller.open(source('second.glb'));
    slowParse.resolve(stale);
    await first;
    await secondOpen;
    await new Promise((r) => setTimeout(r, 0)); // let the abandoned parse settle and be released
    await first;

    expect(trackStale.all()).toEqual(trackStale.resources.map(() => 1));
    expect(trackFresh.all().every((n) => n === 0)).toBe(true);
    expect(slot.model).toBe(fresh);
    expect(events.filter((e) => e === 'show')).toHaveLength(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'second.glb' });
  });

  it('replacing with an invalid or blocked file releases the previous model once', async () => {
    const model = makeSharedScene();
    const tracker = trackResources(model);
    const { controller, slot } = setup(vi.fn().mockResolvedValue(model));
    await controller.open(source('ok.glb'));
    await controller.open(source('bad.glb', new ArrayBuffer(4)));
    expect(controller.getState().status).toBe('invalid');
    expect(slot.model).toBeNull();
    expect(tracker.all()).toEqual(tracker.resources.map(() => 1));
    await controller.open(source('external.glb', toArrayBuffer(buildGlbWithExternalReferences({ bufferUris: ['https://x.test/a.bin'] }))));
    expect(tracker.all()).toEqual(tracker.resources.map(() => 1));
  });

  it('dispose() releases the active model once, detaches it, and is idempotent', async () => {
    const model = makeSharedScene();
    const tracker = trackResources(model);
    const { controller, slot } = setup(vi.fn().mockResolvedValue(model));
    await controller.open(source('ok.glb'));
    controller.dispose();
    controller.dispose();
    expect(slot.model).toBeNull();
    expect(tracker.all()).toEqual(tracker.resources.map(() => 1));
  });

  it('dispose() while a load is in flight: the late model is still released exactly once', async () => {
    const late = makeSharedScene();
    const tracker = trackResources(late);
    const slowParse = deferred<Object3D>();
    const parse = vi.fn().mockReturnValue(slowParse.promise);
    const { controller, slot } = setup(parse);
    const pending = controller.open(source('slow.glb'));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    controller.dispose();
    slowParse.resolve(late);
    await new Promise((r) => setTimeout(r, 0)); // let the abandoned parse settle and be released
    await pending;
    expect(slot.model).toBeNull();
    expect(tracker.all()).toEqual(tracker.resources.map(() => 1));
    expect(controller.getState().status).toBe('idle');
  });

  it('keeps stale-result protection: an older read finishing last cannot become active', async () => {
    const slowRead = deferred<ArrayBuffer>();
    const parse = vi.fn().mockImplementation(async () => makeSharedScene());
    const { controller } = setup(parse);
    const first = controller.open({ name: 'slow.glb', arrayBuffer: () => slowRead.promise });
    await controller.open(source('fast.glb'));
    slowRead.resolve(GOOD);
    await first;
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'fast.glb' });
    expect(parse).toHaveBeenCalledTimes(1);
  });
});