import { describe, expect, it } from 'vitest';
import { ResourceScope } from './resources';
import { fixtureInput, flush, makeSession, STUB_REPORT } from './testKit';

const PER = new Map([[0, 32], [2, 16]]); // two resize jobs
type H = ReturnType<typeof makeSession>;

/** Drive a manual run up to a named step, then return the harness. */
async function reachStep(step: 'scanning' | 'resizing' | 'transforming' | 'verifying', verify?: Parameters<typeof makeSession>[0] extends infer O ? (O extends { verify?: infer F } ? F : never) : never): Promise<H> {
  const h = makeSession({ verify });
  expect(h.session.start(fixtureInput({ perTexture: PER })).started).toBe(true);
  if (step === 'scanning') return h;
  h.run.transforms[0]!.emit({ type: 'scan-ok' });
  await flush();
  if (step === 'resizing') return h;
  for (const port of h.run.resizes) {
    const req = port.posted[0]!;
    if (req.type !== 'resize') throw new Error('x');
    port.emit({ type: 'decoded', id: req.id, width: req.declared.width, height: req.declared.height });
    port.emit({ type: 'result', id: req.id, imageIndex: req.imageIndex, bytes: new ArrayBuffer(8), mimeType: 'image/png', width: 8, height: 8, fromBytes: req.bytes.byteLength, toBytes: 8 });
  }
  await flush();
  if (step === 'transforming') return h;
  const t = h.run.transforms[0]!.posted[1]!;
  if (t.type !== 'transform') throw new Error('x');
  h.run.transforms[0]!.emit({ type: 'transformed', bytes: new ArrayBuffer(20), report: STUB_REPORT });
  await flush();
  return h;
}
const allTerminated = (h: H) => [...h.run.transforms, ...h.run.resizes].every((p) => p.terminated);
const released = (h: H) => { expect(allTerminated(h)).toBe(true); expect(h.session.stats.liveResources).toBe(0); expect(h.session.stats.meterBytes).toBe(0); expect(h.clock.pending.size).toBe(0); };

describe('every ending releases every resource', () => {
  for (const step of ['scanning', 'resizing', 'transforming', 'verifying'] as const) {
    it(`cancel while ${step}: state cancelled, workers terminated, meter and timers cleared, late replies ignored`, async () => {
      const never = new Promise<string>(() => {});
      const h = await reachStep(step, step === 'verifying' ? () => never : undefined);
      expect(h.session.getState()).toMatchObject({ status: 'running', step });
      h.session.cancel();
      expect(h.session.getState().status).toBe('cancelled');
      released(h);
      h.run.transforms[0]!.emit({ type: 'scan-ok' }); // a worker message arriving after cancel must change nothing
      await flush();
      expect(h.session.getState().status).toBe('cancelled');
    });

    it(`run deadline while ${step}: timed-out with the deadline, everything released`, async () => {
      const never = new Promise<string>(() => {});
      const h = await reachStep(step, step === 'verifying' ? () => never : undefined);
      h.clock.fire(1000);
      expect(h.session.getState()).toEqual({ status: 'timed-out', deadlineMs: 1000 });
      released(h);
    });
  }

  it('the verify step receives an abort signal that fires on cancel', async () => {
    let signal: AbortSignal | null = null;
    const h = await reachStep('verifying', (_o, _r, s) => { signal = s; return new Promise<string>(() => {}); });
    expect((signal as AbortSignal | null)?.aborted).toBe(false);
    h.session.cancel();
    expect((signal as AbortSignal | null)?.aborted).toBe(true);
  });

  it('finishing normally also releases everything and keeps only the output', async () => {
    const h = makeSession({ auto: true });
    h.session.start(fixtureInput({ perTexture: PER }));
    for (let i = 0; i < 50 && h.session.getState().status === 'running'; i++) await flush();
    const state = h.session.getState();
    expect(state.status).toBe('done');
    released(h);
    if (state.status === 'done') {
      expect(state.result.fileName).toBe('table-optimized.glb');
      expect(state.result.verification).toBe('verified');
      expect(state.result.images.map((i) => i.imageIndex)).toEqual([0, 1]);
    }
  });

  it('a per-texture deadline fails the run, naming the image, and releases everything', async () => {
    const h = await reachStep('resizing');
    h.clock.fire(500);
    await flush();
    const state = h.session.getState();
    expect(state.status).toBe('failed');
    if (state.status === 'failed') expect(state.message).toMatch(/^Resizing image \d+ \(texture \d+(, texture \d+)*\) took longer than 0\.5 s and was stopped\.$/);
    released(h);
  });

  it('a worker that crashes fails the run and releases everything', async () => {
    const h = await reachStep('resizing');
    h.run.resizes[0]!.fail('out of memory');
    await flush();
    expect(h.session.getState()).toMatchObject({ status: 'failed', message: expect.stringContaining('out of memory') });
    released(h);
  });

  it('a resize error fails the run with the reason', async () => {
    const h = await reachStep('resizing');
    const req = h.run.resizes[0]!.posted[0]!;
    if (req.type !== 'resize') throw new Error('x');
    h.run.resizes[0]!.emit({ type: 'error', id: req.id, message: 'decode failed' });
    await flush();
    expect(h.session.getState()).toMatchObject({ status: 'failed', message: expect.stringContaining('decode failed') });
    released(h);
  });

  it('a failed transform and a rejected verification both end in failed with released resources', async () => {
    const h = await reachStep('transforming');
    h.run.transforms[0]!.emit({ type: 'failed', error: { kind: 'transform-failed', message: 'library exploded' } });
    await flush();
    expect(h.session.getState()).toMatchObject({ status: 'failed', message: 'library exploded' });
    released(h);
    const v = await reachStep('verifying', async () => { throw new Error('re-inspection failed'); });
    await flush();
    expect(v.session.getState()).toMatchObject({ status: 'failed', message: 're-inspection failed' });
    released(v);
  });

  it('a refused scan names the unsupported items, creates no resize worker, and releases the transform worker', async () => {
    const h = makeSession();
    h.session.start(fixtureInput({ perTexture: PER }));
    h.run.transforms[0]!.emit({ type: 'scan-refused', error: { kind: 'unsupported-content', message: 'Contains KHR_draco_mesh_compression', items: [{ kind: 'extension', name: 'KHR_draco_mesh_compression', where: '/extensionsUsed/0', reason: 'no' }] } });
    await flush();
    const s = h.session.getState();
    expect(s).toMatchObject({ status: 'refused', reason: expect.stringContaining('KHR_draco_mesh_compression') });
    expect(h.run.resizes).toHaveLength(0);
    released(h);
  });
});

describe('start rules', () => {
  it('rejects a second start while running, without disturbing the first run', async () => {
    const h = makeSession();
    h.session.start(fixtureInput({ perTexture: PER }));
    const again = h.session.start(fixtureInput({ perTexture: PER }));
    expect(again).toMatchObject({ started: false });
    expect(h.run.transforms).toHaveLength(1);
    expect(h.session.getState().status).toBe('running');
    h.session.dispose();
  });

  it('a requested resize that would change nothing reports "No changes made" with the reason, starting no worker', () => {
    const h = makeSession();
    const r = h.session.start(fixtureInput({ dedup: false, prune: false, perTexture: new Map([[0, 4096]]) }));
    expect(r).toEqual({ started: false, reason: 'No changes made.' });
    const s = h.session.getState();
    expect(s.status).toBe('unchanged');
    if (s.status === 'unchanged') expect(s.images[0]!.reason).toMatch(/never enlarged/);
    expect(h.run.transforms).toHaveLength(0);
  });
  it('nothing selected at all is still refused with what to select', () => {
    const h = makeSession();
    h.session.start(fixtureInput({ dedup: false, prune: false, perTexture: new Map() }));
    expect(h.session.getState()).toMatchObject({ status: 'refused', reason: expect.stringContaining('Nothing to do') });
  });

  it('refuses when the estimated memory exceeds the budget, stating the numbers', () => {
    const h = makeSession({ limits: { memoryBytes: 100 } });
    h.session.start(fixtureInput({ perTexture: PER }));
    expect(h.session.getState()).toMatchObject({ status: 'refused', reason: expect.stringMatching(/exceeds the limit of 100/) });
    expect(h.run.transforms).toHaveLength(0);
  });

  it('refuses when the memory cannot be estimated', () => {
    const h = makeSession();
    h.session.start(fixtureInput({ perTexture: PER, estimates: { decodedTextureBytes: null, vertices: 1, indices: 1 } }));
    expect(h.session.getState()).toMatchObject({ status: 'refused', reason: expect.stringContaining('cannot be estimated') });
  });

  it('stops the run when real usage passes the budget, even though the estimate fitted', async () => {
    const probe = makeSession();
    probe.session.start(fixtureInput({ perTexture: PER }));
    const h = makeSession({ limits: { memoryBytes: 2_000_000 } });
    h.session.start(fixtureInput({ perTexture: PER }));
    expect(h.session.getState().status).toBe('running'); // the estimate fitted
    h.run.transforms[0]!.emit({ type: 'scan-ok' });
    await flush();
    const req = h.run.resizes[0]!.posted[0]!;
    if (req.type !== 'resize') throw new Error('x');
    h.run.resizes[0]!.emit({ type: 'decoded', id: req.id, width: 4000, height: 4000 }); // far larger than the header said
    await flush();
    expect(h.session.getState()).toMatchObject({ status: 'failed', message: expect.stringContaining('maxOptimizeMemoryBytes') });
    released(h);
    probe.session.dispose();
  });

  it('never modifies or detaches the original bytes', async () => {
    const input = fixtureInput({ perTexture: PER });
    const before = Array.from(new Uint8Array(input.bytes));
    const h = makeSession({ auto: true });
    h.session.start(input);
    for (let i = 0; i < 50 && h.session.getState().status === 'running'; i++) await flush();
    expect(input.bytes.byteLength).toBe(before.length); // a transferred buffer would have byteLength 0
    expect(Array.from(new Uint8Array(input.bytes))).toEqual(before);
  });
});

describe('a new model cancels and discards', () => {
  it('bind(): a controller entering "loading" cancels a running optimization and discards a finished one', async () => {
    let listener: ((s: { status: string }) => void) | null = null;
    const source = { subscribe: (l: (s: { status: string }) => void) => { listener = l; return () => undefined; } };
    const h = makeSession({ auto: true });
    h.session.bind(source);
    h.session.start(fixtureInput({ perTexture: PER }));
    (listener as unknown as (s: { status: string }) => void)({ status: 'loading' });
    expect(h.session.getState().status).toBe('idle');
    released(h);
    h.session.start(fixtureInput({ perTexture: PER }));
    for (let i = 0; i < 50 && h.session.getState().status === 'running'; i++) await flush();
    expect(h.session.getState().status).toBe('done');
    (listener as unknown as (s: { status: string }) => void)({ status: 'loading' });
    expect(h.session.getState().status).toBe('idle');
  });
});

describe('download name and object URLs', () => {
  it('every created URL is revoked on discard, on a new run, and on dispose', async () => {
    const h = makeSession({ auto: true });
    const run = async () => { h.session.start(fixtureInput({ perTexture: PER })); for (let i = 0; i < 50 && h.session.getState().status === 'running'; i++) await flush(); };
    await run();
    const a = h.session.createDownload()!;
    expect(a.fileName).toBe('table-optimized.glb');
    expect(h.session.stats.liveUrls).toBe(1);
    h.session.discard();
    expect(h.urls.revoked).toEqual([a.url]);
    await run();
    const b = h.session.createDownload()!;
    await run(); // a new run revokes the previous run's URL
    expect(h.urls.revoked).toContain(b.url);
    const c = h.session.createDownload()!;
    h.session.dispose();
    expect(h.urls.revoked).toContain(c.url);
    expect(h.urls.created.every((u) => h.urls.revoked.includes(u))).toBe(true);
    expect(h.session.stats.liveUrls).toBe(0);
  });

  it('there is no download before the copy exists', () => {
    expect(makeSession().session.createDownload()).toBeNull();
  });
});

describe('ResourceScope', () => {
  it('releases in reverse order, exactly once, and survives a throwing release', () => {
    const order: string[] = [];
    const scope = new ResourceScope();
    scope.track(() => order.push('a'));
    scope.track(() => { order.push('b'); throw new Error('boom'); });
    const early = scope.track(() => order.push('c'));
    early();
    early();
    scope.releaseAll();
    scope.releaseAll();
    expect(order).toEqual(['c', 'b', 'a']);
    expect(scope.liveCount).toBe(0);
  });
});