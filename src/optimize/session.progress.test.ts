import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fixtureInput, flush, makeSession } from './testKit';
import type { OptimizeState } from './session';

async function runToEnd(perTexture: Map<number, number>, opts: Parameters<typeof makeSession>[0] = {}) {
  const h = makeSession({ auto: true, ...opts });
  const seen: OptimizeState<string>[] = [];
  h.session.subscribe((s) => seen.push(s));
  const started = h.session.start(fixtureInput({ perTexture }));
  for (let i = 0; i < 60 && h.session.getState().status === 'running'; i++) await flush();
  return { h, seen, started };
}

describe('progress is monotone and truthful', () => {
  it('counts completed steps: scan, each image, transform, verify (property over which textures are selected)', async () => {
    await fc.assert(fc.asyncProperty(fc.subarray([0, 2], { minLength: 0 }), fc.integer({ min: 4, max: 31 }), async (picked, max) => {
      const per = new Map(picked.map((t) => [t, max] as [number, number]));
      const { seen, started } = await runToEnd(per);
      expect(started.started).toBe(true);
      const running = seen.filter((s): s is Extract<OptimizeState<string>, { status: 'running' }> => s.status === 'running');
      for (let i = 1; i < running.length; i++) expect(running[i]!.fraction).toBeGreaterThanOrEqual(running[i - 1]!.fraction);
      for (const r of running) {
        expect(r.fraction).toBeCloseTo(r.completedSteps / r.totalSteps, 10);
        expect(r.fraction).toBeLessThan(1); // never "complete" while running
        expect(r.imagesDone).toBe(r.images.length);
      }
      expect(running[0]!.completedSteps).toBe(0);
      expect(seen[seen.length - 1]!.status).toBe('done');
    }), { numRuns: 12 });
  });

  it('a texture result appears only after that texture finished resizing', async () => {
    const h = makeSession();
    h.session.start(fixtureInput({ perTexture: new Map([[0, 32], [2, 16]]) }));
    h.run.transforms[0]!.emit({ type: 'scan-ok' });
    await flush();
    expect(h.run.resizes).toHaveLength(2);
    const during = h.session.getState();
    expect(during.status === 'running' && during.images.filter((i) => i.status === 'resized')).toEqual([]);
    const first = h.run.resizes[0]!.posted[0]!;
    if (first.type !== 'resize') throw new Error('expected a resize request');
    h.run.resizes[0]!.emit({ type: 'decoded', id: first.id, width: first.declared.width, height: first.declared.height });
    const afterDecode = h.session.getState();
    expect(afterDecode.status === 'running' && afterDecode.images.length).toBe(0); // decoding is not a result
    h.run.resizes[0]!.emit({ type: 'result', id: first.id, imageIndex: first.imageIndex, bytes: new ArrayBuffer(8), mimeType: 'image/png', width: 32, height: 32, fromBytes: first.bytes.byteLength, toBytes: 8 });
    const afterResult = h.session.getState();
    expect(afterResult.status === 'running' && afterResult.images.map((i) => [i.imageIndex, i.status, i.toSize])).toEqual([[first.imageIndex, 'resized', [32, 32]]]);
    h.session.dispose();
  });
});

describe('concurrent resizes never exceed the limit', () => {
  it.each([1, 2])('with a limit of %s, at most that many are in flight and no worker holds two tasks', async (limit) => {
    const h = makeSession({ auto: true, limits: { concurrency: limit } });
    h.session.start(fixtureInput({ perTexture: new Map([[0, 32], [2, 16], [3, 8]]) }));
    for (let i = 0; i < 60 && h.session.getState().status === 'running'; i++) await flush();
    expect(h.session.getState().status).toBe('done');
    expect(h.run.stats().maxInFlight).toBeLessThanOrEqual(limit);
    expect(h.session.stats.maxResizesInFlight).toBeLessThanOrEqual(limit);
    expect(h.run.stats().maxPerPort).toBe(1);
    expect(h.run.resizes.length).toBeLessThanOrEqual(limit);
  });

  it('uses the hard limit when none is given', async () => {
    const h = makeSession({ auto: true, limits: { concurrency: undefined } });
    h.session.start(fixtureInput({ perTexture: new Map([[0, 32], [2, 16], [3, 8]]) }));
    for (let i = 0; i < 60 && h.session.getState().status === 'running'; i++) await flush();
    expect(h.run.stats().maxInFlight).toBeLessThanOrEqual(2);
  });
});