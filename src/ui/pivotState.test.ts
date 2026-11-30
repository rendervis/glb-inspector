// Feature: editor-ux-fixes, task 14.4: pivot session state
// **Validates: Requirements 8.1, 8.5, 8.6, 8.7, 8.8, 8.9, 8.11**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Bounds } from '../analysis/types';
import { anchorPlacement } from '../optimize/placement';
import { createPivotState, isEmptyPending, pivotPending, pivotPreview, pivotReset, pivotSetAnchor, pivotSetCustom, pivotSetMove, PIVOT_NO_BOUNDS_TEXT, pivotBlockReason, type AnchorKind } from './editDetailModel';

const bounds: Bounds = { min: [1, 2, 3], max: [3, 6, 7], size: [2, 4, 4] } as Bounds;
const num = fc.double({ min: -1000, max: 1000, noNaN: true });
const bad = fc.constantFrom(NaN, Infinity, -Infinity);
const kinds = fc.constantFrom<AnchorKind>('keep', 'floor', 'wall', 'ceiling', 'custom');

describe('pivot session state', () => {
  it('defaults to Keep original with zero move: not pending, identity', () => {
    const s = createPivotState();
    expect(s.anchor).toEqual({ kind: 'keep' });
    expect(isEmptyPending(pivotPending(s))).toBe(true);
    expect(pivotPreview(s, bounds).placement).toBeNull();
    expect(pivotPreview(s, bounds).change).toEqual([0, 0, 0]);
  });

  it('shows move - anchorPoint for an anchor and the offset for Keep', () => {
    let s = pivotSetAnchor(createPivotState(), 'floor');
    s = pivotSetMove(s, 1, 0.5);
    expect(pivotPreview(s, bounds).change).toEqual([-2, 0.5 - 2, -5]);
    expect(pivotPreview(s, bounds).anchorAfter).toEqual([0, 0.5, 0]);
    const k = pivotSetMove(createPivotState(), 0, 2);
    expect(pivotPreview(k, bounds).change).toEqual([2, 0, 0]);
    expect(pivotPreview(k, bounds).anchorAfter).toBeNull();
  });

  it('Custom is relative to the minimum corner and is kept across anchor changes', () => {
    let s = pivotSetAnchor(createPivotState(), 'custom');
    s = pivotSetCustom(s, 0, 1);
    expect(s.anchor).toEqual({ kind: 'custom', offset: [1, 0, 0] });
    expect(pivotPreview(s, bounds).anchorAfter).toEqual([0, 0, 0]);
    s = pivotSetAnchor(s, 'wall');
    expect(pivotSetAnchor(s, 'custom').anchor).toEqual({ kind: 'custom', offset: [1, 0, 0] });
  });

  it('reset returns to Keep original and keeps the refusal', () => {
    const s = pivotReset(pivotSetMove(pivotSetAnchor(createPivotState(), 'wall'), 2, 1));
    expect(isEmptyPending(pivotPending(s))).toBe(true);
    expect(pivotReset(createPivotState({ refusal: 'why' })).refusal).toBe('why');
  });

  it('a refusal or unusable bounds block the controls', () => {
    const r = createPivotState({ refusal: 'An animation moves it' });
    expect(pivotSetAnchor(r, 'floor')).toBe(r);
    expect(pivotSetMove(r, 0, 1)).toBe(r);
    expect(pivotPreview(r, bounds).placement).toBeNull();
    expect(pivotBlockReason(createPivotState(), null)).toBe(PIVOT_NO_BOUNDS_TEXT);
    expect(pivotBlockReason(createPivotState(), { ...bounds, approximate: true })).toBe(PIVOT_NO_BOUNDS_TEXT);
    expect(pivotBlockReason(createPivotState(), bounds)).toBeNull();
  });

  it('Property: any finite anchor and move put the anchor point at the move offset', () => {
    fc.assert(fc.property(kinds, fc.tuple(num, num, num), fc.tuple(num, num, num), (kind, move, custom) => {
      let s = createPivotState();
      for (const i of [0, 1, 2] as const) s = pivotSetCustom(pivotSetMove(s, i, move[i]), i, custom[i]);
      s = pivotSetAnchor(s, kind);
      const p = pivotPreview(s, bounds);
      expect(p.placement).toEqual(anchorPlacement(bounds, s.anchor, s.move, null));
      if (kind === 'keep') {
        expect(p.anchorAfter).toBeNull();
        expect(p.change).toEqual(p.placement ? p.placement.offset : [0, 0, 0]);
      } else {
        p.anchorAfter!.forEach((v, i) => expect(v).toBeCloseTo(move[i]!, 6));
      }
    }), { numRuns: 100 });
  });

  it('Property: non-finite values are refused with an error and the previous value stays', () => {
    fc.assert(fc.property(bad, fc.constantFrom(0, 1, 2) as fc.Arbitrary<0 | 1 | 2>, num, (v, axis, prev) => {
      const s0 = pivotSetCustom(pivotSetMove(createPivotState(), axis, prev), axis, prev);
      const m = pivotSetMove(s0, axis, v);
      const c = pivotSetCustom(s0, axis, v);
      expect(m.move).toEqual(s0.move);
      expect(c.custom).toEqual(s0.custom);
      expect(m.error).not.toBeNull();
      expect(c.error).not.toBeNull();
    }), { numRuns: 100 });
  });

  it('Property: a refusal blocks every setter', () => {
    fc.assert(fc.property(kinds, num, fc.constantFrom(0, 1, 2) as fc.Arbitrary<0 | 1 | 2>, (kind, v, axis) => {
      const s = createPivotState({ refusal: 'blocked' });
      expect(pivotSetAnchor(s, kind)).toBe(s);
      expect(pivotSetMove(s, axis, v)).toBe(s);
      expect(pivotSetCustom(s, axis, v)).toBe(s);
    }), { numRuns: 100 });
  });
});
