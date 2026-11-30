import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Bounds } from '../analysis/types';
import { NO_CHANGES, type ExpectedChanges } from './semantics';
import { anchorPlacement, anchorPoint, floorSuggestion, placeRoot, type Anchor } from './placement';
import { checkPlacement } from './verify';

const num = (min: number, max: number) => fc.double({ min, max, noNaN: true, noDefaultInfinity: true });
const vec3 = (min: number, max: number) => fc.tuple(num(min, max), num(min, max), num(min, max));
const boundsOf = (min: number[], max: number[], approximate = false): Bounds => ({
  min: min as [number, number, number],
  max: max as [number, number, number],
  size: [max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!],
  approximate,
  units: 'm',
});
const boundsArb = fc.tuple(vec3(-50, 50), vec3(0.01, 20)).map(([lo, ext]) => boundsOf(lo, lo.map((v, i) => v + ext[i]!)));
const anchorArb: fc.Arbitrary<Anchor> = fc.oneof(
  fc.constant<Anchor>({ kind: 'floor' }),
  fc.constant<Anchor>({ kind: 'wall' }),
  fc.constant<Anchor>({ kind: 'ceiling' }),
  vec3(-10, 10).map((offset): Anchor => ({ kind: 'custom', offset })),
);
const verdict = (...fails: string[]) => ({ results: fails.map((ruleId) => ({ ruleId, status: 'fail' })) }) as never;

describe('anchorPoint', () => {
  const b = boundsOf([-1, 2, 3], [3, 6, 7]);
  it('is the bounding-box point for each anchor', () => {
    expect(anchorPoint(b, { kind: 'floor' })).toEqual([1, 2, 5]);
    expect(anchorPoint(b, { kind: 'wall' })).toEqual([1, 4, 3]);
    expect(anchorPoint(b, { kind: 'ceiling' })).toEqual([1, 6, 5]);
    expect(anchorPoint(b, { kind: 'custom', offset: [1, 2, 3] })).toEqual([0, 4, 6]);
    expect(anchorPoint(b, { kind: 'keep' })).toBeNull();
    expect(anchorPoint(b, { kind: 'custom', offset: [NaN, 0, 0] })).toBeNull();
  });
});

describe('anchorPlacement', () => {
  const b = boundsOf([-1, 2, 3], [3, 6, 7]);
  it('Keep original with nothing chosen is the identity (null)', () => {
    expect(anchorPlacement(b, { kind: 'keep' }, [0, 0, 0], null)).toBeNull();
  });
  it('Keep original with Move only offsets by the move; with units matches the legacy unit fix', () => {
    expect(anchorPlacement(b, { kind: 'keep' }, [1, 2, 3], null)).toEqual({ factor: 1, offset: [1, 2, 3] });
    const legacy = { offset: [(1 - 0.01) * 1, (1 - 0.01) * 2, (1 - 0.01) * 5] }; // scale about the base centre (cx, minY, cz)
    const now = anchorPlacement(b, { kind: 'keep' }, [0, 0, 0], 0.01)!;
    now.offset.forEach((v, i) => expect(v).toBeCloseTo(legacy.offset[i]!, 12));
  });
  it('Floor with zero move equals the legacy floor-and-centre placement', () => {
    expect(anchorPlacement(b, { kind: 'floor' }, [0, 0, 0], 0.5)!.offset.map(Math.abs)).toEqual([0.5 * 1, 0.5 * 2, 0.5 * 5]);
  });
  it('Floor anchor gives anchorPlacement\u0027s factor and offset: the bottom centre lands on the move', () => {
    const p = anchorPlacement(b, { kind: 'floor' }, [0, 0, 0], null)!;
    expect(p.factor).toBe(1);
    expect(p.offset.map(Math.abs)).toEqual([1, 2, 5]);
    expect(p.offset).toEqual([-1, -2, -5]);
  });
  it('Fix units, then anchor, then Move: offset = move - factor * anchorPoint', () => {
    const p = anchorPlacement(b, { kind: 'floor' }, [0.5, 0, 0.25], 0.01)!;
    expect(p.factor).toBe(0.01);
    expect(p.offset[0]).toBeCloseTo(0.5 - 0.01 * 1, 12);
    expect(p.offset[1]).toBeCloseTo(-0.01 * 2, 12);
    expect(p.offset[2]).toBeCloseTo(0.25 - 0.01 * 5, 12);
  });
  it('refuses missing or approximate bounds and non-finite values', () => {
    expect(anchorPlacement(null, { kind: 'floor' }, [0, 0, 0], null)).toBeNull();
    expect(anchorPlacement(boundsOf([0, 0, 0], [1, 1, 1], true), { kind: 'floor' }, [0, 0, 0], null)).toBeNull();
    expect(anchorPlacement(b, { kind: 'floor' }, [0, Infinity, 0], null)).toBeNull();
    expect(anchorPlacement(b, { kind: 'floor' }, [0, 0, 0], NaN)).toBeNull();
    expect(anchorPlacement(b, { kind: 'custom', offset: [0, NaN, 0] }, [0, 0, 0], null)).toBeNull();
  });
});

describe('anchor properties', () => {
  it('the anchor point of the original maps to the Move offset', () => {
    // **Validates: Requirements 8.2, 8.3, 8.4, 8.5, 8.8**
    fc.assert(fc.property(boundsArb, anchorArb, vec3(-5, 5), num(0.001, 1000), (b, anchor, move, f) => {
      const p = anchorPlacement(b, anchor, move, f)!;
      const a = anchorPoint(b, anchor)!;
      for (let i = 0; i < 3; i++) expect(Math.abs(p.factor * a[i]! + p.offset[i]! - move[i]!)).toBeLessThanOrEqual(1e-6 * Math.max(1, Math.abs(move[i]!), Math.abs(p.offset[i]!)));
    }));
  });
  it('a placement only changes root transforms: placeRoot keeps rotation and maps t, s by f and d', () => {
    // **Validates: Requirements 8.15**
    fc.assert(fc.property(vec3(-9, 9), vec3(0.1, 3), num(0.01, 100), vec3(-9, 9), (t, s, f, d) => {
      const out = placeRoot({ translation: t, scale: s, rotation: [0, 0, 0, 1] }, f, d);
      expect(out.rotation).toEqual([0, 0, 0, 1]);
      out.translation!.forEach((v, i) => expect(v).toBeCloseTo(f * t[i]! + d[i]!, 9));
      out.scale!.forEach((v, i) => expect(v).toBeCloseTo(f * s[i]!, 9));
    }));
  });
  it('non-finite move, factor or custom values are always refused', () => {
    // **Validates: Requirements 8.6**
    const bad = fc.constantFrom(NaN, Infinity, -Infinity);
    fc.assert(fc.property(boundsArb, anchorArb, bad, fc.constantFrom(0, 1, 2), (b, anchor, v, i) => {
      const move: number[] = [0, 0, 0];
      move[i] = v;
      expect(anchorPlacement(b, anchor, move, null)).toBeNull();
      expect(anchorPlacement(b, anchor, [0, 0, 0], v)).toBeNull();
      const c: [number, number, number] = [0, 0, 0];
      c[i] = v;
      expect(anchorPlacement(b, { kind: 'custom', offset: c }, [0, 0, 0], null)).toBeNull();
    }));
  });
  it('Keep original with no move and no units is the identity', () => {
    // **Validates: Requirements 8.7, 8.10**
    fc.assert(fc.property(boundsArb, (b) => { expect(anchorPlacement(b, { kind: 'keep' }, [0, 0, 0], null)).toBeNull(); }));
  });
});

describe('floorSuggestion', () => {
  it('shows only for a failing floor rule and no Wall or Ceiling', () => {
    expect(floorSuggestion(verdict('resting-on-floor'), { kind: 'keep' })).toBe(true);
    expect(floorSuggestion(verdict('origin-at-base'), { kind: 'floor' })).toBe(true);
    expect(floorSuggestion(verdict('resting-on-floor'), { kind: 'wall' })).toBe(false);
    expect(floorSuggestion(verdict('origin-at-base'), { kind: 'ceiling' })).toBe(false);
    expect(floorSuggestion(verdict('real-world-scale'), { kind: 'keep' })).toBe(false);
    expect(floorSuggestion(null, { kind: 'keep' })).toBe(false);
  });
});

describe('checkPlacement with anchors', () => {
  it('accepts a copy whose anchor point lands on the Move offset and rejects another, for every anchor', () => {
    // **Validates: Requirements 8.3, 8.4, 8.5, 8.19**
    fc.assert(fc.property(boundsArb, anchorArb, vec3(-5, 5), num(0.1, 10), (b, anchor, move, f) => {
      const p = anchorPlacement(b, anchor, move, f)!;
      const copy = boundsOf([0, 1, 2].map((i) => f * b.min[i]! + p.offset[i]!), [0, 1, 2].map((i) => f * b.max[i]! + p.offset[i]!));
      const expected: ExpectedChanges = { ...NO_CHANGES, placement: { ...p, roots: [0] } };
      expect(checkPlacement(expected, b, copy, false, anchor)).toBeNull();
      const off = boundsOf(copy.min.map((v, i) => (i === 1 ? v + 0.05 : v)), copy.max.map((v, i) => (i === 1 ? v + 0.05 : v)));
      expect(checkPlacement(expected, b, off, false, anchor)).toMatch(new RegExp(`${anchor.kind} anchor point`));
    }));
  });
  it('keeps the floor-and-centre behaviour and blocks approximate bounds', () => {
    const b = boundsOf([1, 2, 3], [3, 6, 7]);
    const p = anchorPlacement(b, { kind: 'floor' }, [0, 0, 0], null)!;
    const expected: ExpectedChanges = { ...NO_CHANGES, placement: { ...p, roots: [0] } };
    const copy = boundsOf([-1, 0, -2], [1, 4, 2]);
    expect(checkPlacement(expected, b, copy, false)).toBeNull();
    expect(checkPlacement(expected, b, copy, false, { kind: 'floor' })).toBeNull();
    expect(checkPlacement(expected, boundsOf([1, 2, 3], [3, 6, 7], true), copy, false, { kind: 'floor' })).toMatch(/approximate/);
  });
});
