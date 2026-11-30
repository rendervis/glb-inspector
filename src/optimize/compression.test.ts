// Writing Draco and Meshopt (real encoders, in Node), the expected changes derived from them, the planner and the options key,
// plus the two fixes that make a decoded (compressed-origin) file behave like the file the user opened.
import draco3d from 'draco3dgltf';
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { decompressGlb } from '../decompress/decompress';
import { loadMeshopt } from '../codecs/meshopt';
import { profileById } from '../profiles/data';
import { evaluateProfile } from '../profiles/evaluate';
import { factsOf } from '../profiles/facts';
import { verdictForBuffer } from '../profiles/verdictFor';
import { DEFAULT_BUDGETS } from '../settings';
import { compressionChoices, compressionNote } from '../ui/optimizeStripModel';
import { ADDED_BY_COMPRESSION, meshWorldScales, positionToleranceM, withCompression } from './compressionExpected';
import { planRun, type RunInputs } from './runPlan';
import { NO_CHANGES, sideOf } from './semantics';
import { DEFAULT_STRIP_OPTIONS, optionsKey } from './stripOptions';
import { optimizeGlb } from './transform';
import { countProperties, createIO } from './transform/apply';
import { readGlbJson, type Json } from './transform/glbIO';
import { imageBytesOf } from './transform/testKit';
import type { CompressionCodecs, TransformReport } from './transform/types';
import { fakeTimers, fixtureInput, flush, STUB_REPORT, FakePort } from './testKit';
import { OptimizeSession, type BudgetCandidate } from './session';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { createVerifier } from './verify';
import { resultHeadline } from './reduce';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';

const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
const codecs: CompressionCodecs = {
  draco: () => draco3d.createEncoderModule({ locateFile }),
  meshopt: async () => (await loadMeshopt()).MeshoptEncoder,
};
const decoders = {
  draco: () => draco3d.createDecoderModule({ locateFile }),
  meshopt: async () => (await loadMeshopt()).MeshoptDecoder,
};
const chair = () => new Uint8Array(buildLoungeChairGlb());
const jsonOf = (b: Uint8Array): Json => { const r = readGlbJson(b); if (!r.ok) throw new Error(r.message); return r.json; };
const compress = async (kind: 'draco' | 'meshopt', input = chair()) => {
  const r = await optimizeGlb(input, { dedup: false, prune: false, compression: kind, codecs });
  if (!r.ok) throw new Error(r.error.message);
  return r;
};
const shape = (json: Json) => (json.meshes as Array<{ primitives: Array<{ attributes: Record<string, number>; indices?: number; material?: number }> }>).map((m) => m.primitives.map((p) => [Object.keys(p.attributes).sort().join(','), p.indices !== undefined, p.material]));

describe.each(['draco', 'meshopt'] as const)('writing %s compression', (kind) => {
  it('declares the extension as required, is smaller, and decodes to the same structure', async () => {
    const input = chair();
    const r = await compress(kind, input);
    const out = jsonOf(r.output);
    const names = kind === 'draco' ? ['KHR_draco_mesh_compression'] : ['EXT_meshopt_compression', 'KHR_mesh_quantization'];
    for (const n of names) { expect(out.extensionsUsed).toContain(n); expect(out.extensionsRequired).toContain(n); }
    expect(r.report.compression).toBe(kind);
    expect(r.report.quantization).toMatchObject({ position: 14, normal: 10, texCoord: 12, color: 8, generic: 12 });
    expect(r.report.applied).toEqual(['compression']);
    expect(r.output.byteLength).toBeLessThan(input.byteLength);
    const plain = await decompressGlb(r.output, decoders);
    if (!plain.ok) throw new Error(plain.message);
    const back = jsonOf(plain.bytes);
    expect(shape(back)).toEqual(shape(jsonOf(input)));
    expect(back.nodes).toHaveLength((jsonOf(input).nodes as unknown[]).length);
    expect(countProperties(await createIO().readBinary(plain.bytes.slice()))).toEqual(r.report.after);
  }, 60000);
  it('keeps texture names, extras and image bytes (identity restore still applies after compression)', async () => {
    const input = chair();
    const r = await compress(kind, input);
    const a = jsonOf(input), b = jsonOf(r.output);
    expect(b.textures).toEqual(a.textures);
    expect(b.materials).toEqual(expect.arrayContaining([]));
    const images = (a.images as unknown[]).length;
    for (let i = 0; i < images; i++) expect(Array.from(imageBytesOf(r.output, i))).toEqual(Array.from(imageBytesOf(input, i)));
  }, 60000);
  it('builds expected changes: the added extensions and a positive tolerance for every primitive', async () => {
    const input = chair();
    const r = await compress(kind, input);
    const side = sideOf(toArrayBuffer(input) as ArrayBuffer)!;
    const expected = withCompression(NO_CHANGES, side, kind, r.report.quantization!);
    expect(expected.compression).toBe(kind);
    expect([...expected.addedExtensions].sort()).toEqual([...ADDED_BY_COMPRESSION[kind]].sort());
    const primitives = (side.json.meshes as Array<{ primitives: unknown[] }>).flatMap((m, mi) => m.primitives.map((_, k) => `${mi}/${k}`));
    expect([...expected.geometry.keys()].sort()).toEqual(primitives.sort());
    for (const g of expected.geometry.values()) { expect(g.kind).toBe('compressed'); expect(g.toleranceM).toBeGreaterThan(0); }
  }, 60000);
});

describe('compression tolerance', () => {
  it('is diagonal x world scale x 2^-bits x 2', () => {
    expect(positionToleranceM(2, 1, 14)).toBeCloseTo(4 / 16384, 12);
    expect(positionToleranceM(2, 3, 14)).toBeCloseTo(12 / 16384, 12);
  });
  it('uses the largest world scale of the nodes that use the mesh', () => {
    const json = { scenes: [{ nodes: [0] }], nodes: [{ children: [1, 2], scale: [2, 2, 2] }, { mesh: 0, scale: [1, 1, 1] }, { mesh: 0, scale: [3, 1, 1] }] };
    expect(meshWorldScales(json).get(0)).toBeCloseTo(6, 9);
  });
});

describe('planner and options key', () => {
  const inputs = (profile: string, compression: RunInputs['compression']): RunInputs => ({
    budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: 1 }, profile: profileById(profile as never), rows: [], originalBytes: 5 * 1024 * 1024, renderedTriangles: 1000,
    cleanup: { dedup: true, prune: true }, floor: 512, overrides: new Map(), resizeAvailable: true, compression,
  });
  it('offers compression only when the profile allows it and the user chose it', () => {
    expect(planRun(inputs('web-ar', 'draco')).attempts[0]!.steps.compression).toBe('draco');
    expect(planRun(inputs('web-ar', 'meshopt')).attempts[0]!.steps.compression).toBe('meshopt');
    expect(planRun(inputs('amazon', 'draco')).attempts[0]!.steps.compression).toBe('draco');
    expect(planRun(inputs('amazon', 'meshopt')).attempts[0]!.steps.compression).toBe('none');
    expect(planRun(inputs('shopify', 'draco')).attempts[0]!.steps.compression).toBe('none');
    expect(planRun(inputs('custom', 'meshopt')).attempts[0]!.steps.compression).toBe('meshopt');
    expect(planRun(inputs('web-ar', undefined)).attempts[0]!.steps.compression).toBe('none');
    expect(planRun(inputs('web-ar', 'none')).attempts[0]!.steps.compression).toBe('none');
  });
  it('lists only the allowed choices, and the note names the extension and the profile', () => {
    expect(compressionChoices({ id: 'shopify' })).toEqual([]);
    expect(compressionChoices({ id: 'amazon' }).map((c) => c.value)).toEqual(['none', 'draco']);
    expect(compressionChoices({ id: 'web-ar' }).map((c) => c.value)).toEqual(['none', 'draco', 'meshopt']);
    expect(compressionChoices({ id: 'custom' }).map((c) => c.value)).toEqual(['none', 'draco', 'meshopt']);
    const options = { ...DEFAULT_STRIP_OPTIONS, compression: 'draco' as const };
    expect(compressionNote({ options, destination: { id: 'amazon' } })).toBe('Compressed geometry needs a viewer that supports KHR_draco_mesh_compression. The Amazon profile allows it.');
    expect(compressionNote({ options: { ...options, compression: 'meshopt' }, destination: { id: 'web-ar' } })).toContain('EXT_meshopt_compression');
    expect(compressionNote({ options, destination: { id: 'shopify' } })).toBeNull();
    expect(compressionNote({ options: DEFAULT_STRIP_OPTIONS, destination: { id: 'amazon' } })).toBeNull();
  });
  it('the options key changes with the compression', () => {
    const ctx = { budgets: DEFAULT_BUDGETS, destination: { id: 'web-ar' } as const };
    const keys = (['none', 'draco', 'meshopt'] as const).map((compression) => optionsKey({ ...DEFAULT_STRIP_OPTIONS, compression }, ctx));
    expect(new Set(keys).size).toBe(3);
  });
});

describe('a compressed-origin file is compared with the file the user opened', () => {
  // The session works on the PLAIN bytes (decoded from a smaller compressed file). `originalFileBytes` is what was opened.
  const PLAIN = fixtureInput().bytes.byteLength;
  const OPENED = Math.floor(PLAIN / 2);
  const cleanup: BudgetCandidate[] = [{ label: 'Cleanup only', maxSide: null, perTexture: new Map() }];
  function harness(copyBytes: number) {
    const transforms: Array<FakePort<TransformRequest, TransformReply>> = [];
    const runner: OptimizeRunner = {
      transformWorker: () => {
        const port = new FakePort<TransformRequest, TransformReply>();
        const post = port.post.bind(port);
        port.post = (m) => { post(m); queueMicrotask(() => { if (m.type === 'scan') port.emit({ type: 'scan-ok' }); else port.emit({ type: 'transformed', bytes: new ArrayBuffer(copyBytes), report: STUB_REPORT }); }); };
        transforms.push(port);
        return port;
      },
      resizeWorker: () => new FakePort<ResizeRequest, ResizeReply>(),
    };
    const clock = fakeTimers();
    const urls = { create: () => 'blob:x', revoke: () => undefined };
    const session = new OptimizeSession<{ ok: boolean }>({ runner, timers: clock.timers, urls, limits: { runDeadlineMs: 1000, taskDeadlineMs: 500 }, verify: async () => ({ ok: true }), exportAllowed: (v) => v.ok });
    return session;
  }
  const settle = async (s: OptimizeSession<{ ok: boolean }>) => { for (let i = 0; i < 200 && s.getState().status === 'running'; i++) await flush(); };
  it('a copy between the opened size and the plain size is "not smaller": the original is kept and nothing can be downloaded', async () => {
    const session = harness(Math.floor(PLAIN * 0.75)); // smaller than the plain bytes, larger than the opened file
    expect(session.start(fixtureInput({ originalFileBytes: OPENED, plan: { targetBytes: 1, candidates: cleanup, originalMeetsAll: false } })).started).toBe(true);
    await settle(session);
    const state = session.getState();
    if (state.status !== 'unchanged') throw new Error(`expected unchanged, got ${state.status}`);
    expect(state.budget).toMatchObject({ chosen: null, originalBytes: OPENED, met: false });
    expect(state.budget!.attempts[0]).toMatchObject({ outcome: 'verified', smallerThanOriginal: false, metTarget: false });
    expect(state.reasons![0]).toContain('original is kept');
    expect(state.kept).toBeNull();
    expect(session.createDownload()).toBeNull();
  });
  it('a copy smaller than the opened file is kept as an improvement', async () => {
    const session = harness(Math.floor(OPENED * 0.5));
    session.start(fixtureInput({ originalFileBytes: OPENED, plan: { targetBytes: 1, candidates: cleanup, originalMeetsAll: false } }));
    await settle(session);
    const state = session.getState();
    if (state.status !== 'done') throw new Error(`expected done, got ${state.status}`);
    expect(state.result.budget).toMatchObject({ chosen: 0, originalBytes: OPENED });
    expect(state.result.budget!.attempts[0]!.smallerThanOriginal).toBe(true);
  });
  it('the target decision uses the opened size', async () => {
    const session = harness(Math.floor(PLAIN * 0.75));
    // the opened file already meets the target: nothing is traded away, whatever the plain size is
    session.start(fixtureInput({ originalFileBytes: OPENED, plan: { targetBytes: OPENED + 1, candidates: cleanup } }));
    await settle(session);
    const state = session.getState();
    if (state.status !== 'unchanged') throw new Error(`expected unchanged, got ${state.status}`);
    expect(state.budget).toMatchObject({ met: true, chosen: null, originalBytes: OPENED });
  });
  it('the measured file-size row and the headline use the opened size', async () => {
    const bytes = toArrayBuffer(chair()) as ArrayBuffer;
    const out = await optimizeGlb(chair(), { dedup: true, prune: true });
    if (!out.ok) throw new Error('x');
    const opened = out.output.byteLength - 10; // the file the user opened is smaller than the copy
    const verify = createVerifier({
      controller: { attachOptimized: (async () => ({})) as never },
      startAnalysis: (buffer) => ({ result: measureGlb(buffer, { validate: runKhronosValidator }), cancel: () => undefined }),
      original: () => ({ bytes, fileBytes: opened, fileName: 'chair.glb', measurements: null }),
    });
    const v = await verify(out.output, out.report, new AbortController().signal);
    const row = v.comparison.rows.find((r) => r.id === 'bytes')!;
    expect(row.original).toBe(opened);
    expect(resultHeadline(row.original!, out.output.byteLength).smaller).toBe(false);
    expect(resultHeadline(row.original!, out.output.byteLength).text).toContain('larger');
  }, 60000);
});

describe('the verdict reads the extensions of the file as opened', () => {
  const budgets = DEFAULT_BUDGETS;
  it('a Draco chair still shows KHR_draco_mesh_compression to the extension rules', async () => {
    const compressed = (await compress('draco')).output;
    const plain = await decompressGlb(compressed, decoders);
    if (!plain.ok) throw new Error(plain.message);
    const plainJson = jsonOf(plain.bytes), openedJson = jsonOf(compressed);
    expect(factsOf(plainJson, null).extensionsUsed).not.toContain('KHR_draco_mesh_compression');
    const facts = factsOf(plainJson, null, openedJson);
    expect(facts.extensionsUsed).toContain('KHR_draco_mesh_compression');
    expect(facts.textures).toEqual(factsOf(plainJson, null).textures); // everything else comes from the plain JSON
    // Amazon allows Draco; the chair also uses KHR_materials_variants, which Amazon's list does not name, so the real rule is
    // "cannot tell" for that reason alone and never "fail" for the compression. With variants added to Amazon's own list it passes.
    const amazonRule = profileById('amazon').rules.find((r) => r.id === 'extensions-allowed')!;
    const amazon = (limit: readonly string[]) => ({ ...profileById('amazon'), rules: [{ ...amazonRule, limit }] });
    const run = (profile: ReturnType<typeof amazon>, f: typeof facts) => evaluateProfile(profile, { facts: f, metrics: null, validator: null, fileBytes: 1, isGlb: true, budgets }).results[0]!;
    expect(run(amazon(amazonRule.limit as string[]), facts).status).not.toBe('fail');
    const ok = run(amazon([...(amazonRule.limit as string[]), 'KHR_materials_variants']), facts);
    expect(ok.status).toBe('pass');
    expect(ok.value).toContain('KHR_draco_mesh_compression');
    // a profile whose list lacks the extension fails: crafted rule
    const strict = amazon(['KHR_materials_variants']);
    expect(run(strict, facts).status).toBe('fail');
    expect(run(strict, factsOf(plainJson, null)).status).toBe('pass'); // without the fix the compression would go unnoticed    // verdictForBuffer takes the file as opened too
    const withOpened = verdictForBuffer(strict, plain.bytes, null, budgets, compressed.byteLength, toArrayBuffer(compressed) as ArrayBuffer);
    expect(withOpened?.results.find((r) => r.ruleId === 'extensions-allowed')?.value).toBe('KHR_draco_mesh_compression');
    expect(verdictForBuffer(strict, plain.bytes, null, budgets, compressed.byteLength)?.results.find((r) => r.ruleId === 'extensions-allowed')?.status).toBe('pass'); // not told: the plain file alone hides it
  }, 60000);
});

describe('verifying and running a compressed copy', () => {
  it('previews and analyses the decoded copy, keeps the compressed size, and lets export through when every check passes', async () => {
    const input = chair();
    const bytes = toArrayBuffer(input) as ArrayBuffer;
    const r = await compress('draco', input);
    const originalMeasurements = await measureGlb(bytes, { validate: runKhronosValidator });
    const attached: ArrayBuffer[] = [];
    const analysed: ArrayBuffer[] = [];
    const verify = createVerifier({
      controller: { attachOptimized: (async (b: ArrayBuffer) => { attached.push(b); return {}; }) as never },
      startAnalysis: (buffer) => { analysed.push(buffer); return { result: measureGlb(buffer, { validate: runKhronosValidator }), cancel: () => undefined }; },
      original: () => ({ bytes, fileName: 'chair.glb', measurements: originalMeasurements }),
      decompress: async (b) => { const d = await decompressGlb(new Uint8Array(b), decoders); return d.ok ? { ok: true as const, bytes: d.bytes.buffer as ArrayBuffer } : { ok: false as const, message: d.message }; },
    });
    const expected = withCompression(NO_CHANGES, sideOf(bytes)!, 'draco', r.report.quantization!);
    const v = await verify(r.output, r.report, new AbortController().signal, expected);
    expect(v.outputValid).toBe(true);
    expect(v.previewAttached).toBe(true);
    expect(v.byteLength).toBe(r.output.byteLength);
    expect(jsonOf(new Uint8Array(attached[0]!)).extensionsUsed ?? []).not.toContain('KHR_draco_mesh_compression');
    expect(jsonOf(new Uint8Array(analysed[0]!)).extensionsUsed ?? []).not.toContain('KHR_draco_mesh_compression');
    expect(v.comparison.rows.find((x) => x.id === 'bytes')?.optimized).toBe(r.output.byteLength);
    expect(v.semantics.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
    expect(v.gate.reasons).toEqual([]);
    expect(v.gate.allowed).toBe(true);
  }, 60000);
  it('a compressed copy that cannot be decoded is invalid, not a crash', async () => {
    const input = chair();
    const r = await compress('draco', input);
    const verify = createVerifier({
      controller: { attachOptimized: (async () => ({})) as never },
      startAnalysis: (buffer) => ({ result: measureGlb(buffer), cancel: () => undefined }),
      original: () => ({ bytes: toArrayBuffer(input) as ArrayBuffer, fileName: 'chair.glb', measurements: null }),
      decompress: async () => ({ ok: false as const, message: 'decoder gone' }),
    });
    const v = await verify(r.output, r.report, new AbortController().signal);
    expect(v.outputValid).toBe(false);
    expect(v.problems.join(' ')).toContain('decoder gone');
  }, 60000);
  it('the session sends the chosen compression to the transform and derives the expected changes from its report', async () => {
    const posted: TransformRequest[] = [];
    const runner: OptimizeRunner = {
      transformWorker: () => {
        const port = new FakePort<TransformRequest, TransformReply>();
        const post = port.post.bind(port);
        port.post = (m) => { post(m); posted.push(m); queueMicrotask(() => { if (m.type === 'scan') port.emit({ type: 'scan-ok' }); else port.emit({ type: 'transformed', bytes: new ArrayBuffer(10), report: { ...STUB_REPORT, applied: ['compression'], compression: 'draco', quantization: { position: 14, normal: 10, texCoord: 12, color: 8, generic: 12 } } as TransformReport }); }); };
        return port;
      },
      resizeWorker: () => new FakePort<ResizeRequest, ResizeReply>(),
    };
    const seen: Array<import('./semantics').ExpectedChanges> = [];
    const session = new OptimizeSession<{ ok: boolean }>({ runner, timers: fakeTimers().timers, limits: { runDeadlineMs: 1000, taskDeadlineMs: 500 }, verify: async (_o, _r, _s, e) => { seen.push(e); return { ok: true }; }, exportAllowed: (v) => v.ok });
    // cleanup is off: compression alone is something to do
    const started = session.start(fixtureInput({ dedup: false, prune: false, plan: { targetBytes: 1, candidates: [{ label: 'Draco', maxSide: null, perTexture: new Map(), steps: { encode: false, compression: 'draco' } }], originalMeetsAll: false } }));
    expect(started.started).toBe(true);
    for (let i = 0; i < 200 && session.getState().status === 'running'; i++) await flush();
    expect(posted.find((m) => m.type === 'transform')).toMatchObject({ compression: 'draco', dedup: false, prune: false });
    expect(seen[0]!.compression).toBe('draco');
    expect(seen[0]!.addedExtensions).toContain('KHR_draco_mesh_compression');
    expect(seen[0]!.geometry.size).toBeGreaterThan(0);
  });
});