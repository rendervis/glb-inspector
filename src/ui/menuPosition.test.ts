import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { placeMenu, type Rect } from './menuPosition';

const vp = { width: 1000, height: 700 };

describe('placeMenu', () => {
  it('right-aligns under the trigger when there is room', () => {
    const trigger: Rect = { left: 800, top: 10, width: 100, height: 30 };
    const p = placeMenu(trigger, { width: 320, height: 200 }, vp);
    expect(p.left).toBe(580);
    expect(p.top).toBe(46);
    expect(p.maxHeight).toBeGreaterThanOrEqual(200);
  });

  it('shifts right when right-aligning would pass the left edge', () => {
    const p = placeMenu({ left: 10, top: 10, width: 60, height: 30 }, { width: 320, height: 200 }, { width: 390, height: 700 });
    expect(p.left).toBe(8);
  });

  it('shrinks maxWidth when the panel is wider than the viewport', () => {
    const p = placeMenu({ left: 0, top: 0, width: 50, height: 30 }, { width: 500, height: 100 }, { width: 320, height: 480 });
    expect(p.maxWidth).toBe(304);
    expect(p.left).toBe(8);
  });

  it('caps maxHeight so a tall panel scrolls inside', () => {
    const p = placeMenu({ left: 800, top: 10, width: 100, height: 30 }, { width: 320, height: 2000 }, vp);
    expect(p.top + p.maxHeight).toBeLessThanOrEqual(vp.height - 8);
    expect(p.maxHeight).toBeLessThan(2000);
  });

  it('flips above the trigger when there is more room there', () => {
    const p = placeMenu({ left: 800, top: 600, width: 100, height: 30 }, { width: 320, height: 300 }, vp);
    expect(p.top + 300).toBeLessThanOrEqual(600);
    expect(p.top).toBeGreaterThanOrEqual(8);
  });
});

describe('placeMenu property', () => {
  it('keeps the placed rectangle inside the viewport and maxHeight within the space (Requirements 1.4, 1.5)', () => {
    const size = fc.integer({ min: 0, max: 3000 });
    fc.assert(
      fc.property(
        fc.integer({ min: 320, max: 1920 }),
        fc.integer({ min: 480, max: 1080 }),
        fc.integer({ min: 0, max: 1920 }),
        fc.integer({ min: 0, max: 1080 }),
        fc.integer({ min: 1, max: 300 }),
        fc.integer({ min: 1, max: 100 }),
        size,
        size,
        (w, h, tl, tt, tw, th, pw, ph) => {
          const m = 8;
          const p = placeMenu({ left: tl, top: tt, width: tw, height: th }, { width: pw, height: ph }, { width: w, height: h }, m);
          const width = Math.min(pw, p.maxWidth);
          const height = Math.min(ph, p.maxHeight);
          expect(p.left).toBeGreaterThanOrEqual(m);
          expect(p.left + width).toBeLessThanOrEqual(w - m);
          expect(p.top).toBeGreaterThanOrEqual(m);
          expect(p.top + height).toBeLessThanOrEqual(h - m);
          expect(p.maxHeight).toBeLessThanOrEqual(h - 2 * m);
          expect(p.maxWidth).toBeLessThanOrEqual(w - 2 * m);
        },
      ),
    );
  });
});
