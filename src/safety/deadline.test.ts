import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AbortedError, DeadlineError, withDeadline, type Timers } from './abortable';
import { resolveAnalysisDeadlineMs } from './deadline';

function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = {
    set: (fn) => { pending.set(next, fn); return next++; },
    clear: (h) => { pending.delete(h as number); },
  };
  return { timers, pending, fire: () => [...pending.values()].forEach((f) => f()) };
}

describe('resolveAnalysisDeadlineMs', () => {
  it('can only shorten the deadline', () => {
    fc.assert(fc.property(fc.string(), fc.integer({ min: 1, max: 10 ** 9 }), (junk, base) => {
      expect(resolveAnalysisDeadlineMs(`?analysisDeadlineMs=${encodeURIComponent(junk)}`, base)).toBeLessThanOrEqual(base);
    }));
    fc.assert(fc.property(fc.integer({ min: 0, max: 10 ** 12 }), fc.integer({ min: 1, max: 10 ** 9 }), (n, base) => {
      const r = resolveAnalysisDeadlineMs(`?analysisDeadlineMs=${n}`, base);
      expect(r).toBeLessThanOrEqual(base);
      if (n >= 1 && n < base) expect(r).toBe(n);
    }));
  });
  it('ignores absent or malformed values', () => {
    expect(resolveAnalysisDeadlineMs('', 45000)).toBe(45000);
    expect(resolveAnalysisDeadlineMs('?analysisDeadlineMs=abc', 45000)).toBe(45000);
    expect(resolveAnalysisDeadlineMs('?analysisDeadlineMs=-5', 45000)).toBe(45000);
  });
});

describe('withDeadline', () => {
  it('rejects with DeadlineError when the timer fires', async () => {
    const f = fakeTimers();
    const p = withDeadline(new Promise<number>(() => {}), 10, 'Read', { timers: f.timers });
    f.fire();
    await expect(p).rejects.toBeInstanceOf(DeadlineError);
    expect(f.pending.size).toBe(0);
  });
  it('clears the timer on success and on failure', async () => {
    const f = fakeTimers();
    await expect(withDeadline(Promise.resolve(1), 10, 'x', { timers: f.timers })).resolves.toBe(1);
    expect(f.pending.size).toBe(0);
    await expect(withDeadline(Promise.reject(new Error('no')), 10, 'x', { timers: f.timers })).rejects.toThrow('no');
    expect(f.pending.size).toBe(0);
  });
  it('rejects with AbortedError on abort, before or during', async () => {
    const f = fakeTimers();
    const c = new AbortController();
    const p = withDeadline(new Promise<number>(() => {}), 10, 'x', { timers: f.timers, signal: c.signal });
    c.abort();
    await expect(p).rejects.toBeInstanceOf(AbortedError);
    expect(f.pending.size).toBe(0);
    await expect(withDeadline(Promise.resolve(1), 10, 'x', { timers: f.timers, signal: c.signal })).rejects.toBeInstanceOf(AbortedError);
  });
});