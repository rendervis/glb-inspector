import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildUnsupportedOptimizeGlb } from '../../../scripts/fixtures.mjs';
import { optimizeGlb, scanGlb } from './index';
import { fixture, sha256 } from './testKit';

const ORDER = ['textureResize', 'dedup', 'prune'];
const kinds = ['draco', 'nested-unknown-extension', 'webp-image', 'external-uri', 'required-unknown', 'instancing'] as const;

describe('Transform_Module properties', () => {
  it('only allow-listed steps run, in the fixed order, for any selection', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (dedup, prune) => {
      const r = await optimizeGlb(fixture(), { dedup, prune });
      if (!dedup && !prune) { expect(r.ok).toBe(false); return; }
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.report.applied).toEqual(ORDER.filter((s) => (s === 'dedup' ? dedup : s === 'prune' ? prune : false)));
    }), { numRuns: 12 });
  });

  it('output is deterministic and the input is never modified (any selection)', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (dedup, prune) => {
      fc.pre(dedup || prune);
      const input = fixture();
      const h0 = await sha256(input);
      const a = await optimizeGlb(input, { dedup, prune });
      const b = await optimizeGlb(input, { dedup, prune });
      expect(await sha256(input)).toBe(h0);
      expect(a.ok && b.ok).toBe(true);
      if (a.ok && b.ok) expect(await sha256(a.output)).toBe(await sha256(b.output));
    }), { numRuns: 8 });
  });

  it('every unsupported structure is refused before rewriting, for any selection', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom(...kinds), fc.boolean(), fc.boolean(), async (kind, dedup, prune) => {
      const bytes = new Uint8Array(buildUnsupportedOptimizeGlb(kind));
      expect(scanGlb(bytes).ok).toBe(false);
      const r = await optimizeGlb(bytes, { dedup, prune });
      expect(r.ok).toBe(false);
      expect('output' in r).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe('unsupported-content');
    }), { numRuns: 24 });
  });

  it('arbitrary bytes never produce output', async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), async (bytes) => {
      const r = await optimizeGlb(bytes, { dedup: true, prune: true });
      expect(r.ok).toBe(false);
      expect('output' in r).toBe(false);
    }), { numRuns: 100 });
  });

  it('truncating or corrupting a valid GLB never produces output from the damaged bytes', async () => {
    const good = fixture();
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: good.length - 1 }), async (cut) => {
      const r = await optimizeGlb(good.slice(0, cut), { dedup: true, prune: true });
      expect(r.ok).toBe(false);
      expect('output' in r).toBe(false);
    }), { numRuns: 40 });
  });
});