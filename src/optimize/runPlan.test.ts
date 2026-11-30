import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { profileById } from '../profiles/data';
import { DEFAULT_BUDGETS, type Budgets } from '../settings';
import { DEFAULT_PLACEMENT, type PlacementChoice } from './placement';
import { planRun, type RunInputs } from './runPlan';
import type { ResizePreset } from './stripOptions';
import type { TextureRow } from './textureUsage';

const MiB = 1024 * 1024;
const row = (i: number, side: number, extra: Partial<TextureRow> = {}): TextureRow => ({
  textureIndex: i, name: `t${i}`, imageIndex: i, mimeType: 'image/png', width: side, height: side, byteLength: 1000, role: 'color',
  materials: [], sharedWith: [], resizable: true, reason: null, ...extra,
});
const budgets = (o: Partial<Budgets> = {}): Budgets => ({ ...DEFAULT_BUDGETS, fileSizeMiB: 1, maxTextureDimension: 8192, ...o });
const inputs = (o: Partial<RunInputs> = {}): RunInputs => ({
  budgets: budgets(), profile: profileById('custom'), rows: [], originalBytes: 5 * MiB, renderedTriangles: 1000,
  cleanup: { dedup: true, prune: true }, floor: 512, overrides: new Map(), resizeAvailable: true, ...o,
});
const sides = (p: ReturnType<typeof planRun>) => p.attempts.map((a) => a.maxSide);

describe('planRun examples', () => {
  const big = [row(0, 4096)];
  it('mirrors the old ladder', () => {
    expect(sides(planRun(inputs({ rows: big })))).toEqual([null, 2048, 1024, 512]);
    expect(sides(planRun(inputs({ rows: big, floor: 1024 })))).toEqual([null, 2048, 1024]);
    expect(sides(planRun(inputs({ rows: [row(0, 8192)] })))).toEqual([null, 4096, 2048, 1024]);
    expect(sides(planRun(inputs({ rows: [row(0, 1024)] })))).toEqual([null, 512]);
    expect(sides(planRun(inputs({ rows: [row(0, 400)] })))).toEqual([null]);
    expect(sides(planRun(inputs({ rows: big, floor: 'keep' })))).toEqual([null]);
  });
  it('keeps the existing labels', () => {
    const p = planRun(inputs({ rows: big, floor: 1024 }));
    expect(p.attempts.map((a) => a.label)).toEqual(['Cleanup only (texture resolution kept)', 'Cleanup + textures at most 2048 px', 'Cleanup + textures at most 1024 px']);
    const off = planRun(inputs({ rows: big, floor: 1024, cleanup: { dedup: false, prune: false } }));
    expect(off.attempts.map((a) => a.label)).toEqual(['Textures at most 2048 px', 'Textures at most 1024 px']);
  });
  it('applies the budget cap in the base attempt', () => {
    const p = planRun(inputs({ rows: big, budgets: budgets({ maxTextureDimension: 2048 }), floor: 512 }));
    expect(p.attempts[0].label).toBe('Cleanup + textures capped at 2048 px (Budgets)');
    expect(p.attempts[0].perTexture.get(0)).toBe(2048);
    expect(sides(p)).toEqual([2048, 1024, 512]);
  });
  it('does not resize or ladder when resizing is unavailable', () => {
    const p = planRun(inputs({ rows: big, resizeAvailable: false }));
    expect(sides(p)).toEqual([null]);
    expect(p.reasons.length).toBeGreaterThan(0);
  });
  it('plans only the base attempt when the original meets everything', () => {
    const p = planRun(inputs({ rows: [row(0, 1024)], originalBytes: MiB / 2, budgets: budgets({ maxTextureDimension: 2048 }) }));
    expect(p.originalMeetsAll).toBe(true);
    expect(p.attempts).toHaveLength(1);
    expect(p.attempts[0].perTexture.size).toBe(0);
    expect(p.attempts[0].steps.simplify).toBe(false);
  });
  it('schedules simplification only for known triangle counts over budget', () => {
    expect(planRun(inputs({ renderedTriangles: 200_000 })).attempts[0].steps.simplify).toBe(true);
    expect(planRun(inputs({ renderedTriangles: null })).attempts[0].steps.simplify).toBe(false);
  });
  it('returns no attempts when nothing would be done', () => {
    const p = planRun(inputs({ cleanup: { dedup: false, prune: false }, rows: [row(0, 400)] }));
    expect(p.attempts).toEqual([]);
    expect(p.reasons.some((r) => /nothing/i.test(r))).toBe(true);
  });
  it('names real operations', () => {
    const p = planRun(inputs({ encode: true, compression: 'draco', rows: [], profile: profileById('amazon') }));
    expect(p.attempts[0].label).toBe('Cleanup + JPEG + Draco');
  });
  it('computes the target in bytes', () => {
    expect(planRun(inputs({ budgets: budgets({ fileSizeMiB: 4 }) })).targetBytes).toBe(4 * MiB);
  });
});

describe('planRun properties', () => {
  // Feature: destination-ready, Property 6
  // **Validates: Requirements 2.2, 2.4, 2.6**
  const preset = fc.constantFrom<ResizePreset>('keep', 4096, 2048, 1024, 512);
  const rowsArb = fc.array(fc.record({ side: fc.integer({ min: 16, max: 9000 }), resizable: fc.boolean() }), { maxLength: 6 })
    .map((a) => a.map((r, i) => row(i, r.side, { resizable: r.resizable })));
  const arb = fc.record({
    rows: rowsArb,
    maxDim: fc.constantFrom(256, 512, 1024, 2048, 4096, 8192),
    floor: preset,
    mib: fc.double({ min: 0.1, max: 20, noNaN: true }),
    bytes: fc.integer({ min: 1000, max: 30 * MiB }),
    tris: fc.option(fc.integer({ min: 0, max: 400_000 }), { nil: null }),
    overrideList: fc.array(fc.tuple(fc.integer({ min: 0, max: 5 }), fc.constantFrom(256, 512, 1024, 4096)), { maxLength: 3 }),
    cleanup: fc.boolean(),
  });
  it('holds for random inputs', () => {
    fc.assert(fc.property(arb, (a) => {
      const plan = planRun(inputs({
        rows: a.rows, budgets: budgets({ maxTextureDimension: a.maxDim, fileSizeMiB: a.mib }), floor: a.floor, originalBytes: a.bytes,
        renderedTriangles: a.tris, overrides: new Map(a.overrideList), cleanup: { dedup: a.cleanup, prune: a.cleanup },
      }));
      const byIndex = new Map(a.rows.map((r) => [r.textureIndex, r]));
      // at most three resize steps beyond the base
      const ladder = plan.attempts.filter((x) => /at most \d+ px/.test(x.label));
      expect(ladder.length).toBeLessThanOrEqual(3);
      for (const att of plan.attempts) {
        for (const [i, v] of att.perTexture) {
          const r = byIndex.get(i)!;
          expect(r.resizable).toBe(true);
          expect(v).toBeLessThan(r.width!); // never enlarged
        }
        // every texture above the largest-side budget is capped in every attempt
        for (const r of a.rows) if (r.resizable && r.width! > a.maxDim && !plan.originalMeetsAll) expect(att.perTexture.get(r.textureIndex)).toBeLessThanOrEqual(a.maxDim);
      }
      // ladder steps: not below floor (budgets win only through the per-texture min), strictly decreasing
      for (let k = 0; k < ladder.length; k++) {
        const step = ladder[k].maxSide!;
        if (a.floor === 'keep') throw new Error('ladder with keep');
        expect(step).toBeGreaterThanOrEqual(a.floor);
        if (k > 0) expect(step).toBeLessThan(ladder[k - 1].maxSide!);
        for (const v of ladder[k].perTexture.values()) expect(v).toBeLessThanOrEqual(step);
      }
      if (plan.originalMeetsAll) for (const att of plan.attempts) {
        expect(att.perTexture.size).toBe(0);
        expect(att.steps.simplify).toBe(false);
        expect(att.maxSide).toBeNull();
      }
    }), { numRuns: 200 });
  });
});

describe('planRun floor guard', () => {
  it('does not plan a ladder for max 512 / floor 1024', () => {
    const p = planRun(inputs({ rows: [row(0, 4096)], budgets: budgets({ maxTextureDimension: 512 }), floor: 1024 }));
    expect(p.floor).toBe(512);
    expect(sides(p)).toEqual([512]);
  });
  it('never plans a per-texture value above the budget side or a ladder step below the clamped floor', () => {
    const floorArb = fc.constantFrom<ResizePreset>('keep', 4096, 2048, 1024, 512);
    fc.assert(fc.property(fc.integer({ min: 64, max: 8192 }), floorArb, fc.array(fc.integer({ min: 64, max: 8192 }), { minLength: 1, maxLength: 4 }), (maxSide, floor, textures) => {
      const plan = planRun(inputs({ budgets: budgets({ maxTextureDimension: maxSide }), floor, rows: textures.map((s, i) => row(i, s)) }));
      if (plan.floor !== 'keep') expect(plan.floor).toBeLessThanOrEqual(maxSide);
      for (const a of plan.attempts) {
        for (const v of a.perTexture.values()) expect(v).toBeLessThanOrEqual(maxSide);
        if (a.maxSide !== null && plan.floor !== 'keep' && a.maxSide !== maxSide) expect(a.maxSide).toBeGreaterThanOrEqual(plan.floor);
        if (a.maxSide !== null) expect(a.maxSide).toBeLessThanOrEqual(maxSide);
      }
    }), { numRuns: 200 });
  });
});


describe('planRun placement step (Anchor_Choice)', () => {
  const has = (placement?: PlacementChoice) => planRun(inputs({ rows: [row(0, 4096)], ...(placement ? { placement } : {}) })).attempts.every((a) => a.steps.placement);
  const none = (placement?: PlacementChoice) => planRun(inputs({ rows: [row(0, 4096)], ...(placement ? { placement } : {}) })).attempts.every((a) => !a.steps.placement);
  it('Keep original with zero move and no units adds no placement step', () => {
    expect(none()).toBe(true);
    expect(none(DEFAULT_PLACEMENT)).toBe(true);
  });
  it('a Floor anchor, a Move, or a unit factor adds the placement step to every attempt', () => {
    expect(has({ ...DEFAULT_PLACEMENT, anchor: { kind: 'floor' } })).toBe(true);
    expect(has({ ...DEFAULT_PLACEMENT, move: [0, 0.1, 0] })).toBe(true);
    expect(has({ ...DEFAULT_PLACEMENT, unitFactor: 0.01 })).toBe(true);
  });
});
