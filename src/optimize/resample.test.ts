import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fitDimensions, resampleRgba } from './resample';

const arbPixels = (w: number, h: number) => fc.uint8Array({ minLength: w * h * 4, maxLength: w * h * 4 }).map((a) => new Uint8ClampedArray(a));

describe('fitDimensions', () => {
  it('never upscales, makes the longer side exactly the maximum, keeps the aspect ratio and returns integers >= 1 (property)', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 9000 }), fc.integer({ min: 1, max: 9000 }), fc.integer({ min: 1, max: 12000 }), (w, h, max) => {
      const f = fitDimensions(w, h, max);
      expect(Number.isInteger(f.width) && Number.isInteger(f.height)).toBe(true);
      expect(f.width).toBeGreaterThanOrEqual(1);
      expect(f.height).toBeGreaterThanOrEqual(1);
      expect(f.width).toBeLessThanOrEqual(w);
      expect(f.height).toBeLessThanOrEqual(h);
      if (max >= Math.max(w, h)) {
        expect(f).toEqual({ width: w, height: h, changed: false });
      } else {
        expect(f.changed).toBe(true);
        expect(Math.max(f.width, f.height)).toBe(max);
        // aspect ratio within one pixel of rounding on the shorter side
        const exact = (Math.min(w, h) * max) / Math.max(w, h);
        expect(Math.abs(Math.min(f.width, f.height) - Math.max(1, exact))).toBeLessThanOrEqual(0.5 + 1e-9);
      }
    }));
  });
  it('treats invalid maximums as "no change"', () => {
    for (const bad of [0, -5, Number.NaN, Infinity]) expect(fitDimensions(100, 50, bad).changed).toBe(false);
  });
  it('known sizes', () => {
    expect(fitDimensions(4096, 2048, 1024)).toEqual({ width: 1024, height: 512, changed: true });
    expect(fitDimensions(1000, 3, 10)).toEqual({ width: 10, height: 1, changed: true });
    expect(fitDimensions(512, 512, 512).changed).toBe(false);
  });
});

describe('resampleRgba', () => {
  it('every output channel lies between the source minimum and maximum, in both modes (property)', () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 12 }), fc.integer({ min: 2, max: 12 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 12 }), fc.constantFrom('color' as const, 'data' as const), fc.infiniteStream(fc.integer({ min: 0, max: 255 })), (sw, sh, dwRaw, dhRaw, mode, stream) => {
      const dw = Math.min(dwRaw, sw), dh = Math.min(dhRaw, sh);
      const it = stream[Symbol.iterator]();
      const src = new Uint8ClampedArray(sw * sh * 4).map(() => it.next().value as number);
      const out = resampleRgba(src, sw, sh, dw, dh, mode);
      expect(out.length).toBe(dw * dh * 4);
      for (let k = 0; k < 4; k++) {
        let lo = 255, hi = 0;
        for (let i = k; i < src.length; i += 4) { lo = Math.min(lo, src[i]!); hi = Math.max(hi, src[i]!); }
        for (let i = k; i < out.length; i += 4) { expect(out[i]!).toBeGreaterThanOrEqual(lo); expect(out[i]!).toBeLessThanOrEqual(hi); }
      }
    }), { numRuns: 120 });
  });
  it('a constant image stays exactly constant', () => {
    fc.assert(fc.property(arbPixels(1, 1), fc.integer({ min: 2, max: 9 }), fc.integer({ min: 2, max: 9 }), (px, sw, sh) => {
      const src = new Uint8ClampedArray(sw * sh * 4);
      for (let i = 0; i < src.length; i += 4) src.set(px, i);
      for (const mode of ['color', 'data'] as const) {
        const out = resampleRgba(src, sw, sh, 1, 1, mode);
        if (mode === 'data' || px[3] > 0) expect(Array.from(out)).toEqual(Array.from(px));
      }
    }));
  });
  it('data mode averages the four channels independently with equal weights (no premultiplication, no weighting)', () => {
    const src = Uint8ClampedArray.of(0, 100, 200, 0, 100, 0, 100, 255, 200, 50, 0, 255, 100, 150, 100, 0);
    expect(Array.from(resampleRgba(src, 2, 2, 1, 1, 'data'))).toEqual([100, 75, 100, 128]);
  });
  it('colour mode weights RGB by alpha so transparent pixels do not darken the colour', () => {
    const src = Uint8ClampedArray.of(255, 0, 0, 255, 0, 255, 0, 0); // opaque red next to a fully transparent green
    const out = resampleRgba(src, 2, 1, 1, 1, 'color');
    expect(Array.from(out)).toEqual([255, 0, 0, 128]);
  });
  it('closed form: a 256 x 128 alpha ramp halves exactly (alpha stays exact)', () => {
    const w = 256, h = 128;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) src.set([10, 20, 30, x], (y * w + x) * 4);
    const out = resampleRgba(src, w, h, 128, 64, 'data');
    for (let x = 0; x < 128; x++) expect(out[x * 4 + 3]).toBe(Math.round((2 * x + 2 * x + 1) / 2));
  });
  it('refuses upscaling and mismatched pixel data', () => {
    expect(() => resampleRgba(new Uint8ClampedArray(16), 2, 2, 4, 4, 'data')).toThrow('Upscaling');
    expect(() => resampleRgba(new Uint8ClampedArray(15), 2, 2, 1, 1, 'data')).toThrow('does not match');
  });
  it('is deterministic', () => {
    const src = new Uint8ClampedArray(8 * 8 * 4).map((_, i) => (i * 37) & 255);
    expect(Array.from(resampleRgba(src, 8, 8, 3, 5, 'color'))).toEqual(Array.from(resampleRgba(src, 8, 8, 3, 5, 'color')));
  });
});