import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import { buildGlbWithExternalReferences, buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { AnalysisSession, type AnalysisHandle } from './analysisSession';
import { CancelledError, type AnalysisProgress, type Measurements } from './analysis/types';
import type { FileSource } from './controller';
import { makeController } from './testUtils';

const MEASUREMENTS = (tag: string): Measurements => ({ outcomes: {}, metrics: null, validator: null, limitations: [tag], durationMs: 1 });
const GOOD = toArrayBuffer(buildSideTableGlb());
const source = (name: string, data: ArrayBuffer = GOOD): FileSource => ({ name, arrayBuffer: () => Promise.resolve(data) });

function fakeRunner() {
  const runs: Array<{ buffer: ArrayBuffer; resolve: (m: Measurements) => void; reject: (e: unknown) => void; cancelled: boolean; progress: (p: AnalysisProgress) => void }> = [];
  const start = (buffer: ArrayBuffer, progress: (p: AnalysisProgress) => void): AnalysisHandle => {
    let resolve!: (m: Measurements) => void;
    let reject!: (e: unknown) => void;
    const result = new Promise<Measurements>((res, rej) => { resolve = res; reject = rej; });
    const run = { buffer, resolve, reject, cancelled: false, progress };
    runs.push(run);
    return { result, cancel: () => { run.cancelled = true; } };
  };
  return { runs, start };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup() {
  const runner = fakeRunner();
  const controller = makeController(async () => new Group());
  const session = new AnalysisSession(runner.start);
  session.bind(controller);
  return { runner, controller, session };
}

describe('AnalysisSession', () => {
  it('starts when a model is ready, reports progress, and finishes', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('a.glb'));
    expect(runner.runs).toHaveLength(1);
    expect(session.getState()).toMatchObject({ status: 'running', fraction: 0 });
    runner.runs[0]!.progress({ stage: 'Geometry and UVs', fraction: 0.5 });
    expect(session.getState()).toEqual({ status: 'running', stage: 'Geometry and UVs', fraction: 0.5 });
    runner.runs[0]!.resolve(MEASUREMENTS('first'));
    await flush();
    expect(session.getState()).toMatchObject({ status: 'done', measurements: { limitations: ['first'] } });
  });

  it('opening another file cancels the running analysis and ignores its late result', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('a.glb'));
    const first = runner.runs[0]!;
    await controller.open(source('b.glb'));
    expect(first.cancelled).toBe(true);
    first.resolve(MEASUREMENTS('stale'));
    await flush();
    expect(runner.runs).toHaveLength(2);
    expect(session.getState().status).toBe('running'); // the new file's analysis, not the stale result
    runner.runs[1]!.resolve(MEASUREMENTS('second'));
    await flush();
    expect(session.getState()).toMatchObject({ status: 'done', measurements: { limitations: ['second'] } });
  });

  it('ignores progress from a superseded run', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('a.glb'));
    await controller.open(source('b.glb'));
    runner.runs[0]!.progress({ stage: 'old', fraction: 0.9 });
    expect(session.getState()).toMatchObject({ status: 'running', stage: 'Starting' });
  });

  it('user cancellation stops the run and a late result does not revive it', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('a.glb'));
    session.cancel();
    expect(runner.runs[0]!.cancelled).toBe(true);
    expect(session.getState()).toEqual({ status: 'cancelled' });
    runner.runs[0]!.resolve(MEASUREMENTS('late'));
    await flush();
    expect(session.getState()).toEqual({ status: 'cancelled' });
  });

  it('a failing run is reported as failed; a CancelledError as cancelled', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('a.glb'));
    runner.runs[0]!.reject(new Error('worker crashed'));
    await flush();
    expect(session.getState()).toEqual({ status: 'failed', message: 'worker crashed' });
    await controller.open(source('b.glb'));
    runner.runs[1]!.reject(new CancelledError());
    await flush();
    expect(session.getState()).toEqual({ status: 'cancelled' });
  });

  it('a runner that throws immediately becomes a failed state', async () => {
    const controller = makeController(async () => new Group());
    const session = new AnalysisSession(() => { throw new Error('no workers'); });
    session.bind(controller);
    await controller.open(source('a.glb'));
    expect(session.getState()).toEqual({ status: 'failed', message: 'no workers' });
  });

  it('invalid files are not analysed; blocked files are (the validator can still read their JSON)', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('bad.glb', new ArrayBuffer(4)));
    expect(runner.runs).toHaveLength(0);
    expect(session.getState().status).toBe('idle');
    await controller.open(source('ext.glb', toArrayBuffer(buildGlbWithExternalReferences({ bufferUris: ['https://x.test/a.bin'] }))));
    expect(controller.getState().status).toBe('blocked');
    expect(runner.runs).toHaveLength(1);
  });

  it('a load that is still in progress resets the analysis to idle', async () => {
    const { runner, controller, session } = await setup();
    await controller.open(source('a.glb'));
    const pending = controller.open({ name: 'slow.glb', arrayBuffer: () => new Promise(() => undefined) });
    expect(session.getState().status).toBe('idle');
    expect(runner.runs[0]!.cancelled).toBe(true);
    void pending;
  });

  it('notifies listeners of each state change, in order', async () => {
    const { runner, controller, session } = await setup();
    const seen: string[] = [];
    session.subscribe((s) => seen.push(s.status));
    await controller.open(source('a.glb'));
    runner.runs[0]!.resolve(MEASUREMENTS('x'));
    await flush();
    expect(seen).toEqual(['running', 'done']);
  });
});