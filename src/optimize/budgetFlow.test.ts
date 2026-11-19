// The file-size budget workflow in the session: candidates run one after another in ONE run (one deadline, one memory
// meter), each from the original, and the run stops at the first verified copy that meets the target.
import { describe, expect, it } from 'vitest';
import { estimateOptimizeMemory } from './budget';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { OptimizeSession, type BudgetCandidate } from './session';
import { FakePort, fakeTimers, fixtureInput, flush, STUB_REPORT } from './testKit';

const ORIGINAL = fixtureInput().bytes.byteLength;
/** Candidates with real resize work on the fixture's textures (0 and 2 are resizable PNGs). */
const cands = (...sides: number[]): BudgetCandidate[] => [
  { label: 'Cleanup only', maxSide: null, perTexture: new Map() },
  ...sides.map((s) => ({ label: `max ${s}`, maxSide: s, perTexture: new Map([[0, s], [2, s]]) })),
];

/** A runner whose n-th transform writes a copy of `sizes[n]` bytes; resizes always succeed. Records every request. */
function sizedRunner(sizes: number[]) {
  const transforms: Array<FakePort<TransformRequest, TransformReply>> = [];
  const resizes: Array<FakePort<ResizeRequest, ResizeReply>> = [];
  const transformRequests: TransformRequest[] = [];
  const resizeRequests: ResizeRequest[] = [];
  let n = 0;
  const runner: OptimizeRunner = {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      const post = port.post.bind(port);
      port.post = (m) => { post(m); transformRequests.push(m); queueMicrotask(() => {
        if (m.type === 'scan') port.emit({ type: 'scan-ok' });
        else port.emit({ type: 'transformed', bytes: new ArrayBuffer(sizes[n++] ?? 1), report: STUB_REPORT });
      }); };
      transforms.push(port);
      return port;
    },
    resizeWorker: () => {
      const port = new FakePort<ResizeRequest, ResizeReply>();
      const post = port.post.bind(port);
      port.post = (m) => { post(m); if (m.type !== 'resize') return; resizeRequests.push(m); queueMicrotask(() => {
        port.emit({ type: 'decoded', id: m.id, width: m.declared.width, height: m.declared.height });
        port.emit({ type: 'result', id: m.id, imageIndex: m.imageIndex, bytes: new ArrayBuffer(10), mimeType: m.mimeType, width: Math.max(1, m.maxDimension), height: Math.max(1, m.maxDimension), fromBytes: m.bytes.byteLength, toBytes: 10 });
      }); };
      resizes.push(port);
      return port;
    },
  };
  return { runner, transforms, resizes, transformRequests, resizeRequests };
}

interface V { size: number; ok: boolean }
function harness(sizes: number[], opts: { reject?: (size: number, call: number) => boolean; verify?: (o: Uint8Array) => Promise<V>; memoryBytes?: number } = {}) {
  const run = sizedRunner(sizes);
  const clock = fakeTimers();
  const verifyCalls: number[] = [];
  let released = 0;
  const session = new OptimizeSession<V>({
    runner: run.runner, timers: clock.timers, limits: { runDeadlineMs: 1000, taskDeadlineMs: 500, ...(opts.memoryBytes !== undefined ? { memoryBytes: opts.memoryBytes } : {}) },
    verify: opts.verify ?? (async (o) => { verifyCalls.push(o.byteLength); return { size: o.byteLength, ok: !(opts.reject?.(o.byteLength, verifyCalls.length) ?? false) }; }),
    exportAllowed: (v) => v.ok,
    release: () => { released++; },
  });
  return { session, run, clock, verifyCalls, releases: () => released };
}
const settle = async (s: OptimizeSession<V>) => { for (let i = 0; i < 200 && s.getState().status === 'running'; i++) await flush(); };
const start = (h: ReturnType<typeof harness>, targetBytes: number, candidates = cands(32, 16, 8)) =>
  h.session.start(fixtureInput({ plan: { targetBytes, candidates } }));
const releasedAll = (h: ReturnType<typeof harness>) => {
  expect([...h.run.transforms, ...h.run.resizes].every((p) => p.terminated)).toBe(true);
  expect(h.session.stats.liveResources).toBe(0);
  expect(h.session.stats.meterBytes).toBe(0);
  expect(h.clock.pending.size).toBe(0);
};

describe('file-size budget: which copy is kept', () => {
  it('a target met by cleanup alone stops after the first attempt, without resizing anything', async () => {
    const h = harness([500]);
    expect(start(h, 600).started).toBe(true);
    await settle(h.session);
    const s = h.session.getState();
    expect(s.status).toBe('done');
    if (s.status !== 'done') return;
    expect(s.result.output.byteLength).toBe(500);
    expect(s.result.budget).toMatchObject({ targetBytes: 600, met: true, chosen: 0 });
    expect(s.result.budget!.attempts.map((a) => a.outcome)).toEqual(['verified']);
    expect(h.run.resizeRequests).toHaveLength(0);
    expect(h.run.transformRequests.filter((r) => r.type === 'transform')).toHaveLength(1);
    releasedAll(h);
  });

  it('a target met by resizing stops at the FIRST verified copy under it; smaller resolutions are not tried', async () => {
    const h = harness([900, 700, 400, 100]);
    start(h, 500);
    await settle(h.session);
    const s = h.session.getState();
    if (s.status !== 'done') throw new Error(s.status);
    expect(s.result.output.byteLength).toBe(400);
    expect(s.result.budget).toMatchObject({ met: true, chosen: 2 });
    expect(s.result.budget!.attempts.map((a) => [a.maxSide, a.outputBytes, a.metTarget])).toEqual([[null, 900, false], [32, 700, false], [16, 400, true]]);
    expect(h.run.transformRequests.filter((r) => r.type === 'transform')).toHaveLength(3); // the 8 px candidate never ran
    expect(Math.min(...h.run.resizeRequests.map((r) => r.type === 'resize' ? r.maxDimension : Infinity))).toBe(16);
    releasedAll(h);
  });

  it('every candidate starts from the ORIGINAL: same input bytes for each transform, original image bytes for each resize', async () => {
    const h = harness([900, 700, 400]);
    start(h, 500);
    await settle(h.session);
    const transforms = h.run.transformRequests.filter((r): r is Extract<TransformRequest, { type: 'transform' }> => r.type === 'transform');
    expect(transforms.map((r) => r.bytes.byteLength)).toEqual([ORIGINAL, ORIGINAL, ORIGINAL]);
    const input = fixtureInput();
    for (const r of h.run.resizeRequests) if (r.type === 'resize') expect(r.bytes.byteLength).toBe(input.imageBytes(r.imageIndex)!.byteLength);
  });

  it('an impossible target keeps the smallest verified copy and says the target was not met', async () => {
    const h = harness([900, 800, 700, 650]);
    start(h, 100);
    await settle(h.session);
    const s = h.session.getState();
    if (s.status !== 'done') throw new Error(s.status);
    expect(s.result.output.byteLength).toBe(650);
    expect(s.result.budget).toMatchObject({ met: false, chosen: 3 });
    expect(s.result.budget!.attempts).toHaveLength(4); // cleanup + at most three resolutions
    releasedAll(h);
  });

  it('with no saving at all, the original stays the best version: no copy, the preview is released', async () => {
    const big = ORIGINAL + 50;
    const h = harness([big, big, big, big]);
    start(h, 100);
    await settle(h.session);
    const s = h.session.getState();
    expect(s.status).toBe('unchanged');
    if (s.status !== 'unchanged') return;
    expect(s.kept).toBeNull();
    expect(s.budget).toMatchObject({ met: false, chosen: null });
    expect(s.reasons?.[0]).toMatch(/original is kept as the best version/);
    expect(h.releases()).toBeGreaterThan(0);
    releasedAll(h);
  });

  it('a candidate that fails verification is never kept; the next one is tried', async () => {
    const h = harness([900, 450, 300], { reject: (size) => size === 450 });
    start(h, 500);
    await settle(h.session);
    const s = h.session.getState();
    if (s.status !== 'done') throw new Error(s.status);
    expect(s.result.output.byteLength).toBe(300);
    expect(s.result.budget!.attempts.map((a) => a.outcome)).toEqual(['verified', 'rejected', 'verified']);
    expect(s.result.verification.ok).toBe(true);
  });

  it('when a later candidate was rejected, the kept copy is attached and verified again, so screen and download match', async () => {
    const h = harness([600, 550, 520, 510], { reject: (size) => size !== 600 });
    start(h, 100);
    await settle(h.session);
    const s = h.session.getState();
    if (s.status !== 'done') throw new Error(s.status);
    expect(s.result.output.byteLength).toBe(600);
    expect(h.verifyCalls).toEqual([600, 550, 520, 510, 600]); // last call: the kept copy again
    expect(s.result.verification).toEqual({ size: 600, ok: true });
  });

  it('when no candidate passes verification, the last failing one is reported (it cannot be downloaded)', async () => {
    const h = harness([600, 550], { reject: () => true });
    start(h, 100, cands(32));
    await settle(h.session);
    const s = h.session.getState();
    if (s.status !== 'done') throw new Error(s.status);
    expect(s.result.verification.ok).toBe(false);
    expect(s.result.budget!.chosen).toBeNull();
  });
});

describe('file-size budget: one bounded, cancellable workflow', () => {
  it('has ONE run deadline for all candidates (never one per attempt) and times out with everything released', async () => {
    let gate: () => void = () => undefined;
    const h = harness([900, 700, 400], { verify: (o) => (o.byteLength === 700 ? new Promise<V>((r) => { gate = () => r({ size: 700, ok: true }); }) : Promise.resolve({ size: o.byteLength, ok: true })) });
    start(h, 500);
    for (let i = 0; i < 50; i++) await flush();
    expect(h.session.getState()).toMatchObject({ status: 'running', step: 'verifying', attempt: 2, attemptsTotal: 4 });
    const runTimers = [...h.clock.pending.values()].filter((t) => t.ms === 1000);
    expect(runTimers).toHaveLength(1);
    h.clock.fire(1000);
    expect(h.session.getState()).toEqual({ status: 'timed-out', deadlineMs: 1000 });
    releasedAll(h);
    gate();
    await flush();
    expect(h.session.getState().status).toBe('timed-out'); // the late verification changes nothing
  });

  it('cancel during the second attempt drops the kept copy and every worker, timer and byte', async () => {
    const h = harness([900, 700], { verify: (o) => (o.byteLength === 700 ? new Promise<V>(() => undefined) : Promise.resolve({ size: o.byteLength, ok: true })) });
    start(h, 500);
    for (let i = 0; i < 50; i++) await flush();
    expect(h.session.stats.meterBytes).toBeGreaterThan(900); // the original and the kept 900-byte copy are both counted
    h.session.cancel();
    expect(h.session.getState().status).toBe('cancelled');
    releasedAll(h);
  });

  it('opening another file during the workflow discards it like cancel', async () => {
    const h = harness([900, 700], { verify: () => new Promise<V>(() => undefined) });
    let listener: (s: { status: string }) => void = () => undefined;
    h.session.bind({ subscribe: (l) => { listener = l; return () => undefined; } });
    start(h, 500);
    for (let i = 0; i < 20; i++) await flush();
    listener({ status: 'loading' });
    expect(h.session.getState().status).toBe('idle');
    releasedAll(h);
  });

  it('the memory estimate counts the copy kept between attempts: a limit that fits one run refuses the budget workflow', () => {
    const input = fixtureInput();
    const single = estimateOptimizeMemory({ fileBytes: ORIGINAL, ...input.estimates, resizes: [] });
    if (!single.ok) throw new Error('x');
    // big enough for any single candidate's resizes (tiny images), but not for one candidate plus a kept copy
    const limit = single.estimate.total + 5000;
    const h = harness([500], { memoryBytes: limit });
    const r = start(h, 100, cands(32));
    expect(r.started).toBe(false);
    expect(h.session.getState()).toMatchObject({ status: 'refused' });
    expect(h.run.transforms).toHaveLength(0);
    const one = harness([500], { memoryBytes: limit });
    expect(one.session.start(fixtureInput()).started).toBe(true); // the same limit admits a single run
  });

  it('the live meter fails the run when the kept copy plus the next candidate exceed the budget', async () => {
    // The second candidate alone fits beside the original (original + C = limit - 1000), but not beside the kept first
    // copy (0.9 x original, more than 1000 bytes): the failure can only come from counting the kept copy.
    const limit = 8 * 1024 * 1024;
    const kept = Math.floor(ORIGINAL * 0.9);
    expect(kept).toBeGreaterThan(1000);
    const h = harness([kept, limit - ORIGINAL - 1000], { memoryBytes: limit });
    start(h, 10, cands(32));
    await settle(h.session);
    const s = h.session.getState();
    expect(s.status).toBe('failed');
    if (s.status === 'failed') expect(s.message).toMatch(/maxOptimizeMemoryBytes|memory/i);
    releasedAll(h);
  });
});