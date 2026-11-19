import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Measurements, Metrics } from '../analysis/types';
import { canDownload, compareResults, type CompareSide } from './compare';
import type { SemanticReport } from './semantics';

const metrics = (over: Partial<Metrics['counts']> = {}, extra: Partial<Metrics> = {}): Metrics => ({
  counts: { nodes: 6, reachableNodes: 6, meshes: 4, primitives: 4, materials: 4, materialsUsed: 4, textures: 3, images: 2, instancedNodes: 0, ...over },
  triangles: { authored: 48, rendered: 48, byMode: {}, nonTrianglePrimitives: 0, complete: true }, vertices: 96, bounds: null,
  textures: [{ texture: 0, image: 0, name: 'a', mimeType: 'image/png', sniffedMimeType: 'image/png', encodedBytes: 1000, width: 64, height: 32, sizeSource: 'header', decode: 'ok', decodeError: null, usedByMaterials: [], estimatedGpuBytes: 1 }],
  materials: [], estimatedTextureGpuBytes: 1, encodedTextureBytes: 1000, ...extra,
});
const measured = (m: Metrics | null, errors = 0): Measurements => ({ outcomes: {}, metrics: m, validator: { version: '2', numErrors: errors, numWarnings: 1, numInfos: 0, numHints: 0, truncated: false, externalResourceRequestsRefused: 0, duplicatesSuppressed: [], info: {} }, limitations: [], durationMs: 1 });
const side = (bytes: number, m: Measurements | null = measured(metrics())): CompareSide => ({ byteLength: bytes, measurements: m });
const ok: SemanticReport = { checks: [{ id: 'geometry', title: 'Geometry data', status: 'preserved', details: [] }], removed: { materials: 0, meshes: 0, textures: 0, images: 0, accessors: 0 }, allPreserved: true };

describe('honest size labelling', () => {
  it('"reduction" appears only when the copy is strictly smaller (property)', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 1, max: 1e9 }), fc.nat(5), (a, b, resized) => {
      const c = compareResults(side(a), side(b), { resizedImages: resized, semantics: ok });
      const text = JSON.stringify(c);
      if (b < a) { expect(c.sizeLabel).toBe('reduction'); expect(c.headline).toMatch(/^Reduced by/); expect(c.byteDifference).toBe(a - b); }
      else { expect(c.sizeLabel).toBe(b === a ? 'unchanged' : 'larger'); expect(text).not.toMatch(/reduc/i); }
    }));
  });
  it('the measured percentage and byte difference are exact', () => {
    const c = compareResults(side(2_000_000), side(1_000_000), { resizedImages: 0, semantics: ok });
    expect(c.percent).toBe(50);
    expect(c.headline).toContain('50%');
    expect(c.rows.find((r) => r.id === 'bytes')).toMatchObject({ original: 2_000_000, optimized: 1_000_000, change: expect.stringContaining('smaller') });
  });
  it('a larger copy says larger, with the measured amount', () => {
    const c = compareResults(side(1000), side(1500), { resizedImages: 0, semantics: ok });
    expect(c.headline).toMatch(/^Larger\. .* bigger/);
    expect(c.rows[0]!.change).toContain('larger');
  });
});

describe('the comparison shows exactly the measured values', () => {
  it('copies counts and sizes from the measurements', () => {
    const c = compareResults(side(100, measured(metrics())), side(80, measured(metrics({ materials: 3, textures: 2 }), 0)), { resizedImages: 0, semantics: ok });
    const row = (id: string) => c.rows.find((r) => r.id === id)!;
    expect([row('materials').original, row('materials').optimized]).toEqual([4, 3]);
    expect([row('textures').original, row('textures').optimized]).toEqual([3, 2]);
    expect(row('largestTexture').shown.original).toBe('64 px');
    expect(row('triangles').change).toBe('same');
    expect(row('validatorWarnings').shown.optimized).toBe('1');
  });
  it('a value that was not measured is shown as "not measured", never as zero', () => {
    const c = compareResults(side(100, null), side(80, measured(metrics({}, { triangles: { authored: 1, rendered: 1, byMode: {}, nonTrianglePrimitives: 0, complete: false }, encodedTextureBytes: null }))), { resizedImages: 0, semantics: ok });
    for (const id of ['textures', 'validatorErrors', 'triangles', 'textureBytes']) {
      const r = c.rows.find((x) => x.id === id)!;
      expect(r.shown.original).toBe('not measured');
      expect(r.change).toBe('not measured');
    }
    expect(c.rows.find((r) => r.id === 'triangles')!.shown.optimized).toBe('not measured'); // incomplete count is not shown as a number
    expect(c.rows.find((r) => r.id === 'bytes')!.shown.original).not.toBe('not measured'); // the byte length IS measured
  });
  it('states whether geometry was preserved and whether texture resolution was lowered', () => {
    const preserved = compareResults(side(100), side(90), { resizedImages: 2, semantics: ok });
    expect(preserved.geometryNote).toContain('Geometry preserved');
    expect(preserved.geometryNote).toContain('48 triangles');
    expect(preserved.textureNote).toContain('lowered for 2 images');
    expect(compareResults(side(100), side(90), { resizedImages: 0, semantics: ok }).textureNote).toBe('No texture resolution was changed.');
    expect(compareResults(side(100), side(90), { resizedImages: 0, semantics: null }).geometryNote).toBe('Geometry was not compared.');
  });
});

describe('download is allowed only for a valid, faithful copy', () => {
  const base = { originalErrors: 0, optimizedErrors: 0, newErrorIds: [] as string[], semantics: ok, outputValid: true };
  it('allows a clean copy, including a larger one', () => { expect(canDownload(base)).toEqual({ allowed: true, reasons: [] }); });
  it('blocks new validator errors and lists them', () => {
    const g = canDownload({ ...base, optimizedErrors: 2, newErrorIds: ['khronos-validator:X', 'khronos-validator:Y'] });
    expect(g.allowed).toBe(false);
    expect(g.reasons[0]).toMatch(/introduces 2 validator errors the original did not have \(khronos-validator:X/);
  });
  it('allows the same or fewer errors than the original', () => {
    expect(canDownload({ ...base, originalErrors: 3, optimizedErrors: 3 }).allowed).toBe(true);
    expect(canDownload({ ...base, originalErrors: 3, optimizedErrors: 1 }).allowed).toBe(true);
  });
  it('blocks any semantic change or unchecked comparison', () => {
    const changed: SemanticReport = { ...ok, checks: [{ id: 'hierarchy', title: 'Node names and hierarchy', status: 'changed', details: ['#2: was Leg now Leg2'] }], allPreserved: false };
    expect(canDownload({ ...base, semantics: changed }).reasons[0]).toContain('Node names and hierarchy changed');
    expect(canDownload({ ...base, semantics: null }).allowed).toBe(false);
    expect(canDownload({ ...base, semantics: { ...ok, checks: [{ id: 'x', title: 'Both files could be compared', status: 'not-checked', details: ['unreadable'] }] } }).allowed).toBe(false);
  });
  it('blocks an invalid output and a missing validator result', () => {
    expect(canDownload({ ...base, outputValid: false }).allowed).toBe(false);
    expect(canDownload({ ...base, optimizedErrors: null }).allowed).toBe(false);
  });
});