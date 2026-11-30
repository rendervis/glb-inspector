// Task 14.2: the placement / unit-fix transform step, verified with the real engine (Node): the copy rests on Y=0 and is centred,
// every other semantic check is preserved, crafted copies are blocked, and the placement works together with Draco.
// **Validates: Requirements 8.3, 8.4**
import draco3d from 'draco3dgltf';
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb, buildOptimizeFixtureGlb } from '../../scripts/fixtures.mjs';
import { composeTRS } from '../analysis/mat4';
import { measureGlb } from '../analysis/measure';
import type { Bounds, Measurements } from '../analysis/types';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { loadMeshopt } from '../codecs/meshopt';
import { decompressGlb } from '../decompress/decompress';
import { withCompression } from './compressionExpected';
import { anchorPlacement, anchorPoint, describePlacement, type PlacementChoice } from './placement';
import { NO_CHANGES, sideOf, type ExpectedChanges } from './semantics';
import { optimizeGlb } from './transform';
import { patchGlb } from './transform/testKit';
import type { CompressionCodecs } from './transform/types';
import { checkPlacement, createVerifier, type OriginalFacts } from './verify';

const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
const codecs: CompressionCodecs = { draco: () => draco3d.createEncoderModule({ locateFile }), meshopt: async () => (await loadMeshopt()).MeshoptEncoder };
const decoders = { draco: () => draco3d.createDecoderModule({ locateFile }), meshopt: async () => (await loadMeshopt()).MeshoptDecoder };
const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const realAnalysis: StartAnalysis = (buffer) => {
  let cancelled = false;
  return { result: measureGlb(buffer, { validate: runKhronosValidator, isCancelled: () => cancelled }), cancel: () => { cancelled = true; } };
};
const live = () => new AbortController().signal;
const chair = () => new Uint8Array(buildLoungeChairGlb());

const measure = (bytes: Uint8Array): Promise<Measurements> => measureGlb(ab(bytes), { validate: runKhronosValidator });
const boundsOf = (m: Measurements): Bounds => m.metrics!.bounds!;

/** The chair with the root node moved off the floor and off-centre. */
const lifted = () => patchGlb(chair(), (json) => { (json.nodes as Array<Record<string, unknown>>)[0]!.translation = [0.4, 0.3, -0.2]; });

interface Run { expected: ExpectedChanges; output: Uint8Array; verification: Awaited<ReturnType<ReturnType<typeof createVerifier>>>; original: Bounds }
async function run(input: Uint8Array, choice: PlacementChoice, opts: { compression?: 'draco'; tamper?: (bytes: Uint8Array) => Uint8Array } = {}): Promise<Run> {
  const measurements = await measure(input);
  const original = boundsOf(measurements);
  const fix = anchorPlacement(original, choice.anchor, choice.move, choice.unitFactor)!;
  const r = await optimizeGlb(input, { dedup: false, prune: false, placement: fix, ...(opts.compression ? { compression: opts.compression, codecs } : {}) });
  if (!r.ok) throw new Error(r.error.message);
  let expected: ExpectedChanges = { ...NO_CHANGES, placement: { ...fix, roots: [0] } };
  if (r.report.compression && r.report.quantization) expected = withCompression(expected, sideOf(ab(input))!, r.report.compression, r.report.quantization);
  const output = opts.tamper ? opts.tamper(r.output) : r.output;
  const facts: OriginalFacts = { bytes: ab(input), fileName: 'chair.glb', measurements };
  const verify = createVerifier({
    controller: { attachOptimized: (async () => ({})) as never }, startAnalysis: realAnalysis, original: () => facts,
    decompress: async (bytes) => { const d = await decompressGlb(new Uint8Array(bytes), decoders); return d.ok ? { ok: true, bytes: ab(d.bytes) } : { ok: false, message: d.message }; },
  });
  return { expected, output, verification: await verify(output, r.report, live(), expected, { anchor: choice.anchor, move: choice.move }), original };
}
const notPreserved = (r: Run) => r.verification.semantics.checks.filter((c) => c.status !== 'preserved').map((c) => `${c.id}: ${c.status}`);

describe('placement transform step', () => {
  it('a lifted, off-centre chair is placed on the floor and centred, everything else preserved, and the gate allows', async () => {
    const r = await run(lifted(), { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null  });
    expect(notPreserved(r)).toEqual([]);
    expect(r.verification.gate).toEqual({ allowed: true, reasons: [] });
    const b = boundsOf(r.verification.measurements!);
    expect(Math.abs(b.min[1])).toBeLessThanOrEqual(0.01);
    expect(Math.abs((b.min[0] + b.max[0]) / 2)).toBeLessThanOrEqual(0.01);
    expect(Math.abs((b.min[2] + b.max[2]) / 2)).toBeLessThanOrEqual(0.01);
    expect(b.size[1]).toBeCloseTo(r.original.size[1], 6);
    expect(describePlacement({ factor: 1, offset: r.expected.placement!.offset }, b)[0]).toMatch(/^Placed on the floor and centred: moved by \(/);
  }, 120000);

  it('a centimetre-scaled chair (x100) with factor 0.01 is converted to metres, scaling about its base centre', async () => {
    const big = patchGlb(chair(), (json) => { (json.nodes as Array<Record<string, unknown>>)[0]!.scale = [100, 100, 100]; });
    const r = await run(big, { anchor: { kind: 'keep' }, move: [0, 0, 0], unitFactor: 0.01  });
    expect(notPreserved(r)).toEqual([]);
    expect(r.verification.gate.allowed).toBe(true);
    const b = boundsOf(r.verification.measurements!);
    expect(Math.max(...b.size)).toBeCloseTo(Math.max(...r.original.size) * 0.01, 5);
    expect(Math.max(...b.size)).toBeLessThan(5);
    expect(b.min[1]).toBeCloseTo(r.original.min[1], 4); // the base stays where it was
    expect(describePlacement({ factor: 0.01, offset: r.expected.placement!.offset }, b).join(' ')).toMatch(/Converted units: \u00d7 0.01 \(centimetres \u2192 metres\); size now [\d.]+ \u00d7 [\d.]+ \u00d7 [\d.]+ m/);
  }, 120000);

  it('unit fix with floor and centre together', async () => {
    const big = patchGlb(lifted(), (json) => { (json.nodes as Array<Record<string, unknown>>)[0]!.scale = [100, 100, 100]; });
    const r = await run(big, { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: 0.01  });
    expect(r.verification.gate.allowed).toBe(true);
    expect(Math.abs(boundsOf(r.verification.measurements!).min[1])).toBeLessThanOrEqual(0.01);
  }, 120000);

  it('a root that uses a matrix is moved to the placed matrix', async () => {
    const q = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
    const input = patchGlb(chair(), (json) => { (json.nodes as Array<Record<string, unknown>>)[0]!.matrix = composeTRS([0.4, 0.3, -0.2], q, [1, 1, 1]); });
    const r = await run(input, { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null  });
    expect(notPreserved(r)).toEqual([]);
    expect(r.verification.gate.allowed).toBe(true);
    expect(Math.abs(boundsOf(r.verification.measurements!).min[1])).toBeLessThanOrEqual(0.01);
  }, 120000);

  it('refuses when an animation drives a root node, with the reason', async () => {
    const animated = new Uint8Array(buildOptimizeFixtureGlb());
    const input = patchGlb(animated, (json) => { (json.animations as Array<{ channels: Array<{ target: { node: number } }> }>)[0]!.channels[0]!.target.node = 0; });
    const r = await optimizeGlb(input, { dedup: false, prune: false, placement: { factor: 1, offset: [0, 0.1, 0] } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/An animation moves the top-level part "Root"/);
  });

  it('a copy where a non-root node also moved is blocked', async () => {
    const r = await run(lifted(), { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null }, {
      tamper: (bytes) => patchGlb(bytes, (json) => { (json.nodes as Array<Record<string, unknown>>)[1]!.translation = [0, 0.2, 0]; }),
    });
    expect(r.verification.gate.allowed).toBe(false);
    expect(r.verification.semantics.checks.some((c) => c.status !== 'preserved')).toBe(true);
  }, 120000);

  it('placement together with Draco compression verifies', async () => {
    const r = await run(lifted(), { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null  }, { compression: 'draco' });
    expect(notPreserved(r)).toEqual([]);
    expect(r.verification.gate).toEqual({ allowed: true, reasons: [] });
    expect(Math.abs(boundsOf(r.verification.measurements!).min[1])).toBeLessThanOrEqual(0.01);
  }, 180000);
});

describe('checkPlacement', () => {
  const b = (min: number[], max: number[], approximate = false): Bounds => ({ min: min as never, max: max as never, size: [max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!], approximate, units: 'm' });
  const expected: ExpectedChanges = { ...NO_CHANGES, placement: { factor: 1, offset: [-1, -2, -3], roots: [0] } };
  const original = b([1, 2, 3], [2, 4, 5]);
  it('accepts the expected position and rejects another', () => {
    expect(checkPlacement(expected, original, b([0, 0, 0], [1, 2, 2]), false)).toBeNull();
    expect(checkPlacement(expected, original, b([0, 0.1, 0], [1, 2.1, 2]), false)).toMatch(/^The placement fix did not give the expected position \(/);
  });
  it('blocks when the bounds are approximate, and ignores a run without placement', () => {
    expect(checkPlacement(expected, b([1, 2, 3], [2, 4, 5], true), b([0, 0, 0], [1, 2, 2]), false)).toMatch(/approximate/);
    expect(checkPlacement(NO_CHANGES, null, null, false)).toBeNull();
  });
});

describe('anchor point of the copy (task 14.2)', () => {
  const move: [number, number, number] = [0.5, 0, -0.25];
  const cases: Array<[string, PlacementChoice]> = [
    ['floor', { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null }],
    ['wall', { anchor: { kind: 'wall' }, move: [0, 0, 0], unitFactor: null }],
    ['ceiling', { anchor: { kind: 'ceiling' }, move: [0, 0, 0], unitFactor: null }],
    ['custom', { anchor: { kind: 'custom', offset: [0.1, 0.2, 0.05] }, move: [0, 0, 0], unitFactor: null }],
    ['floor + move', { anchor: { kind: 'floor' }, move, unitFactor: null }],
  ];
  for (const [name, choice] of cases) {
    it(`${name}: verified, and the anchor point of the copy is at the Move offset`, async () => {
      const r = await run(lifted(), choice);
      expect(r.verification.gate).toEqual({ allowed: true, reasons: [] });
      const at = anchorPoint(boundsOf(r.verification.measurements!), choice.anchor)!;
      for (let i = 0; i < 3; i++) expect(Math.abs(at[i]! - choice.move[i]!)).toBeLessThanOrEqual(0.01);
    }, 120000);
  }

  it('keep + move: verified, and the copy is shifted by exactly the Move', async () => {
    const r = await run(lifted(), { anchor: { kind: 'keep' }, move, unitFactor: null });
    expect(r.verification.gate).toEqual({ allowed: true, reasons: [] });
    const b = boundsOf(r.verification.measurements!);
    for (let i = 0; i < 3; i++) expect(Math.abs(b.min[i]! - (r.original.min[i]! + move[i]!))).toBeLessThanOrEqual(0.01);
  }, 120000);

  it('a copy whose root is 5 cm off is blocked by the anchor check, naming the anchor', async () => {
    const r = await run(lifted(), { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null }, {
      tamper: (bytes) => patchGlb(bytes, (json) => { const t = (json.nodes as Array<{ translation: number[] }>)[0]!.translation; t[0] = t[0]! + 0.05; }),
    });
    expect(r.verification.gate.allowed).toBe(false);
    expect(r.verification.gate.reasons.join(' ')).toMatch(/floor anchor point X/);
  }, 120000);
});