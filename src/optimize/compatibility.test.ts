// Regressions for the 0.4.0 audit, P2-03: two kinds of valid GLB that the copy verification could not compare.
// A: a skin, whose inverseBindMatrices is a MAT4 accessor. B: an image embedded as a data: URI.
// Both must now be compared for real (a faithful copy passes, a changed value is caught), with the export gate unchanged.
import { describe, expect, it, vi } from 'vitest';
import { buildDataUriImageGlb, buildSkinnedGlb, gradientPng } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { readFloatAccessor, resolveBuffers } from '../analysis/accessors';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { parseGlbContainer } from '../glb';
import { compareBuffers } from './semantics';
import { optimizeGlb } from './transform';
import { createVerifier } from './verify';

const ab = (b: Uint8Array) => toArrayBuffer(b) as ArrayBuffer;
const status = (r: ReturnType<typeof compareBuffers>, id: string) => r.checks.find((c) => c.id === id);
const notChecked = (r: ReturnType<typeof compareBuffers>) => r.checks.filter((c) => c.status === 'not-checked').map((c) => `${c.id}: ${c.details.join('; ')}`);
const realAnalysis: StartAnalysis = (buffer) => ({ result: measureGlb(buffer, { validate: runKhronosValidator }), cancel: () => undefined });

/** The full verification gate used by the app (preflight, preview attach stubbed, analysis, semantics, validator gate). */
async function verifyCopy(original: Uint8Array, fileName: string) {
  const bytes = ab(original);
  const facts = { bytes, fileName, measurements: await measureGlb(bytes, { validate: runKhronosValidator }) };
  const verify = createVerifier({ controller: { attachOptimized: vi.fn(async () => ({})) as never }, startAnalysis: realAnalysis, original: () => facts });
  const r = await optimizeGlb(original, { dedup: true, prune: true });
  if (!r.ok) throw new Error(`transform refused: ${JSON.stringify(r)}`);
  return { out: r.output, v: await verify(r.output, r.report, new AbortController().signal) };
}

describe('P2-03 A: MAT4 accessors (skin inverseBindMatrices)', () => {
  const glb = buildSkinnedGlb();

  it('the reproduction is valid: 0 errors, 0 warnings', async () => {
    const run = await runKhronosValidator(glb);
    expect(run.report.issues.numErrors).toBe(0);
    expect(run.report.issues.numWarnings).toBe(0);
  });

  it('the accessor reader decodes a MAT4 as 16 column-major floats', () => {
    const buffer = ab(glb);
    const p = parseGlbContainer(buffer);
    if (!p.ok) throw new Error('bad fixture');
    const { json, binChunk } = p.container;
    const buffers = resolveBuffers(json, new Uint8Array(buffer, binChunk!.offset, binChunk!.length));
    const skin = (json.skins as Array<{ inverseBindMatrices: number }>)[0]!;
    const r = readFloatAccessor(json, buffers, skin.inverseBindMatrices);
    expect(r.ok && { count: r.count, components: r.components, data: [...r.data] }).toEqual({ count: 1, components: 16, data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2, 0, 1] });
    // MAT2/MAT3 can carry column padding; they get an explicit reason instead of the old generic "unsupported type"
    const patched = structuredClone(json) as typeof json;
    (patched.accessors as Array<{ type: string }>)[skin.inverseBindMatrices]!.type = 'MAT3';
    const r3 = readFloatAccessor(patched, buffers, skin.inverseBindMatrices);
    expect(!r3.ok && r3.reason).toMatch(/MAT3 matrix, which this reader does not decode/);
  });

  it('comparing the file with itself checks every item, including cameras and skins', () => {
    const r = compareBuffers(ab(glb), ab(glb));
    expect(notChecked(r)).toEqual([]);
    expect(status(r, 'attachments')?.status).toBe('preserved');
    expect(r.allPreserved).toBe(true);
  });

  it('a different inverse bind matrix is detected as a change (the values are really compared)', () => {
    const r = compareBuffers(ab(glb), ab(buildSkinnedGlb(-3)));
    expect(status(r, 'attachments')?.status).toBe('changed');
    expect(r.allPreserved).toBe(false);
  });

  it('a real cleanup of the skinned file passes the full verification gate and is downloadable', async () => {
    const { v } = await verifyCopy(new Uint8Array(glb), 'rig.glb');
    expect(v.outputValid).toBe(true);
    expect(notChecked(v.semantics)).toEqual([]);
    expect(v.semantics.allPreserved).toBe(true);
    expect(v.newErrorIds).toEqual([]);
    expect(v.gate).toEqual({ allowed: true, reasons: [] });
  });
});

describe('P2-03 B: images embedded as data: URIs', () => {
  const glb = buildDataUriImageGlb();

  it('the reproduction is valid: 0 errors (the validator warns that a data URI is used in a GLB)', async () => {
    const run = await runKhronosValidator(glb);
    expect(run.report.issues.numErrors).toBe(0);
  });

  it('comparing the file with itself checks the material and texture bindings', () => {
    const r = compareBuffers(ab(glb), ab(glb));
    expect(notChecked(r)).toEqual([]);
    expect(status(r, 'materials')?.status).toBe('preserved');
    expect(r.allPreserved).toBe(true);
  });

  it('a different embedded image is detected as a change', () => {
    const r = compareBuffers(ab(glb), ab(buildDataUriImageGlb(gradientPng(32, 32))));
    expect(status(r, 'materials')?.status).toBe('changed');
    expect(r.allPreserved).toBe(false);
  });

  it('a real cleanup (which moves the image into the binary chunk) passes the gate: same image bytes, same binding', async () => {
    const { out, v } = await verifyCopy(new Uint8Array(glb), 'block.glb');
    const p = parseGlbContainer(ab(out));
    if (!p.ok) throw new Error('bad copy');
    const image = (p.container.json.images as Array<{ uri?: string; bufferView?: number }>)[0]!;
    expect(image.uri).toBeUndefined(); // the copy stores it as a bufferView ...
    expect(typeof image.bufferView).toBe('number');
    expect(status(v.semantics, 'materials')?.status).toBe('preserved'); // ... and it is the same image
    expect(notChecked(v.semantics)).toEqual([]);
    expect(v.newErrorIds).toEqual([]);
    expect(v.gate).toEqual({ allowed: true, reasons: [] });
  });
});