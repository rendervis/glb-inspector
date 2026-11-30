// Task 12.3: the UV edit manifest, with the real engine (Node): session -> transform -> verify -> gate, the same edit without the
// manifest, and UV together with Draco / Meshopt compression. Also the matrix convention between UvEditOp and ExpectedUvEdit.
// **Validates: Requirements 7.13, 11.3**
import draco3d from 'draco3dgltf';
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb, buildNormalMappedUvGlb } from '../../scripts/fixtures.mjs';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { loadMeshopt } from '../codecs/meshopt';
import { decompressGlb } from '../decompress/decompress';
import { withCompression } from './compressionExpected';
import { isNoChange } from './noChange';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { NO_CHANGES, sideOf, type ExpectedChanges } from './semantics';
import { OptimizeSession } from './session';
import { fakeTimers, fixtureInput, flush, FakePort, STUB_REPORT } from './testKit';
import { optimizeGlb } from './transform';
import type { CompressionCodecs, UvEditOp } from './transform/types';
import { applyMatrix, applyUv, matrixFromColumnMajor, matrixToColumnMajor, uvMatrix, type UvTransform } from './uvEdit';
import { uvTolerance, withTangentRewrites, withUvEdits } from './uvExpected';
import { createVerifier, type OriginalFacts } from './verify';
import { describeUvEdits } from './uvReport';
import { readFloatAccessor } from '../analysis/accessors';
import { patchGlb, sharedUvGlb, UV } from './transform/testKit';

const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
const codecs: CompressionCodecs = { draco: () => draco3d.createEncoderModule({ locateFile }), meshopt: async () => (await loadMeshopt()).MeshoptEncoder };
const decoders = { draco: () => draco3d.createDecoderModule({ locateFile }), meshopt: async () => (await loadMeshopt()).MeshoptDecoder };
const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const realAnalysis: StartAnalysis = (buffer) => {
  let cancelled = false;
  return { result: measureGlb(buffer, { validate: runKhronosValidator, isCancelled: () => cancelled }), cancel: () => { cancelled = true; } };
};
const chair = () => new Uint8Array(buildLoungeChairGlb());

// Not symmetric: rotation and a different scale per axis and an offset.
const T: UvTransform = { scaleU: 2, scaleV: 0.5, rotationDeg: 30, offsetU: 0.25, offsetV: -0.1 };
const OP: UvEditOp = { mesh: 8, primitive: 0, uvSet: 0, matrix: matrixToColumnMajor(uvMatrix(T)) };

async function verifyCopy(input: Uint8Array, output: Uint8Array, report: Parameters<ReturnType<typeof createVerifier>>[1], expected: ExpectedChanges) {
  const measurements = await measureGlb(ab(input), { validate: runKhronosValidator });
  const facts: OriginalFacts = { bytes: ab(input), fileName: 'chair.glb', measurements };
  const verify = createVerifier({
    controller: { attachOptimized: (async () => ({})) as never }, startAnalysis: realAnalysis, original: () => facts,
    decompress: async (bytes) => { const d = await decompressGlb(new Uint8Array(bytes), decoders); return d.ok ? { ok: true, bytes: ab(d.bytes) } : { ok: false, message: d.message }; },
  });
  return verify(output, report, new AbortController().signal, expected);
}
const notPreserved = (v: Awaited<ReturnType<typeof verifyCopy>>) => v.semantics.checks.filter((c) => c.status !== 'preserved').map((c) => `${c.id}: ${c.status}`);

describe('UV matrix convention', () => {
  it('UvEditOp (column-major) and ExpectedUvEdit (matrix) are the same map as applyUv, for a rotation plus offset', () => {
    const input = chair();
    const base = withUvEdits(NO_CHANGES, [OP], [{ mesh: 8, primitive: 0, uvSet: 0, split: false }]);
    const e = base.uv[0]!;
    expect(e).toMatchObject({ key: '8/0', uvSet: 0, splitAccessor: false });
    for (const [u, v] of [[0.2, 0.7], [1, 0], [0, 1], [3.5, -2]] as const) {
      const [wu, wv] = applyUv(T, u, v);
      const [gu, gv] = applyMatrix(e.matrix, u, v);
      expect(gu).toBeCloseTo(wu, 12);
      expect(gv).toBeCloseTo(wv, 12);
    }
    expect(Math.abs(e.matrix.b)).toBeGreaterThan(0.1); // a real rotation
    expect(Math.abs(e.matrix.tx - 0.25)).toBeGreaterThan(1e-3); // the offset is not just offsetU
    expect(matrixFromColumnMajor(OP.matrix)).toEqual(e.matrix);
    expect(matrixFromColumnMajor([1, 0, 0, 0, 1, 0, 0, 0, 2])).toBeNull();
    expect(input.byteLength).toBeGreaterThan(0);
  });
  it('lists only edits the transform really performed, and scales the tolerance with the map', () => {
    expect(withUvEdits(NO_CHANGES, [OP], [])).toBe(NO_CHANGES);
    expect(withUvEdits(NO_CHANGES, [OP], [{ mesh: 1, primitive: 0, uvSet: 0, split: false }]).uv).toEqual([]);
    expect(uvTolerance({ a: 1000, b: 0, c: 0, d: 1000, tx: 0, ty: 0 })).toBeGreaterThan(uvTolerance({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }));
  });
  it('a UV edit is a change for the no-change test', () => {
    expect(isNoChange({ ...STUB_REPORT, uvEdited: [{ mesh: 0, primitive: 0, uvSet: 0, split: false }] })).toBe(false);
  });
});

/** The real session with the real transform and verification, as the Apply button runs it. */
async function runSession(input: Uint8Array, uvEdits: UvEditOp[], posted: TransformRequest[] = [], seen: ExpectedChanges[] = []) {
  const runner: OptimizeRunner = {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      port.post = (m) => {
        posted.push(m);
        void (async () => {
          if (m.type === 'scan') { port.emit({ type: 'scan-ok' }); return; }
          if (m.type !== 'transform') return;
          const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, ...(m.uvEdits ? { uvEdits: m.uvEdits } : {}) });
          if (!r.ok) { port.emit({ type: 'failed', error: r.error }); return; }
          port.emit({ type: 'transformed', bytes: r.output.slice().buffer, report: r.report });
        })();
      };
      return port;
    },
    resizeWorker: () => new FakePort<ResizeRequest, ResizeReply>(),
  };
  const session = new OptimizeSession<Awaited<ReturnType<typeof verifyCopy>>>({
    runner, timers: fakeTimers().timers, limits: { runDeadlineMs: 120000, taskDeadlineMs: 60000 },
    verify: async (output, report, _signal, expected) => { seen.push(expected); return verifyCopy(input, output, report, expected); },
    exportAllowed: (v) => v.gate.allowed,
  });
  expect(session.start(fixtureInput({ bytes: ab(input), dedup: false, prune: false, uvEdits })).started).toBe(true);
  for (let i = 0; i < 4000 && session.getState().status === 'running'; i++) await flush();
  return session.getState();
}

describe('shared UV accessor through the session (the file a download would contain)', () => {
  it('only the edited part changes; the other primitive keeps its exact UVs; the gate allows and the report says so', async () => {
    const input = sharedUvGlb();
    const state = await runSession(input, [{ mesh: 0, primitive: 0, uvSet: 0, matrix: matrixToColumnMajor(uvMatrix(T)) }]);
    expect(state.status).toBe('done');
    if (state.status !== 'done') return;
    expect(state.result.verification.gate).toEqual({ allowed: true, reasons: [] });
    expect(state.result.report.uvEdited).toEqual([{ mesh: 0, primitive: 0, uvSet: 0, split: true, tangentRewritten: false }]);
    expect(describeUvEdits(state.result.report.uvEdited, undefined).join(' ')).toContain('shared with other parts');
    const side = sideOf(state.result.output.slice().buffer as ArrayBuffer)!;
    const prims = (side.json.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>)[0]!.primitives;
    const read = (p: number) => { const r = readFloatAccessor(side.json, side.buffers, prims[p]!.attributes.TEXCOORD_0!); return r.ok ? [...r.data] : []; };
    expect(read(1)).toEqual(UV);
    const [u0, v0] = applyUv(T, UV[0]!, UV[1]!);
    expect(read(0)[0]).toBeCloseTo(u0, 5);
    expect(read(0)[1]).toBeCloseTo(v0, 5);
    expect(read(0)).not.toEqual(UV);
  }, 120000);
});

describe('rotated UVs on a normal-mapped quad (normalTexture.scale written as 1)', () => {
  for (const tangent of [true, false]) {
    it(`the gate allows the copy ${tangent ? 'with' : 'without'} TANGENT`, async () => {
      const input = new Uint8Array(buildNormalMappedUvGlb({ tangent }));
      const rot: UvTransform = { scaleU: 1, scaleV: 1, rotationDeg: 35, offsetU: 0, offsetV: 0 };
      const state = await runSession(input, [{ mesh: 0, primitive: 0, uvSet: 0, matrix: matrixToColumnMajor(uvMatrix(rot)) }]);
      expect(state.status).toBe('done');
      if (state.status !== 'done') return;
      expect(notPreserved(state.result.verification)).toEqual([]);
      expect(state.result.verification.gate).toEqual({ allowed: true, reasons: [] });
      expect(state.result.report.uvEdited).toEqual([{ mesh: 0, primitive: 0, uvSet: 0, split: false, tangentRewritten: tangent }]);
    }, 120000);
  }
});

describe('quantized UV through the session', () => {
  it('the transform refuses it with a reason naming "quantized", so nothing is produced', async () => {
    const input = patchGlb(sharedUvGlb(), (j) => { const a = (j.accessors as Array<Record<string, unknown>>)[1]!; a.componentType = 5123; a.normalized = true; });
    const state = await runSession(input, [{ mesh: 0, primitive: 0, uvSet: 0, matrix: matrixToColumnMajor(uvMatrix(T)) }]);
    expect(state.status).toBe('failed');
    expect(state.status === 'failed' && state.message).toContain('quantized');
  }, 120000);
});

describe('UV edit through the real engine', () => {
  it('session -> transform -> verify: the semantics are preserved with the manifest, and the gate allows', async () => {
    const input = chair();
    const posted: TransformRequest[] = [];
    const runner: OptimizeRunner = {
      transformWorker: () => {
        const port = new FakePort<TransformRequest, TransformReply>();
        port.post = (m) => {
          posted.push(m);
          void (async () => {
            if (m.type === 'scan') { port.emit({ type: 'scan-ok' }); return; }
            if (m.type !== 'transform') return;
            const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, ...(m.uvEdits ? { uvEdits: m.uvEdits } : {}) });
            if (!r.ok) { port.emit({ type: 'failed', error: r.error }); return; }
            const out = r.output.slice().buffer;
            port.emit({ type: 'transformed', bytes: out, report: r.report });
          })();
        };
        return port;
      },
      resizeWorker: () => new FakePort<ResizeRequest, ResizeReply>(),
    };
    const seen: ExpectedChanges[] = [];
    const session = new OptimizeSession<Awaited<ReturnType<typeof verifyCopy>>>({
      runner, timers: fakeTimers().timers, limits: { runDeadlineMs: 120000, taskDeadlineMs: 60000 },
      verify: async (output, report, _signal, expected) => { seen.push(expected); return verifyCopy(input, output, report, expected); },
      exportAllowed: (v) => v.gate.allowed,
    });
    // Cleanup is off: the UV edit alone is the operation (it must not count as "nothing to do").
    const started = session.start(fixtureInput({ bytes: ab(input), dedup: false, prune: false, uvEdits: [OP] }));
    expect(started.started).toBe(true);
    for (let i = 0; i < 4000 && session.getState().status === 'running'; i++) await flush();
    const state = session.getState();
    expect(state.status).toBe('done');
    expect(posted.find((m) => m.type === 'transform')).toMatchObject({ uvEdits: [OP] });
    expect(seen[0]!.uv).toHaveLength(1);
    expect(seen[0]!.uv[0]).toMatchObject({ key: '8/0', uvSet: 0 });
    if (state.status !== 'done') return;
    const v = state.result.verification;
    expect(notPreserved(v)).toEqual([]);
    expect(v.semantics.checks.find((c) => c.id === 'uv')?.status).toBe('preserved');
    expect(v.gate).toEqual({ allowed: true, reasons: [] });
  }, 180000);

  it('the same edit without the manifest is blocked', async () => {
    const input = chair();
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [OP] });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.report.uvEdited).toEqual([{ mesh: 8, primitive: 0, uvSet: 0, split: expect.any(Boolean), tangentRewritten: true }]);
    const v = await verifyCopy(input, r.output, r.report, NO_CHANGES);
    expect(v.gate.allowed).toBe(false);
    expect(notPreserved(v).join(' ')).toContain('geometry');
  }, 120000);

  it('a manifest for a different matrix is blocked', async () => {
    const input = chair();
    const r = await optimizeGlb(input, { dedup: false, prune: false, uvEdits: [OP] });
    if (!r.ok) throw new Error(r.error.message);
    const wrong: UvEditOp = { ...OP, matrix: matrixToColumnMajor(uvMatrix({ ...T, rotationDeg: 31 })) };
    const v = await verifyCopy(input, r.output, r.report, withUvEdits(NO_CHANGES, [wrong], r.report.uvEdited));
    expect(v.gate.allowed).toBe(false);
    expect(notPreserved(v)).toContain('uv: changed');
  }, 120000);

  describe.each(['draco', 'meshopt'] as const)('UV together with %s compression', (kind) => {
    it('is accepted within the quantization tolerance, and a different map is still blocked', async () => {
      const input = chair();
      const r = await optimizeGlb(input, { dedup: false, prune: false, compression: kind, codecs, uvEdits: [OP] });
      if (!r.ok) throw new Error(r.error.message);
      expect(r.report.uvEdited?.length).toBe(1);
      const original = sideOf(ab(input))!;
      const build = (op: UvEditOp) => withCompression(withTangentRewrites(withUvEdits(NO_CHANGES, [op], r.report.uvEdited), [op], r.report.uvEdited), original, r.report.compression!, r.report.quantization!);
      const good = await verifyCopy(input, r.output, r.report, build(OP));
      expect(notPreserved(good)).toEqual([]);
      expect(good.gate).toEqual({ allowed: true, reasons: [] });
      const bad = await verifyCopy(input, r.output, r.report, build({ ...OP, matrix: matrixToColumnMajor(uvMatrix({ ...T, offsetU: 0.3 })) }));
      expect(bad.gate.allowed).toBe(false);
      const none = await verifyCopy(input, r.output, r.report, withCompression(NO_CHANGES, original, r.report.compression!, r.report.quantization!));
      expect(none.gate.allowed).toBe(false);
    }, 180000);
  });
});

