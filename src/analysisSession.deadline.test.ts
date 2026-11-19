import fc from 'fast-check';
import { Group } from 'three';
import { describe, expect, it } from 'vitest';
import { buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { AnalysisSession, type AnalysisHandle } from './analysisSession';
import { CancelledError, type AnalysisProgress, type Measurements } from './analysis/types';
import type { FileSource } from './controller';
import type { Timers } from './safety/abortable';
import { makeController } from './testUtils';

const GOOD = toArrayBuffer(buildSideTableGlb());
const source = (name: string): FileSource => ({ name, arrayBuffer: () => Promise.resolve(GOOD) });
const M: Measurements = { outcomes: {}, metrics: null, validator: null, limitations: [], durationMs: 1 };

function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = { set: (fn) => { pending.set(next, fn); return next++; }, clear: (h) => { pending.delete(h as number); } };
  return { timers, pending, fire: () => { const due = [...pending.values()]; pending.clear(); due.forEach((f) => f()); } };
}
function fakeRunner() {
  const runs: Array<{ resolve: (m: Measurements) => void; reject: (e: unknown) => void; terminated: boolean; progress: (p: AnalysisProgress) => void }> = [];
  const start = (_b: ArrayBuffer, progress: (p: AnalysisProgress) => void): AnalysisHandle => {
    let resolve!: (m: Measurements) => void;
    let reject!: (e: unknown) => void;
    const result = new Promise<Measurements>((res, rej) => { resolve = res; reject = rej; });
    const run = { resolve, reject, terminated: false, progress };
    runs.push(run);
    return { result, cancel: () => { run.terminated = true; reject(new CancelledError()); } };
  };
  return { runs, start };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
async function setup(deadlineMs = 1000) {
  const runner = fakeRunner();
  const clock = fakeTimers();
  const controller = makeController(async () => new Group());
  const session = new AnalysisSession(runner.start, { deadlineMs, timers: clock.timers });
  session.bind(controller);
  await controller.open(source('a.glb'));
  return { runner, clock, controller, session };
}

describe('analysis deadline', () => {
  it('terminates the worker, reports timed-out with the deadline, and clears the timer', async () => {
    const { runner, clock, session } = await setup(1500);
    expect(clock.pending.size).toBe(1);
    clock.fire();
    expect(session.getState()).toEqual({ status: 'timed-out', deadlineMs: 1500 });
    expect(runner.runs[0]!.terminated).toBe(true);
    expect(clock.pending.size).toBe(0);
    await flush();
    expect(session.getState().status).toBe('timed-out'); // the terminated worker's rejection does not overwrite it
  });
  it('ignores a result that arrives after the timeout', async () => {
    const { runner, clock, session } = await setup();
    clock.fire();
    runner.runs[0]!.resolve(M);
    await flush();
    expect(session.getState().status).toBe('timed-out');
  });
  it('retry starts a new worker and can finish', async () => {
    const { runner, clock, session } = await setup();
    clock.fire();
    session.retry();
    expect(runner.runs).toHaveLength(2);
    expect(session.getState().status).toBe('running');
    expect(clock.pending.size).toBe(1);
    runner.runs[1]!.resolve(M);
    await flush();
    expect(session.getState().status).toBe('done');
    expect(clock.pending.size).toBe(0);
  });
  it('cancel clears the timer and a later retry works', async () => {
    const { runner, clock, session } = await setup();
    session.cancel();
    expect(session.getState().status).toBe('cancelled');
    expect(clock.pending.size).toBe(0);
    expect(runner.runs[0]!.terminated).toBe(true);
    session.retry();
    expect(runner.runs).toHaveLength(2);
  });
  it('a new file clears the old timer and drops the retained buffer on reset', async () => {
    const { clock, controller, session } = await setup();
    await controller.open(source('b.glb'));
    expect(clock.pending.size).toBe(1);
    controller.dispose();
    expect(clock.pending.size).toBe(0);
    session.retry(); // nothing retained
    expect(session.getState().status).toBe('idle');
  });
  it('never ends in a running state without a timer (property)', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('fire', 'cancel', 'retry', 'resolve', 'open'), { maxLength: 12 }), async (ops) => {
      const { runner, clock, controller, session } = await setup();
      for (const op of ops) {
        if (op === 'fire') clock.fire();
        else if (op === 'cancel') session.cancel();
        else if (op === 'retry') session.retry();
        else if (op === 'open') await controller.open(source('n.glb'));
        else runner.runs[runner.runs.length - 1]!.resolve(M);
        await flush();
      }
      const running = session.getState().status === 'running';
      expect(clock.pending.size).toBe(running ? 1 : 0);
      controller.dispose();
    }), { numRuns: 40 });
  });
});