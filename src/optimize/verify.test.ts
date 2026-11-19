import { describe, expect, it, vi } from 'vitest';
import { buildForgedImageGlb } from '../../scripts/fixtures.mjs';
import { measureGlb } from '../analysis/measure';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import type { StartAnalysis } from '../analysisSession';
import { CancelledError } from '../analysis/types';
import { AbortedError } from '../safety/abortable';
import { createVerifier, type OriginalFacts } from './verify';
import { optimizeGlb } from './transform';
import { fixture, patchGlb } from './transform/testKit';
import { STUB_REPORT } from './testKit';

const bufferOf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const realAnalysis: StartAnalysis = (buffer) => {
  let cancelled = false;
  return { result: measureGlb(buffer, { validate: runKhronosValidator, isCancelled: () => cancelled }), cancel: () => { cancelled = true; } };
};
async function originalFacts(): Promise<OriginalFacts> {
  const bytes = bufferOf(fixture());
  return { bytes, fileName: 'table.glb', measurements: await measureGlb(bytes, { validate: runKhronosValidator }) };
}
function harness(over: Partial<{ startAnalysis: StartAnalysis; attach: () => Promise<unknown>; original: OriginalFacts | null }> = {}, facts?: OriginalFacts) {
  const attach = vi.fn(over.attach ?? (async () => ({})));
  const startAnalysis = vi.fn(over.startAnalysis ?? realAnalysis);
  const original = over.original === undefined ? facts ?? null : over.original;
  const verify = createVerifier({ controller: { attachOptimized: attach as never }, startAnalysis, original: () => original });
  return { verify, attach, startAnalysis };
}
const cleaned = async () => { const r = await optimizeGlb(fixture(), { dedup: true, prune: true }); if (!r.ok) throw new Error('x'); return r; };
const live = () => new AbortController().signal;

describe('verifying the optimized output', () => {
  it('a faithful copy: valid, previewed, analysed, compared, and downloadable', async () => {
    const facts = await originalFacts();
    const out = await cleaned();
    const h = harness({}, facts);
    const v = await h.verify(out.output, out.report, live());
    expect(v.outputValid).toBe(true);
    expect(v.problems).toEqual([]);
    expect(v.previewAttached).toBe(true);
    expect(h.attach).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'table-optimized.glb', expect.any(AbortSignal));
    expect(v.measurements?.validator?.numErrors).toBe(0);
    expect(v.semantics.allPreserved).toBe(true);
    expect(v.gate).toEqual({ allowed: true, reasons: [] });
    expect(v.byteLength).toBe(out.output.byteLength);
    expect(v.comparison.sizeLabel).toBe('reduction');
    expect(v.comparison.rows.find((r) => r.id === 'bytes')).toMatchObject({ original: facts.bytes.byteLength, optimized: out.output.byteLength });
    expect(v.comparison.rows.find((r) => r.id === 'materials')).toMatchObject({ original: 5, optimized: 4 }); // measured from the two analyses
  });

  it('a copy that fails Preflight is invalid: no preview, no analysis, no download', async () => {
    const h = harness({}, await originalFacts());
    const forged = new Uint8Array(buildForgedImageGlb());
    const v = await h.verify(forged, STUB_REPORT, live());
    expect(v.outputValid).toBe(false);
    expect(v.problems.join(' ')).toContain('maxImageSide');
    expect(h.attach).not.toHaveBeenCalled();
    expect(h.startAnalysis).not.toHaveBeenCalled();
    expect(v.gate.allowed).toBe(false);
    expect(v.gate.reasons[0]).toContain('maxImageSide');
  });

  it('bytes that are not a GLB are invalid', async () => {
    const h = harness({}, await originalFacts());
    const v = await h.verify(new TextEncoder().encode('nope'), STUB_REPORT, live());
    expect(v.outputValid).toBe(false);
    expect(h.attach).not.toHaveBeenCalled();
  });

  it('a copy the viewer cannot open is invalid and is not analysed', async () => {
    const out = await cleaned();
    const h = harness({ attach: async () => { throw new Error('loader exploded'); } }, await originalFacts());
    const v = await h.verify(out.output, out.report, live());
    expect(v.outputValid).toBe(false);
    expect(v.problems.join(' ')).toContain('loader exploded');
    expect(h.startAnalysis).not.toHaveBeenCalled();
    expect(v.gate.allowed).toBe(false);
  });

  it('a copy whose names changed is blocked, with the change explained', async () => {
    const out = await cleaned();
    const damaged = patchGlb(out.output, (j) => { (j.nodes as Array<{ name: string }>)[3]!.name = 'Leg2'; });
    const v = await harness({}, await originalFacts()).verify(damaged, out.report, live());
    expect(v.outputValid).toBe(true); // still a valid file ...
    expect(v.gate.allowed).toBe(false); // ... but not a faithful one
    expect(v.gate.reasons.join(' ')).toContain('Node names and hierarchy changed');
  });

  it('more validator errors than the original blocks the download and names the new ones', async () => {
    const facts = await originalFacts();
    const out = await cleaned();
    const broken = patchGlb(out.output, (j) => { (j.meshes as Array<{ primitives: Array<{ indices: number }> }>)[0]!.primitives[0]!.indices = 9999; });
    const v = await harness({}, facts).verify(broken, out.report, live());
    if (v.outputValid && v.measurements) {
      expect(v.measurements.validator!.numErrors).toBeGreaterThan(facts.measurements!.validator!.numErrors);
      expect(v.newErrorIds.length).toBeGreaterThan(0);
      expect(v.gate.allowed).toBe(false);
    } else {
      expect(v.gate.allowed).toBe(false); // refused earlier (preview or analysis could not run): also blocked
    }
  });

  it('a missing original measurement means nothing can be compared, so the copy is not offered', async () => {
    const out = await cleaned();
    const facts = { ...(await originalFacts()), measurements: null };
    const v = await harness({}, facts).verify(out.output, out.report, live());
    expect(v.gate.allowed).toBe(false);
    expect(v.comparison.rows.find((r) => r.id === 'materials')!.shown.original).toBe('not measured');
  });

  it('throws when the original is gone', async () => {
    const out = await cleaned();
    await expect(harness({ original: null }).verify(out.output, out.report, live())).rejects.toThrow('no longer open');
  });

  it('aborting during the analysis cancels the analysis worker and rejects', async () => {
    const out = await cleaned();
    const cancel = vi.fn();
    const never: StartAnalysis = () => ({ result: new Promise(() => {}), cancel });
    const abort = new AbortController();
    const h = harness({ startAnalysis: never }, await originalFacts());
    const run = h.verify(out.output, out.report, abort.signal).then(() => 'resolved', (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    expect(await run).toBeInstanceOf(AbortedError);
    expect(cancel).toHaveBeenCalled();
  });

  it('an analysis that fails is reported, and the copy is not offered', async () => {
    const out = await cleaned();
    const failing: StartAnalysis = () => ({ result: Promise.reject(new CancelledError()), cancel: () => undefined });
    const v = await harness({ startAnalysis: failing }, await originalFacts()).verify(out.output, out.report, live());
    expect(v.outputValid).toBe(false);
    expect(v.problems.join(' ')).toContain('could not be analysed');
    expect(v.gate.allowed).toBe(false);
  });
});