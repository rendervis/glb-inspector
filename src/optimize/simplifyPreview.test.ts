import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadMeshopt } from '../codecs/meshopt';
import type { WorkerPort } from './protocol';
import type { PreviewTag } from './previewTag';
import type { MeshoptSimplifierLike } from './simplify';
import { createSimplifyCore } from './simplifyCore';
import { extractSimplifyLoad } from './simplifyExtract';
import { createPreviewer } from './simplifyPreview';
import type { SimplifyLoad, SimplifyReply, SimplifyRequest, SimplifyRunner, SimplifyTarget } from './simplifyProtocol';

let simp: MeshoptSimplifierLike;
beforeAll(async () => { simp = (await loadMeshopt()).MeshoptSimplifier as unknown as MeshoptSimplifierLike; });

/** A gently curved n x n grid (2 n^2 triangles), size metres wide. */
function bumpy(n: number, size = 1) {
  const positions = new Float32Array((n + 1) * (n + 1) * 3);
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) {
    const v = (y * (n + 1) + x) * 3;
    positions[v] = (x / n) * size;
    positions[v + 1] = 0.05 * size * Math.sin((x / n) * 9) * Math.cos((y / n) * 7);
    positions[v + 2] = (y / n) * size;
  }
  const idx: number[] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const a = y * (n + 1) + x;
    idx.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
  }
  return { positions, indices: new Uint32Array(idx) };
}
const tris = (n: number) => 2 * n * n;
const loadOf = (): SimplifyLoad => ({
  type: 'load', fixedTriangles: 10,
  meshes: [
    { mesh: 0, worldScale: 1, drawCount: 2, primitives: [{ prim: 0, ...bumpy(40) }] },
    { mesh: 1, worldScale: 2, drawCount: 1, primitives: [{ prim: 0, ...bumpy(30) }] },
    { mesh: 2, worldScale: 1, drawCount: 1, primitives: [{ prim: 0, positions: new Float32Array(0), indices: new Uint32Array(0), skipped: 'it is skinned (its shape follows a skeleton)' }] },
  ],
});
const preview = (id: number, ratio: number, target: SimplifyTarget = { kind: 'model' }): SimplifyRequest => ({ type: 'preview', id, target, ratio });
type Result = Extract<SimplifyReply, { type: 'preview-result' }>;

describe('simplify core', () => {
  it('reports skipped primitives and the rendered triangles on load', async () => {
    const core = createSimplifyCore(simp);
    const r = await core.handle(loadOf());
    expect(r).toMatchObject({ type: 'loaded', renderedTriangles: 10 + tris(40) * 2 + tris(30), eligibleTriangles: tris(40) + tris(30) });
    expect((r as Extract<SimplifyReply, { type: 'loaded' }>).skipped).toEqual([{ mesh: 2, prim: 0, reason: expect.stringContaining('skinned') }]);
  });

  it('model preview at 0.5 roughly halves the triangles and measures the deviation', async () => {
    const core = createSimplifyCore(simp);
    await core.handle(loadOf());
    const r = (await core.handle(preview(1, 0.5))) as Result;
    expect(r.type).toBe('preview-result');
    expect(r.meshes.map((m) => m.mesh)).toEqual([0, 1]);
    const before = 10 + tris(40) * 2 + tris(30);
    expect(r.triangles.before).toBe(before);
    const kept = 10 + (r.meshes[0]!.primitives[0]!.indices.length / 3) * 2 + r.meshes[1]!.primitives[0]!.indices.length / 3;
    expect(r.triangles.after).toBe(kept);
    expect(r.triangles.after).toBeLessThan(before * 0.65);
    expect(r.triangles.after).toBeGreaterThan(before * 0.35);
    expect(r.deviationM.max).toBeGreaterThan(0);
    expect(r.deviationM.max).toBeLessThan(0.2);
    expect(r.deviationM.p99).toBeLessThanOrEqual(r.deviationM.max);
  });

  it('a mesh target changes only that mesh', async () => {
    const core = createSimplifyCore(simp);
    await core.handle(loadOf());
    const r = (await core.handle(preview(2, 0.5, { kind: 'mesh', mesh: 1 }))) as Result;
    expect(r.meshes.map((m) => m.mesh)).toEqual([1]);
    expect(r.triangles.after).toBeLessThan(r.triangles.before);
    expect(r.triangles.before - r.triangles.after).toBe(tris(30) - r.meshes[0]!.primitives[0]!.indices.length / 3);
  });

  it('refuses a skipped or unknown mesh with a reason', async () => {
    const core = createSimplifyCore(simp);
    await core.handle(loadOf());
    expect(await core.handle(preview(3, 0.5, { kind: 'mesh', mesh: 2 }))).toMatchObject({ type: 'failed', id: 3, error: expect.stringContaining('skinned') });
    expect(await core.handle(preview(4, 0.5, { kind: 'mesh', mesh: 9 }))).toMatchObject({ type: 'failed', id: 4 });
    expect(await core.handle(preview(5, 0.01))).toMatchObject({ type: 'failed', id: 5 });
  });

  it('ratio 1 returns the original indices and no deviation', async () => {
    const core = createSimplifyCore(simp);
    await core.handle(loadOf());
    const r = (await core.handle(preview(6, 1))) as Result;
    expect(r.triangles.after).toBe(r.triangles.before);
    expect(r.deviationM.max).toBe(0);
  });

  it('drops a superseded preview and answers only the latest', async () => {
    const core = createSimplifyCore(simp);
    await core.handle(loadOf());
    const first = core.handle(preview(10, 0.5));
    const second = core.handle(preview(11, 0.25));
    expect(await first).toBeNull();
    expect(await second).toMatchObject({ type: 'preview-result', id: 11 });
  });

  it('cancel drops the running preview', async () => {
    const core = createSimplifyCore(simp);
    await core.handle(loadOf());
    const running = core.handle(preview(12, 0.5));
    expect(await core.handle({ type: 'cancel' })).toBeNull();
    expect(await running).toBeNull();
  });

  it('refuses to load above the triangle limit, with the limit named', async () => {
    const core = createSimplifyCore(simp, { maxTriangles: 1000 });
    const r = await core.handle(loadOf());
    expect(r).toMatchObject({ type: 'load-refused', reason: expect.stringContaining('editModeMaxTriangles') });
    expect(await core.handle(preview(1, 0.5))).toMatchObject({ type: 'failed' });
  });

  it('a 100k-triangle preview completes in time (performance log)', async () => {
    const core = createSimplifyCore(simp);
    const n = 224; // 100,352 triangles
    await core.handle({ type: 'load', fixedTriangles: 0, meshes: [{ mesh: 0, worldScale: 1, drawCount: 1, primitives: [{ prim: 0, ...bumpy(n) }] }] });
    const t = performance.now();
    const r = (await core.handle(preview(1, 0.5))) as Result;
    const wall = performance.now() - t;
    console.log(`[perf] 100k-triangle preview: ${Math.round(wall)} ms wall, ${r.ms} ms reported, ${r.triangles.before} -> ${r.triangles.after} triangles, max ${(r.deviationM.max * 1000).toFixed(2)} mm`);
    expect(r.type).toBe('preview-result');
    expect(wall).toBeLessThan(3000);
  });
});

describe('extractSimplifyLoad', () => {
  function glb(extra: Record<string, unknown> = {}, skin = false) {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
    const indices = new Uint16Array([0, 1, 2, 2, 1, 3]);
    const bin = new Uint8Array(48 + 12);
    bin.set(new Uint8Array(positions.buffer), 0);
    bin.set(new Uint8Array(indices.buffer), 48);
    const json = {
      asset: { version: '2.0' }, buffers: [{ byteLength: 60 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 12 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }, { primitives: [{ attributes: { POSITION: 0 }, indices: 1, targets: [{ POSITION: 0 }] }] }],
      nodes: [{ mesh: 0, scale: [2, 2, 2] }, { mesh: 0 }, { mesh: 1, ...(skin ? { skin: 0 } : {}) }], scenes: [{ nodes: [0, 1, 2] }], scene: 0, ...extra,
    };
    return { json, bin };
  }
  it('reads eligible primitives, draw counts and world scale, and marks morph meshes skipped', () => {
    const { json, bin } = glb();
    const r = extractSimplifyLoad(json, bin);
    if (!r.ok) throw new Error(r.reason);
    const [m0, m1] = r.load.meshes;
    expect(m0).toMatchObject({ mesh: 0, drawCount: 2, worldScale: 2 });
    expect(m0!.primitives[0]!.indices).toEqual(new Uint32Array([0, 1, 2, 2, 1, 3]));
    expect(m1!.primitives[0]!.skipped).toContain('morph');
    expect(r.load.fixedTriangles).toBe(2);
  });
  it('refuses above the triangle limit before reading data', () => {
    const { json, bin } = glb();
    const r = extractSimplifyLoad(json, bin, 1);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('editModeMaxTriangles') });
  });
});

describe('previewer', () => {
  afterEach(() => vi.useRealTimers());
  /** fast: the worker answers every preview at once (a part that takes less than the throttle window). */
  function fake(fast = false) {
    const posted: SimplifyRequest[] = [];
    let reply: (r: SimplifyReply) => void = () => undefined;
    let terminated = 0;
    const port: WorkerPort<SimplifyRequest, SimplifyReply> = {
      post: (m) => { posted.push(m); if (fast && m.type === 'preview') reply(result(m.id, m.tag)); }, onReply: (cb) => { reply = cb; }, onFail: () => undefined, terminate: () => { terminated++; },
    };
    const runner: SimplifyRunner = { simplifyWorker: () => port };
    return { runner, posted, send: (r: SimplifyReply) => reply(r), terminated: () => terminated };
  }
  const result = (id: number, tag?: PreviewTag, meshes: Result['meshes'] = []): SimplifyReply => ({ type: 'preview-result', id, ...(tag ? { tag } : {}), meshes, triangles: { before: 2, after: 1 }, deviationM: { max: 0, p99: 0 }, ms: 1 });

  const posts = (f: ReturnType<typeof fake>) => f.posted.filter((m): m is Extract<SimplifyRequest, { type: 'preview' }> => m.type === 'preview');

  it('throttles: the first request posts at once, then one post per 250 ms, and the last value always posts', () => {
    vi.useFakeTimers();
    const f = fake(true);
    const p = createPreviewer(f.runner, { onResult: () => undefined });
    p.load({ type: 'load', meshes: [], fixedTriangles: 0 });
    p.request({ kind: 'model' }, 0.9);
    expect(posts(f).map((m) => m.ratio)).toEqual([0.9]);
    // a drag: a request every 50 ms for one second
    for (let i = 0; i < 20; i++) { vi.advanceTimersByTime(50); p.request({ kind: 'model' }, 0.8 - i * 0.01); }
    const during = posts(f);
    expect(during.length).toBeGreaterThanOrEqual(4); // never silent for more than 250 ms
    vi.advanceTimersByTime(250);
    const after = posts(f);
    expect(after[after.length - 1]!.ratio).toBeCloseTo(0.8 - 19 * 0.01); // trailing edge carries the last value
    const count = after.length;
    vi.advanceTimersByTime(1000);
    expect(posts(f)).toHaveLength(count); // nothing more once at rest
  });

  it('a slow worker: one request at a time, each finished result is shown during the drag, and the newest value posts next', () => {
    vi.useFakeTimers();
    const f = fake();
    const got: number[] = [];
    const p = createPreviewer(f.runner, { onResult: (r) => got.push(r.id) });
    p.load({ type: 'load', meshes: [], fixedTriangles: 0 });
    p.request({ kind: 'mesh', mesh: 2 }, 0.9, 's');
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(50); p.request({ kind: 'mesh', mesh: 2 }, 0.8 - i * 0.05, 's'); }
    expect(posts(f)).toHaveLength(1); // the worker is still on the first one: it is not superseded
    const first = posts(f)[0]!;
    f.send(result(first.id, first.tag!));
    expect(got).toEqual([first.id]); // delivered while the slider still moves
    expect(posts(f)).toHaveLength(2);
    const second = posts(f)[1]!;
    expect(second.ratio).toBeLessThan(0.9); // the newest posted value, not the ones in between
    vi.advanceTimersByTime(300); // the trailing edge carries the last value; it waits for the running request
    expect(posts(f)).toHaveLength(2);
    f.send(result(second.id, second.tag!));
    expect(got).toEqual([first.id, second.id]);
    const last = posts(f).at(-1)!;
    expect(last.ratio).toBeCloseTo(0.8 - 9 * 0.05);
    if (last !== second) f.send(result(last.id, last.tag!));
    expect(got.at(-1)).toBe(last.id);
    vi.advanceTimersByTime(1000);
    expect(posts(f).length).toBeLessThanOrEqual(3);
  });

  it('tags every request and drops replies whose tag is stale or mismatched', () => {
    vi.useFakeTimers();
    const f = fake();
    const got: number[] = [];
    const p = createPreviewer(f.runner, { onResult: (r) => got.push(r.id) });
    p.load({ type: 'load', meshes: [], fixedTriangles: 0 });
    p.request({ kind: 'mesh', mesh: 1 }, 0.5, 's1');
    const first = posts(f)[0]!;
    expect(first.tag).toEqual({ sessionId: 's1', targetKey: 'mesh:1', generation: first.id });
    // wrong session, wrong target, wrong generation
    f.send(result(first.id, { ...first.tag!, sessionId: 's2' }));
    f.send(result(first.id, { ...first.tag!, targetKey: 'model' }));
    f.send(result(first.id, { ...first.tag!, generation: first.id + 7 }));
    expect(got).toEqual([]);
    f.send(result(first.id, first.tag!));
    expect(got).toEqual([first.id]);
    // a request for another target makes the in-flight reply stale
    vi.advanceTimersByTime(300);
    p.request({ kind: 'mesh', mesh: 1 }, 0.4, 's1');
    const second = posts(f)[1]!;
    p.request({ kind: 'model' }, 0.3, 's1');
    f.send(result(second.id, second.tag!));
    expect(got).toEqual([first.id]);
  });

  it('never delivers indices for a mesh other than the tagged target', () => {
    const f = fake();
    const got: number[] = [];
    const p = createPreviewer(f.runner, { onResult: (r) => got.push(r.id) });
    p.load({ type: 'load', meshes: [], fixedTriangles: 0 });
    p.request({ kind: 'mesh', mesh: 1 }, 0.5);
    const m = posts(f)[0]!;
    const meshes = (n: number) => [{ mesh: n, primitives: [{ prim: 0, indices: new Uint32Array(3) }] }];
    f.send(result(m.id, m.tag!, meshes(2)));
    expect(got).toEqual([]);
    f.send(result(m.id, m.tag!, meshes(1)));
    expect(got).toEqual([m.id]);
  });

  it('a worker error is reported and delivers nothing, so the last good preview stays', () => {
    const f = fake();
    const got: number[] = [];
    const errors: string[] = [];
    const p = createPreviewer(f.runner, { onResult: (r) => got.push(r.id), onError: (e) => errors.push(e) });
    p.load({ type: 'load', meshes: [], fixedTriangles: 0 });
    p.request({ kind: 'model' }, 0.5);
    const a = posts(f)[0]!;
    f.send(result(a.id, a.tag!));
    f.send({ type: 'failed', id: a.id, tag: a.tag!, error: 'boom' });
    f.send({ type: 'failed', id: a.id + 5, error: 'old failure' }); // stale: ignored
    expect(got).toEqual([a.id]);
    expect(errors).toEqual(['boom']);
  });

  it('dispose terminates the worker, stops timers and ignores late replies', () => {
    vi.useFakeTimers();
    const f = fake();
    const got: number[] = [];
    const p = createPreviewer(f.runner, { onResult: (r) => got.push(r.id) });
    p.load({ type: 'load', meshes: [], fixedTriangles: 0 });
    p.request({ kind: 'model' }, 0.5);
    p.request({ kind: 'model' }, 0.4); // waits for the trailing edge
    p.dispose();
    vi.advanceTimersByTime(500);
    f.send(result(2));
    expect(f.posted.filter((m) => m.type === 'preview')).toHaveLength(1);
    expect(got).toEqual([]);
    expect(f.terminated()).toBe(1);
  });
});
