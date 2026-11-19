import settings from '../settings.ts?raw';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { HARD_LIMITS, LIMIT_NAMES, formatLimit, limitValue } from './limits';
import { formatViolation, type Violation } from './violation';

describe('hard limits', () => {
  it('are deeply frozen and cannot be reassigned', () => {
    expect(Object.isFrozen(HARD_LIMITS)).toBe(true);
    for (const n of LIMIT_NAMES) expect(Object.isFrozen(HARD_LIMITS[n])).toBe(true);
    expect(() => { (HARD_LIMITS.maxFileBytes as { value: number }).value = 1; }).toThrow();
    expect(limitValue('maxFileBytes')).toBe(100 * 1024 * 1024);
  });
  it('are not reachable from the Budgets code', () => {
    expect(settings).not.toMatch(/safety\/limits/);
  });
  it('have 22 documented limits with rationale', () => {
    expect(LIMIT_NAMES).toHaveLength(22);
    for (const n of LIMIT_NAMES) expect(HARD_LIMITS[n].rationale.length).toBeGreaterThan(10);
  });
  it('the abandoned-parser cap is 1, which the single ParserSlot enforces structurally', () => {
    expect(limitValue('maxAbandonedParsers')).toBe(1);
  });
  it('rejection messages name the limit, value, maximum and separation from budgets', () => {
    fc.assert(fc.property(fc.constantFrom(...LIMIT_NAMES), fc.integer({ min: 0, max: 2 ** 40 }), (limit, value) => {
      const v: Violation = { kind: 'exceeds', limit, value, max: limitValue(limit), detail: 'Detail.' };
      const text = formatViolation(v);
      expect(text).toContain(limit);
      expect(text).toContain(formatLimit(limit, value));
      expect(text).toContain(formatLimit(limit));
      expect(text).toContain('separate from the Budgets');
    }));
  });
});