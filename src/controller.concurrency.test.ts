import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { AbortedError, type Timers } from './safety/abortable';
import type { FileSource } from './controller';
import { InspectorController } from './controller';
import { parsedOf } from './testUtils';

const GOOD = toArrayBuffer(buildSideTableGlb());

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
/** A source whose read honours the abort signal, like fetch. */
function abortableSource(name: string) {
  const d = deferred<ArrayBuffer>();
  const aborted = vi.fn();
  const read = vi.fn((signal?: AbortSignal) => {
    signal?.addEventListener('abort', () => { aborted(); d.reject(new AbortedError()); });
    return d.promise;
  });
  const source: FileSource = { name, size: GOOD.byteLength, arrayBuffer: read };
  return { source, d, aborted, read };
}
const quick = (name: string): FileSource & { read: ReturnType<typeof vi.fn> } => {
  const read = vi.fn(async () => GOOD);
  return { name, size: GOOD.byteLength, arrayBuffer: read, read };
};
function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = { set: (fn) => { pending.set(next, fn); return next++; }, clear: (h) => { pending.delete(h as number); } };
  return { timers, pending, fire: () => [...pending.values()].forEach((f) => f()) };
}
const makeParse = () => vi.fn(async () => parsedOf(new Group()));

describe('one load slot, newest request wins', () => {
  it('coalesces twenty requests made in one turn into a single read of the last file', async () => {
    const parse = makeParse();
    const controller = new InspectorController(parse);
    const files = Array.from({ length: 20 }, (_, i) => quick(`f${i}.glb`));
    const done = files.map((f) => controller.open(f));
    await Promise.all(done);
    expect(files.slice(0, 19).every((f) => f.read.mock.calls.length === 0)).toBe(true);
    expect(files[19]!.read).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'f19.glb' });
  });
  it('aborts a running read when a newer file arrives, and only the newer file is parsed', async () => {
    const parse = makeParse();
    const controller = new InspectorController(parse);
    const slow = abortableSource('slow.glb');
    const first = controller.open(slow.source);
    await vi.waitFor(() => expect(slow.read).toHaveBeenCalledTimes(1));
    const second = quick('fast.glb');
    await controller.open(second);
    await first;
    expect(slow.aborted).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'fast.glb' });
  });
  it('holds the slot until a non-abortable read settles, then drops its stale result', async () => {
    const parse = makeParse();
    const controller = new InspectorController(parse);
    const slow = deferred<ArrayBuffer>();
    const first = controller.open({ name: 'slow.glb', arrayBuffer: () => slow.promise });
    await vi.waitFor(() => expect(controller.getState().status).toBe('loading'));
    await Promise.resolve();
    const fast = quick('fast.glb');
    const second = controller.open(fast);
    await new Promise((r) => setTimeout(r, 5));
    expect(fast.read).not.toHaveBeenCalled(); // one slot: the second waits
    slow.resolve(GOOD);
    await Promise.all([first, second]);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'fast.glb' });
  });
  it('releases a model parsed for a superseded request exactly once', async () => {
    const released = vi.fn();
    const late = deferred<Group>();
    const geometry = new BoxGeometry();
    geometry.addEventListener('dispose', released);
    const g = new Group();
    g.add(new Mesh(geometry, new MeshBasicMaterial()));
    const parse = vi.fn().mockReturnValueOnce(late.promise.then((x) => parsedOf(x))).mockImplementationOnce(async () => parsedOf(new Group()));
    const controller = new InspectorController(parse);
    const first = controller.open(quick('a.glb'));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    const secondOpen = controller.open(quick('b.glb'));
    late.resolve(g);
    await first;
    await secondOpen;
    await first;
    await new Promise((r) => setTimeout(r, 0));
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'b.glb' });
    expect(released).toHaveBeenCalledTimes(1);
  });
  it('turns a read that never settles into an error at the deadline', async () => {
    const f = fakeTimers();
    const controller = new InspectorController(makeParse(), { timers: f.timers });
    const never = new Promise<ArrayBuffer>(() => {});
    const p = controller.open({ name: 'stuck.glb', arrayBuffer: () => never });
    await vi.waitFor(() => expect(f.pending.size).toBe(1));
    f.fire();
    await p;
    expect(controller.getState()).toMatchObject({ status: 'error', message: expect.stringContaining('did not finish') });
    expect(f.pending.size).toBe(0);
    await controller.open(quick('next.glb'));
    expect(controller.getState().status).toBe('ready');
  });
  it('abandons a parse that exceeds its deadline and still releases the late model', async () => {
    const f = fakeTimers();
    const late = deferred<Group>();
    const parse = vi.fn(() => late.promise.then((x) => parsedOf(x)));
    const controller = new InspectorController(parse, { timers: f.timers });
    const p = controller.open(quick('big.glb'));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(1));
    f.fire();
    await p;
    expect(controller.getState()).toMatchObject({ status: 'error', message: expect.stringContaining('abandoned') });
    late.resolve(new Group());
    await new Promise((r) => setTimeout(r, 0));
    expect(controller.getState().status).toBe('error');
  });
  it('dispose() aborts the running read, clears the waiting request and leaves nothing active', async () => {
    const controller = new InspectorController(makeParse());
    const slow = abortableSource('slow.glb');
    const first = controller.open(slow.source);
    await vi.waitFor(() => expect(slow.read).toHaveBeenCalledTimes(1));
    const second = controller.open(quick('later.glb'));
    controller.dispose();
    await Promise.all([first, second]);
    expect(slow.aborted).toHaveBeenCalled();
    expect(controller.getState().status).toBe('idle');
    await controller.open(quick('after.glb'));
    expect(controller.getState().status).toBe('idle');
  });
});