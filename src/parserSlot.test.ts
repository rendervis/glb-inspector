import fc from 'fast-check';
import { Group } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { countingParser } from './countingParser';
import { ParserSlot, RELOAD_MESSAGE, ReloadRequiredError } from './parserSlot';
import { AbortedError, DeadlineError, type Timers } from './safety/abortable';

function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = { set: (fn) => { pending.set(next, fn); return next++; }, clear: (h) => { pending.delete(h as number); } };
  return { timers, pending, fire: () => { const due = [...pending.values()]; pending.clear(); due.forEach((f) => f()); } };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const buffer = new ArrayBuffer(8);

function setup() {
  const counter = countingParser();
  const clock = fakeTimers();
  const late = vi.fn();
  const slot = new ParserSlot(counter.parse, { timers: clock.timers, releaseLate: late });
  return { counter, clock, late, slot };
}

describe('ParserSlot', () => {
  it('runs one parser at a time and starts the next only when the first settles', async () => {
    const { counter, slot } = setup();
    const lease1 = await slot.acquire();
    const p1 = lease1.parse(buffer, 1000);
    const second = slot.acquire();
    await flush();
    expect(slot.state).toBe('held');
    expect(counter.stats().started).toBe(1);
    counter.pending[0]!.resolve();
    await p1;
    const lease2 = await second;
    void lease2.parse(buffer, 1000);
    await flush();
    expect(counter.stats()).toMatchObject({ started: 2, max: 1 });
  });

  it('keeps the slot held when the wait is aborted, and releases the late result exactly once', async () => {
    const { counter, late, slot } = setup();
    const abort = new AbortController();
    const lease = await slot.acquire(abort.signal);
    const wait = lease.parse(buffer, 1000, abort.signal);
    abort.abort();
    await expect(wait).rejects.toBeInstanceOf(AbortedError);
    expect(slot.state).toBe('held'); // the parser is still running
    const next = slot.acquire();
    await flush();
    expect(counter.stats().started).toBe(1);
    const g = new Group();
    counter.pending[0]!.resolve(g);
    await flush();
    expect(late).toHaveBeenCalledTimes(1);
    const lease2 = await next;
    expect(slot.state).toBe('held');
    void lease2.parse(buffer, 1000);
    expect(counter.stats().max).toBe(1);
  });

  it('abandons a parser at its deadline, refuses new loads with the reload message, and recovers when it settles', async () => {
    const { counter, clock, late, slot } = setup();
    const lease = await slot.acquire();
    const wait = lease.parse(buffer, 500);
    const queued = slot.acquire();
    const queuedResult = queued.then(() => 'got', (e: unknown) => e);
    clock.fire();
    await expect(wait).rejects.toBeInstanceOf(DeadlineError);
    expect(slot.state).toBe('abandoned');
    expect(await queuedResult).toBeInstanceOf(ReloadRequiredError);
    await expect(slot.acquire()).rejects.toThrow(RELOAD_MESSAGE);
    expect(counter.stats()).toMatchObject({ started: 1, active: 1 });
    counter.pending[0]!.resolve();
    await flush();
    expect(late).toHaveBeenCalledTimes(1);
    expect(slot.state).toBe('free');
    const again = await slot.acquire();
    void again.parse(buffer, 500);
    expect(counter.stats()).toMatchObject({ started: 2, max: 1 });
  });

  it('frees the slot when the parser rejects, and when a lease is dropped before starting', async () => {
    const { counter, slot } = setup();
    const lease = await slot.acquire();
    const wait = lease.parse(buffer, 500);
    counter.pending[0]!.reject(new Error('bad file'));
    await expect(wait).rejects.toThrow('bad file');
    expect(slot.state).toBe('free');
    const abort = new AbortController();
    const lease2 = await slot.acquire(abort.signal);
    abort.abort();
    await expect(lease2.parse(buffer, 500, abort.signal)).rejects.toBeInstanceOf(AbortedError);
    expect(slot.state).toBe('free');
    expect(counter.stats().started).toBe(1);
  });

  it('clears the watchdog timer when the parser settles', async () => {
    const { counter, clock, slot } = setup();
    const lease = await slot.acquire();
    const wait = lease.parse(buffer, 500);
    expect(clock.pending.size).toBe(1);
    counter.pending[0]!.resolve();
    await wait;
    expect(clock.pending.size).toBe(0);
  });

  it('never runs more than one parser, whatever the order of events (property)', async () => {
    const op = fc.oneof(
      fc.constant({ t: 'acquire' as const }),
      fc.constant({ t: 'abortLast' as const }),
      fc.constant({ t: 'fire' as const }),
      fc.record({ t: fc.constant('settle' as const), i: fc.nat(6), ok: fc.boolean() }),
    );
    await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 30 }), async (ops) => {
      const { counter, clock, late, slot } = setup();
      const aborts: AbortController[] = [];
      for (const o of ops) {
        if (o.t === 'acquire') {
          const ac = new AbortController();
          aborts.push(ac);
          void slot.acquire(ac.signal).then((lease) => lease.parse(buffer, 500, ac.signal)).catch(() => undefined);
        } else if (o.t === 'abortLast') aborts[aborts.length - 1]?.abort();
        else if (o.t === 'fire') clock.fire();
        else {
          const entry = counter.pending[o.i % Math.max(1, counter.pending.length)];
          if (entry) o.ok ? entry.resolve() : entry.reject(new Error('x'));
        }
        await flush();
        expect(counter.stats().active).toBeLessThanOrEqual(1);
      }
      expect(counter.stats().max).toBeLessThanOrEqual(1);
      // every settled-late model was released at most once
      expect(late.mock.calls.length).toBeLessThanOrEqual(counter.stats().started);
    }), { numRuns: 60 });
  });
});