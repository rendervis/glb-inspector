import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BudgetMeter, budgetRefusal, estimateOptimizeMemory, type MemoryInputs } from './budget';
import { limitValue } from '../safety/limits';
import { LimitExceededError } from '../safety/violation';

const base: MemoryInputs = { fileBytes: 1_000_000, decodedTextureBytes: 4_000_000, vertices: 1000, indices: 3000, resizes: [] };
const resizeItem = (side: number) => ({ width: side, height: side, targetWidth: side / 2, targetHeight: side / 2, encodedBytes: 100_000 });

describe('estimateOptimizeMemory', () => {
  it('is monotone: more bytes, textures or geometry never lowers the estimate (property)', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 5e8 }), fc.integer({ min: 0, max: 5e8 }), fc.integer({ min: 0, max: 1e6 }), fc.array(fc.integer({ min: 16, max: 4096 }), { maxLength: 6 }), (file, tex, verts, sides) => {
      const a = estimateOptimizeMemory({ fileBytes: file, decodedTextureBytes: tex, vertices: verts, indices: verts * 3, resizes: sides.map(resizeItem) });
      const b = estimateOptimizeMemory({ fileBytes: file + 1000, decodedTextureBytes: tex + 1000, vertices: verts + 10, indices: verts * 3 + 30, resizes: [...sides.map(resizeItem), resizeItem(512)] });
      expect(a.ok && b.ok).toBe(true);
      if (a.ok && b.ok) expect(b.estimate.total).toBeGreaterThanOrEqual(a.estimate.total);
    }));
  });
  it('counts at most maxConcurrentResizes working sets', () => {
    const many = estimateOptimizeMemory({ ...base, resizes: Array.from({ length: 50 }, () => resizeItem(1024)) });
    const two = estimateOptimizeMemory({ ...base, resizes: [resizeItem(1024), resizeItem(1024)] });
    expect(many.ok && two.ok).toBe(true);
    if (many.ok && two.ok) expect(many.estimate.parts.resizeWorkingSets).toBe(two.estimate.parts.resizeWorkingSets);
  });
  it('refuses when an input is indeterminate', () => {
    for (const patch of [{ decodedTextureBytes: null }, { vertices: null }, { indices: null }]) {
      const r = estimateOptimizeMemory({ ...base, ...patch });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain('cannot be estimated');
    }
  });
  it('is refused if and only if the total exceeds the budget, and the message names both numbers', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 2_000_000_000 }), (file) => {
      const r = estimateOptimizeMemory({ ...base, fileBytes: file });
      if (!r.ok) throw new Error('unexpected');
      const refusal = budgetRefusal(r.estimate);
      expect(refusal !== null).toBe(r.estimate.total > limitValue('maxOptimizeMemoryBytes'));
      if (refusal) { expect(refusal).toContain('1024 MiB'.replace('1024 MiB', '1024 MiB')); expect(refusal).toMatch(/Estimated working memory [\d.]+ (MiB|KiB|bytes)/); }
    }));
  });
});

describe('BudgetMeter', () => {
  it('sums categories, releases them, and throws LimitExceededError when the total passes the limit', () => {
    const meter = new BudgetMeter(1000);
    meter.set('original', 400);
    meter.set('copy', 400);
    expect(meter.total).toBe(800);
    expect(() => meter.set('output', 300)).toThrow(LimitExceededError);
    meter.release('output');
    meter.release('copy');
    expect(meter.total).toBe(400);
    meter.clear();
    expect(meter.total).toBe(0);
  });
  it('the thrown violation names the optimize memory limit', () => {
    try { new BudgetMeter(10).set('x', 11); throw new Error('no throw'); } catch (e) {
      expect(e).toBeInstanceOf(LimitExceededError);
      expect((e as LimitExceededError).violation).toMatchObject({ limit: 'maxOptimizeMemoryBytes', value: 11, max: 10 });
    }
  });
});