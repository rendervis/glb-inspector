// Regression: bound the UNDERLYING parser work, not just the UI requests.
// Reported failure: start a valid file whose parser stays unresolved, select another valid file; the abort-aware
// deadline wrapper rejected the first wait, so the second parser started while the first was still running.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { InspectorController, type FileSource } from './controller';
import { countingParser } from './countingParser';
import { RELOAD_MESSAGE } from './parserSlot';
import type { Timers } from './safety/abortable';

const GOOD = toArrayBuffer(buildSideTableGlb());
const file = (name: string): FileSource => ({ name, size: GOOD.byteLength, arrayBuffer: async () => GOOD });
const flush = () => new Promise((r) => setTimeout(r, 0));
function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = { set: (fn) => { pending.set(next, fn); return next++; }, clear: (h) => { pending.delete(h as number); } };
  return { timers, fire: () => { const due = [...pending.values()]; pending.clear(); due.forEach((f) => f()); } };
}
function setup() {
  const counter = countingParser();
  const clock = fakeTimers();
  const controller = new InspectorController(counter.parse, { timers: clock.timers });
  return { counter, clock, controller };
}
/** Settle every parser that is currently pending, repeatedly, until the controller has nothing left to start. */
async function settleAll(counter: ReturnType<typeof countingParser>) {
  for (let i = 0; i < 40; i++) {
    await flush();
    const open = counter.pending.filter((p) => !p.settled);
    if (open.length === 0) { await flush(); if (counter.pending.every((p) => p.settled)) return; }
    open.forEach((p) => p.resolve());
  }
}

describe('maximum simultaneously active underlying parsers', () => {
  it('sequential loads: never more than 1', async () => {
    const { counter, controller } = setup();
    for (let i = 0; i < 5; i++) {
      const done = controller.open(file(`f${i}.glb`));
      await flush();
      counter.pending[i]!.resolve();
      await done;
    }
    expect(counter.stats()).toMatchObject({ started: 5, max: 1, active: 0 });
    expect(controller.parserStats.maxActive).toBe(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'f4.glb' });
  });

  it('the reported scenario: a second file chosen while the first parser is unresolved', async () => {
    const { counter, controller } = setup();
    const first = controller.open(file('first.glb'));
    await flush();
    expect(counter.stats().active).toBe(1);
    const second = controller.open(file('second.glb')); // the wait for the first is cancelled here
    await flush();
    await flush();
    expect(counter.stats()).toMatchObject({ started: 1, active: 1, max: 1 }); // the second parser has NOT started
    counter.pending[0]!.resolve(); // the first parser finally settles ...
    await first;
    await flush();
    expect(counter.stats().started).toBe(2); // ... and only then does the second start
    counter.pending[1]!.resolve();
    await second;
    expect(counter.stats().max).toBe(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'second.glb' });
  });

  it('rapidly repeated loads, in one turn and across turns: never more than 1', async () => {
    const { counter, controller } = setup();
    const all = Array.from({ length: 20 }, (_, i) => controller.open(file(`a${i}.glb`)));
    await flush();
    const more = [];
    for (let i = 0; i < 10; i++) { more.push(controller.open(file(`b${i}.glb`))); await flush(); }
    await settleAll(counter);
    await Promise.all([...all, ...more]);
    expect(counter.stats().max).toBe(1);
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'b9.glb' });
  });

  it('deadline-expired loads: the stuck parser blocks further starts, then loading resumes when it settles', async () => {
    const { counter, clock, controller } = setup();
    const first = controller.open(file('stuck.glb'));
    await flush();
    clock.fire(); // the parse deadline passes with the parser still unresolved
    await first;
    expect(controller.getState()).toMatchObject({ status: 'error', message: expect.stringContaining(RELOAD_MESSAGE) });
    for (let i = 0; i < 3; i++) {
      await controller.open(file(`more${i}.glb`));
      expect(controller.getState()).toMatchObject({ status: 'error', message: RELOAD_MESSAGE });
    }
    expect(counter.stats()).toMatchObject({ started: 1, active: 1, max: 1 });
    expect(controller.slotState).toBe('abandoned');
    counter.pending[0]!.resolve(); // the stuck parse finally finishes
    await flush();
    expect(controller.slotState).toBe('free');
    const next = controller.open(file('after.glb'));
    await flush();
    counter.pending[1]!.resolve();
    await next;
    expect(counter.stats()).toMatchObject({ started: 2, max: 1 });
    expect(controller.getState()).toMatchObject({ status: 'ready', fileName: 'after.glb' });
  });

  it('random sequences of opens, settlements and deadlines never exceed 1 (property)', async () => {
    const op = fc.oneof(
      fc.constant({ t: 'open' as const }),
      fc.constant({ t: 'fire' as const }),
      fc.record({ t: fc.constant('settle' as const), i: fc.nat(9), ok: fc.boolean() }),
      fc.constant({ t: 'tick' as const }),
    );
    await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 40 }), async (ops) => {
      const { counter, clock, controller } = setup();
      let n = 0;
      for (const o of ops) {
        if (o.t === 'open') void controller.open(file(`r${n++}.glb`));
        else if (o.t === 'fire') clock.fire();
        else if (o.t === 'settle') { const e = counter.pending[o.i % Math.max(1, counter.pending.length)]; if (e) o.ok ? e.resolve() : e.reject(new Error('x')); }
        await flush();
        expect(counter.stats().active).toBeLessThanOrEqual(1);
      }
      expect(counter.stats().max).toBeLessThanOrEqual(1);
      controller.dispose();
    }), { numRuns: 50 });
  });
});