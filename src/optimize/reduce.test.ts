import { describe, expect, it, vi } from 'vitest';
import { buildCleanTexturedGlb, buildDataUriImageGlb, buildLoungeChairGlb, buildVariantOnlyMaterialGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { parseGlbContainer } from '../glb';
import { profileById } from '../profiles/data';
import { DEFAULT_BUDGETS } from '../settings';
import { explainResult, hasVariants, preservationProof, resultHeadline, sizeBreakdown, sizeBreakdownOf } from './reduce';
import { planRun } from './runPlan';
import type { SemanticReport } from './semantics';
import type { ResizePreset } from './stripOptions';
import type { BudgetOutcome } from './session';
import { optimizeGlb } from './transform';
import { row } from '../ui/stripTestKit';
import { createVerifier } from './verify';

const jsonOf = (glb: Uint8Array) => { const p = parseGlbContainer(toArrayBuffer(glb)); if (!p.ok) throw new Error('bad'); return p.container.json; };

/** The attempts of a run for these textures: a file over its target, no cap on the largest side (the ladder alone). */
const ladder = (rows: ReturnType<typeof row>[], floor: ResizePreset, cleanup = true) => planRun({
  budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: 1, maxTextureDimension: 8192 }, profile: profileById('custom'), rows, originalBytes: 5 * 1024 * 1024, renderedTriangles: 1000,
  cleanup: { dedup: cleanup, prune: cleanup }, floor, overrides: new Map(), resizeAvailable: true,
}).attempts;

describe('the attempts a run tries', () => {
  it('cleanup first, then at most three smaller presets, never below the floor and never at or above the current size', () => {
    const big = [row(0, { width: 4096, height: 4096 }), row(1, { width: 1024, height: 512 })];
    expect(ladder(big, 512).map((c) => c.maxSide)).toEqual([null, 2048, 1024, 512]);
    expect(ladder(big, 1024).map((c) => c.maxSide)).toEqual([null, 2048, 1024]);
    expect(ladder([row(0, { width: 8192, height: 8192 })], 512).map((c) => c.maxSide)).toEqual([null, 4096, 2048, 1024]); // max three
    expect(ladder([row(0, { width: 1024, height: 1024 })], 512).map((c) => c.maxSide)).toEqual([null, 512]); // 1024 would not shrink it
    expect(ladder([row(0, { width: 400, height: 400 })], 512).map((c) => c.maxSide)).toEqual([null]); // already small: never enlarged
    expect(ladder(big, 'keep').map((c) => c.maxSide)).toEqual([null]); // resizing not allowed
  });
  it('the cleanup attempt resizes nothing; a resolution attempt covers only resizable textures', () => {
    const c = ladder([row(0, { width: 4096, height: 4096 }), row(1, { width: 4096, height: 4096, resizable: false, reason: 'x' })], 2048);
    expect(c[0]!.perTexture.size).toBe(0);
    expect([...c[1]!.perTexture]).toEqual([[0, 2048]]);
  });
});
describe('what the file is made of', () => {
  it('lounge chair: unique embedded image bytes plus "other model data" add up to the file size', () => {
    const glb = buildLoungeChairGlb();
    const json = jsonOf(glb);
    const b = sizeBreakdown(json, glb.byteLength);
    const views = (json.bufferViews as Array<{ byteLength: number }>);
    const expected = (json.images as Array<{ bufferView: number }>).reduce((n, i) => n + views[i.bufferView]!.byteLength, 0);
    expect(b).toMatchObject({ totalBytes: glb.byteLength, imageBytes: expected, otherBytes: glb.byteLength - expected, imageCount: 3, sharedImages: 0, complete: true });
  });
  it('an image entry that shares stored data with another is counted once', () => {
    const glb = buildCleanTexturedGlb();
    const json = structuredClone(jsonOf(glb)) as Record<string, unknown>;
    const images = json.images as Array<Record<string, unknown>>;
    images.push({ ...images[0] });
    const b = sizeBreakdown(json, glb.byteLength);
    expect(b.sharedImages).toBe(1);
    expect(b.imageBytes).toBe(sizeBreakdown(jsonOf(glb), glb.byteLength).imageBytes);
  });
  it('a data: URI image counts the text it occupies; an external image makes the breakdown incomplete, and says so', () => {
    const d = sizeBreakdownOf(buildDataUriImageGlb())!;
    expect(d.complete).toBe(true);
    expect(d.imageBytes).toBeGreaterThan(0);
    const json = structuredClone(jsonOf(buildCleanTexturedGlb())) as Record<string, unknown>;
    (json.images as Array<Record<string, unknown>>)[0] = { uri: 'texture.png' };
    const b = sizeBreakdown(json, 1000);
    expect(b.complete).toBe(false);
    expect(b.notes.join()).toMatch(/not embedded/);
  });
});

describe('the preservation proof', () => {
  const report = (checks: Array<[string, 'preserved' | 'changed' | 'not-checked']>): SemanticReport => ({ checks: checks.map(([id, status]) => ({ id, title: id, status, details: status === 'preserved' ? [] : ['why'] })), removed: { materials: 0, meshes: 0, textures: 0, images: 0, accessors: 0 }, allPreserved: false });
  const all = (s: 'preserved' | 'changed' | 'not-checked') => report(['hierarchy', 'parts', 'scenes', 'transforms', 'material-identity', 'materials', 'variants', 'geometry', 'attributes'].map((id) => [id, s] as [string, typeof s]));
  it('is derived from the real checks: preserved, changed, not checked, and not applicable are all distinct', () => {
    const ok = preservationProof({ semantics: all('preserved'), newErrorIds: [], validatorComparable: true, originalHasVariants: true });
    expect(ok.map((p) => [p.id, p.status])).toEqual([['parts', 'preserved'], ['materials', 'preserved'], ['variants', 'preserved'], ['geometry', 'preserved'], ['validator', 'preserved']]);
    expect(ok.map((p) => p.label)).toEqual(['Parts and hierarchy preserved', 'Material slots preserved', 'Variants preserved', 'Geometry preserved', 'No new validator errors']);
    const changed = report([['hierarchy', 'preserved'], ['parts', 'preserved'], ['scenes', 'preserved'], ['transforms', 'preserved'], ['material-identity', 'changed'], ['materials', 'preserved'], ['variants', 'not-checked'], ['geometry', 'preserved'], ['attributes', 'preserved']]);
    const p = preservationProof({ semantics: changed, newErrorIds: ['E@x'], validatorComparable: true, originalHasVariants: true });
    expect(p.find((x) => x.id === 'materials')).toMatchObject({ status: 'changed', label: 'Material slots changed' });
    expect(p.find((x) => x.id === 'variants')).toMatchObject({ status: 'not-checked', label: 'Variants not checked' });
    expect(p.find((x) => x.id === 'validator')).toMatchObject({ status: 'changed', label: 'New validator errors' });
    expect(preservationProof({ semantics: all('preserved'), newErrorIds: [], validatorComparable: true, originalHasVariants: false }).find((x) => x.id === 'variants')).toMatchObject({ status: 'not-applicable' });
    expect(preservationProof({ semantics: all('preserved'), newErrorIds: [], validatorComparable: false, originalHasVariants: true }).find((x) => x.id === 'validator')!.status).toBe('not-checked');
  });
  it('a report that could not compare the files is "not checked" everywhere, never green', () => {
    const unreadable: SemanticReport = { checks: [{ id: 'readable', title: 'Both files could be compared', status: 'not-checked', details: ['x'] }], removed: { materials: 0, meshes: 0, textures: 0, images: 0, accessors: 0 }, allPreserved: false };
    for (const p of preservationProof({ semantics: unreadable, newErrorIds: [], validatorComparable: true, originalHasVariants: true }).slice(0, 4)) expect(p.status).toBe('not-checked');
  });
});

describe('the measured result in words', () => {
  it('names the saving only when the copy is smaller', () => {
    expect(resultHeadline(850_000, 469_000)).toMatchObject({ smaller: true, text: '830.1 KiB \u2192 458.0 KiB \u00b7 44.8% smaller' });
    expect(resultHeadline(1000, 1000)).toMatchObject({ smaller: false, text: '1000 B \u2192 1000 B \u00b7 not smaller (same size)' });
    expect(resultHeadline(1000, 1010)).toMatchObject({ smaller: false, text: '1000 B \u2192 1010 B \u00b7 not smaller (1% larger)' });
  });
  const budget = (over: Partial<BudgetOutcome> = {}): BudgetOutcome => ({ targetBytes: 100_000, originalBytes: 900_000, met: false, chosen: 1, attempts: [
    { index: 0, label: 'Cleanup only', maxSide: null, outcome: 'verified', outputBytes: 880_000, metTarget: false, smallerThanOriginal: true, resizedImages: 0, reason: null },
    { index: 1, label: 'max 512', maxSide: 512, outcome: 'verified', outputBytes: 300_000, metTarget: false, smallerThanOriginal: true, resizedImages: 2, reason: null }], ...over });
  const base = { applied: ['prune', 'dedup'], removed: { materials: 1, meshes: 0, textures: 2, images: 0, accessors: 3 }, images: [], smaller: true };
  it('names ghost data, the attempts, and the limit that stopped the target, from evidence', () => {
    const lines = explainResult({ ...base, budget: budget(), floor: 512, breakdown: { totalBytes: 300_000, imageBytes: 60_000, otherBytes: 240_000, imageCount: 2, sharedImages: 0, repeatedInJson: 0, complete: true, notes: [] } });
    expect(lines[0]).toBe('Ghost data removed (data nothing in the file refers to): 1 material, 2 textures, 3 data blocks.');
    expect(lines.join('\n')).toMatch(/Attempt 2, max 512: verified, 293\.0 KiB/);
    // other model data (240 KB) is above the 100 KB target: that is evidence that textures alone cannot reach it
    expect(lines.join('\n')).toMatch(/Other model data alone .* is 234\.4 KiB, above the target/);
    expect(lines.join('\n')).toMatch(/possible next step; this tool does not simplify geometry/);
  });
  it('does NOT suggest geometry reduction when the other data is below the target; it names the resolution floor instead', () => {
    const lines = explainResult({ ...base, budget: budget({ targetBytes: 250_000 }), floor: 512, breakdown: { totalBytes: 300_000, imageBytes: 260_000, otherBytes: 40_000, imageCount: 2, sharedImages: 0, repeatedInJson: 0, complete: true, notes: [] } }).join('\n');
    expect(lines).not.toMatch(/geometry/i);
    expect(lines).toMatch(/lowest resolution you allowed \(512 px\)/);
  });
  it('says when resizing was not allowed, and states plainly when the copy is not smaller', () => {
    expect(explainResult({ ...base, budget: budget({ attempts: [budget().attempts[0]!], chosen: 0 }), floor: 'keep', breakdown: null }).join('\n')).toMatch(/Texture resizing was not allowed/);
    expect(explainResult({ ...base, smaller: false, budget: null, floor: null, breakdown: null }).join('\n')).toMatch(/The copy is not smaller than the original/);
  });
  it('closing 0.5.1: with no copy written (original kept) nothing is said about a copy', () => {
    const kept = budget({ targetBytes: 1_000_000, met: true, chosen: null, attempts: [{ ...budget().attempts[0]!, outcome: 'skipped', outputBytes: null, reason: 'Cleanup is switched off, so this attempt has nothing to do.' }] });
    const lines = explainResult({ ...base, applied: [], removed: null, smaller: false, copyWritten: false, budget: kept, floor: 512, breakdown: null }).join('\n');
    expect(lines).toMatch(/Original already meets the target/);
    expect(lines).not.toMatch(/The copy is not smaller/);
    expect(lines).not.toMatch(/serialization/);
  });
  it('closing 0.5.1: a reason that already ends with a period is not given a second one', () => {
    const kept = budget({ attempts: [{ ...budget().attempts[0]!, outcome: 'skipped', outputBytes: null, reason: 'Cleanup is switched off, so this attempt has nothing to do.' }] });
    const lines = explainResult({ ...base, budget: kept, floor: 512, breakdown: null });
    expect(lines.some((l) => /nothing to do\.$/.test(l))).toBe(true);
    expect(lines.some((l) => /\.\.$/.test(l))).toBe(false);
  });
});

describe('closing 0.5.1: attempt labels follow the operations', () => {
  const big = [row(0, { width: 4096, height: 4096 })];
  it('with cleanup off the resize attempts do not mention cleanup', () => {
    const labels = ladder(big, 1024, false).map((c) => c.label);
    expect(labels).toEqual(['Textures at most 2048 px', 'Textures at most 1024 px']);
  });
  it('with cleanup on the labels are unchanged', () => {
    expect(ladder(big, 1024, true).map((c) => c.label)).toEqual(['Cleanup only (texture resolution kept)', 'Cleanup + textures at most 2048 px', 'Cleanup + textures at most 1024 px']);
  });
});

describe('real cleanup keeps the configurable product (materials, variants, parts)', () => {
  const realAnalysis: StartAnalysis = (buffer) => ({ result: measureGlb(buffer, { validate: runKhronosValidator }), cancel: () => undefined });
  async function verified(glb: Uint8Array, name: string) {
    const bytes = toArrayBuffer(glb) as ArrayBuffer;
    const facts = { bytes, fileName: name, measurements: await measureGlb(bytes, { validate: runKhronosValidator }) };
    const verify = createVerifier({ controller: { attachOptimized: vi.fn(async () => ({})) as never }, startAnalysis: realAnalysis, original: () => facts });
    const r = await optimizeGlb(new Uint8Array(glb), { dedup: true, prune: true }); // the automatic cleanup
    if (!r.ok) throw new Error('refused');
    return { r, v: await verify(r.output, r.report, new AbortController().signal) };
  }
  it('lounge chair: separate seat and back fabric slots and both variants survive; every proof item is green for real', async () => {
    const glb = buildLoungeChairGlb();
    const { r, v } = await verified(glb, 'lounge-chair.glb');
    expect(v.gate).toEqual({ allowed: true, reasons: [] });
    const proof = preservationProof({ semantics: v.semantics, newErrorIds: v.newErrorIds, validatorComparable: true, originalHasVariants: hasVariants(jsonOf(glb)) });
    expect(proof.map((p) => p.status)).toEqual(['preserved', 'preserved', 'preserved', 'preserved', 'preserved']);
    const out = jsonOf(r.output);
    expect((out.materials as Array<{ name: string }>).map((m) => m.name)).toEqual((jsonOf(glb).materials as Array<{ name: string }>).map((m) => m.name));
    expect(((out.extensions as { KHR_materials_variants: { variants: unknown[] } }).KHR_materials_variants.variants)).toHaveLength(2);
  });
  it('a material used only by a variant is kept by the cleanup, and the proof shows the variants preserved', async () => {
    const glb = buildVariantOnlyMaterialGlb();
    const { r, v } = await verified(glb, 'seat.glb');
    expect((jsonOf(r.output).materials as Array<{ name: string }>).map((m) => m.name)).toEqual(['Default', 'UsedInVariant']);
    expect(v.semantics.checks.find((c) => c.id === 'variants')?.status).toBe('preserved');
    expect(v.semantics.removed.materials).toBe(1); // only "TrulyUnused" (ghost data) is gone
  });
});