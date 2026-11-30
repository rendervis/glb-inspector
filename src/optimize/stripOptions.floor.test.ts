import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { clampFloor, floorOptions, type ResizePreset } from './stripOptions';

const floorArb = fc.constantFrom<ResizePreset>('keep', 4096, 2048, 1024, 512);
const sideArb = fc.integer({ min: 1, max: 16384 });

describe('floorOptions', () => {
  it('lists only values within the limit, then keep', () => {
    expect(floorOptions(1024)).toEqual([1024, 512, 'keep']);
    expect(floorOptions(8192)).toEqual([4096, 2048, 1024, 512, 'keep']);
    expect(floorOptions(300)).toEqual(['keep']);
  });
  it('never offers a value above the limit and always ends with keep', () => {
    fc.assert(fc.property(sideArb, (side) => {
      const options = floorOptions(side);
      expect(options[options.length - 1]).toBe('keep');
      for (const o of options) if (o !== 'keep') expect(o).toBeLessThanOrEqual(side);
    }));
  });
});

describe('clampFloor', () => {
  it('corrects the contradictory pair downward and reports it', () => {
    expect(clampFloor(1024, 512)).toEqual({ floor: 512, changed: true });
    expect(clampFloor(4096, 300)).toEqual({ floor: 'keep', changed: true });
  });
  it('leaves a valid floor alone', () => {
    expect(clampFloor(512, 512)).toEqual({ floor: 512, changed: false });
    expect(clampFloor('keep', 256)).toEqual({ floor: 'keep', changed: false });
  });
  it('is idempotent, offered, and never above the limit', () => {
    fc.assert(fc.property(floorArb, sideArb, (stored, side) => {
      const once = clampFloor(stored, side);
      expect(clampFloor(once.floor, side)).toEqual({ floor: once.floor, changed: false });
      expect(floorOptions(side)).toContain(once.floor);
      if (once.floor !== 'keep') expect(once.floor).toBeLessThanOrEqual(side);
      expect(once.changed).toBe(once.floor !== stored);
    }));
  });
});
