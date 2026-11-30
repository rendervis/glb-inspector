import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { alphaUnused, alphaUsesOf, candidatePlan, chooseCandidate, measure, rolesOf, type Candidate, type RGBA, type Role } from './reencode';

const ROLES: Role[] = ['color', 'normal', 'orm'];

function img(width: number, height: number, fill: (i: number, c: number) => number): RGBA {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) for (let c = 0; c < 4; c++) data[i * 4 + c] = fill(i, c);
  return { width, height, data };
}
const copy = (a: RGBA, edit: (d: Uint8ClampedArray) => void): RGBA => { const d = new Uint8ClampedArray(a.data); edit(d); return { ...a, data: d }; };

const arbImage = fc.integer({ min: 1, max: 8 }).chain((w) => fc.integer({ min: 1, max: 8 }).chain((h) =>
  fc.uint8Array({ minLength: w * h * 4, maxLength: w * h * 4 }).map((b): RGBA => ({ width: w, height: h, data: new Uint8ClampedArray(b) }))));

describe('measure (Property 5: tolerances)', () => {
  it('identical images pass every role with zero error', () => {
    fc.assert(fc.property(arbImage, (im) => {
      const r = measure(im, im, ROLES, [{ mode: 'MASK', cutoff: 0.5 }, { mode: 'BLEND', cutoff: 0.5 }]);
      expect(r.ok).toBe(true);
      expect(r.meanError).toBe(0);
      expect(r.p99Error).toBe(0);
      expect(r.meanAngleDeg).toBe(0);
      expect(r.p99AngleDeg).toBe(0);
    }));
  });

  it('small noise of ±1 passes color and orm', () => {
    fc.assert(fc.property(arbImage, fc.array(fc.constantFrom(-1, 0, 1), { minLength: 256, maxLength: 256 }), (im, noise) => {
      const cand = copy(im, (d) => { for (let i = 0; i < d.length; i++) if (i % 4 !== 3) d[i] = d[i]! + noise[i % 256]!; });
      expect(measure(im, cand, 'color').ok).toBe(true);
      expect(measure(im, cand, 'orm').ok).toBe(true);
    }));
  });

  it('a uniform +5 shift fails color on the mean', () => {
    const src = img(8, 8, (_i, c) => (c === 3 ? 255 : 100));
    const cand = copy(src, (d) => { for (let i = 0; i < d.length; i += 4) { d[i] = 105; d[i + 1] = 105; d[i + 2] = 105; } });
    const r = measure(src, cand, 'color');
    expect(r.ok).toBe(false);
    expect(r.meanError).toBe(5);
    expect(r.reason).toMatch(/mean error/);
  });

  it('a few large color errors pass the mean but fail the 99th percentile', () => {
    const src = img(10, 10, (_i, c) => (c === 3 ? 255 : 100));
    const cand = copy(src, (d) => { for (let p = 0; p < 5; p++) d[p * 4] = 160; }); // 5% of pixels off by 60
    const r = measure(src, cand, 'color');
    expect(r.meanError).toBeLessThanOrEqual(3);
    expect(r.p99Error).toBe(60);
    expect(r.ok).toBe(false);
  });

  it('orm is stricter than color', () => {
    const src = img(8, 8, (_i, c) => (c === 3 ? 255 : 100));
    const cand = copy(src, (d) => { for (let i = 0; i < d.length; i += 4) d[i + 1] = 103; }); // +3 on G
    expect(measure(src, cand, 'color').ok).toBe(true);
    expect(measure(src, cand, 'orm').ok).toBe(false);
    expect(measure(src, cand, ['color', 'orm']).ok).toBe(false);
  });

  it('refuses different dimensions', () => {
    expect(measure(img(2, 2, () => 0), img(2, 3, () => 0), 'color').ok).toBe(false);
  });

  it('refuses a normal map whose small channel changes pass the color metric but rotate normals past 4°', () => {
    // Near-flat normals (128,128,255). On 2% of pixels, R and G move by +8: per-channel error is small, the angle is not.
    const src = img(10, 10, (_i, c) => (c === 0 || c === 1 ? 128 : 255));
    const cand = copy(src, (d) => { for (let p = 0; p < 2; p++) { d[p * 4] = 136; d[p * 4 + 1] = 136; } });
    const asColor = measure(src, cand, 'color');
    expect(asColor.ok).toBe(true);
    const asNormal = measure(src, cand, 'normal');
    expect(asNormal.p99AngleDeg!).toBeGreaterThan(4);
    expect(asNormal.ok).toBe(false);
    expect(measure(src, cand, ['color', 'normal']).ok).toBe(false);
    // Numerical check of the angle at one pixel: about 5.4°.
    const x = (136 / 255) * 2 - 1, z = 1;
    const x0 = (128 / 255) * 2 - 1;
    const deg = (a: number) => (a * 180) / Math.PI;
    const angle = deg(Math.acos((x * x0 * 2 + 1) / (Math.hypot(x, x, 1) * Math.hypot(x0, x0, 1)))) ;
    expect(angle).toBeGreaterThan(5);
    expect(z).toBe(1);
  });

  it('a tiny normal change passes', () => {
    const src = img(8, 8, (_i, c) => (c === 0 || c === 1 ? 128 : 255));
    const cand = copy(src, (d) => { for (let i = 0; i < d.length; i += 4) d[i] = 129; });
    expect(measure(src, cand, 'normal').ok).toBe(true);
  });

  it('counts MASK flips around the cutoff', () => {
    const src = img(100, 10, (_i, c) => (c === 3 ? 127 : 10)); // all just below 0.5 * 255 = 127.5
    const flipFew = copy(src, (d) => { d[3] = 128; }); // 1 of 1000 pixels flips: 99.9% agreement
    const flipMore = copy(src, (d) => { d[3] = 128; d[7] = 128; });
    const mask = { mode: 'MASK' as const, cutoff: 0.5 };
    expect(measure(src, flipFew, 'color', mask).ok).toBe(true);
    expect(measure(src, flipMore, 'color', mask).ok).toBe(false);
    expect(measure(src, flipMore, 'color', mask).maskAgreement).toBeCloseTo(0.998, 5);
    // A change far from the cutoff does not count.
    expect(measure(src, copy(src, (d) => { for (let i = 3; i < d.length; i += 4) d[i] = 0; }), 'color', mask).ok).toBe(true);
  });

  it('BLEND needs an alpha mean error of at most 2', () => {
    const src = img(4, 4, (_i, c) => (c === 3 ? 100 : 50));
    const blend = { mode: 'BLEND' as const, cutoff: 0.5 };
    expect(measure(src, copy(src, (d) => { for (let i = 3; i < d.length; i += 4) d[i] = 102; }), 'color', blend).ok).toBe(true);
    expect(measure(src, copy(src, (d) => { for (let i = 3; i < d.length; i += 4) d[i] = 103; }), 'color', blend).ok).toBe(false);
  });
});

describe('chooseCandidate (Property 5: only smaller and within tolerance)', () => {
  const ok = { ok: true, meanError: 0, p99Error: 0 };
  const bad = { ok: false, meanError: 9, p99Error: 90, reason: 'too far' };
  const arbCand = fc.record({ mimeType: fc.constantFrom('image/jpeg', 'image/webp'), bytes: fc.integer({ min: 1, max: 1000 }), measured: fc.constantFrom(ok, bad) });

  it('never picks a candidate that is not smaller or that fails, and picks the smallest passing one', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1000 }), fc.array(arbCand, { maxLength: 8 }), (current, cands) => {
      const choice = chooseCandidate(current, cands);
      const eligible = cands.filter((c) => c.measured.ok && c.bytes < current);
      if (!eligible.length) {
        expect(choice.chosen).toBeNull();
        expect(choice.reason).toMatch(/no smaller encoding within tolerance/);
      } else {
        expect(choice.chosen!.measured.ok).toBe(true);
        expect(choice.chosen!.bytes).toBeLessThan(current);
        expect(choice.chosen!.bytes).toBe(Math.min(...eligible.map((c) => c.bytes)));
      }
    }));
  });

  it('keeps the current bytes when the only smaller candidate fails, and says why', () => {
    const c: Candidate[] = [{ mimeType: 'image/jpeg', bytes: 10, measured: bad }, { mimeType: 'image/webp', bytes: 500, measured: ok }];
    const r = chooseCandidate(100, c);
    expect(r.chosen).toBeNull();
    expect(r.reason).toContain('too far');
  });
});

describe('candidatePlan', () => {
  it('offers JPEG only without alpha, and WebP only when allowed', () => {
    expect(candidatePlan(['image/png', 'image/jpeg'], true).map((c) => `${c.mimeType}:${c.quality}`))
      .toEqual(['image/jpeg:0.92', 'image/jpeg:0.85', 'image/jpeg:0.78', 'image/jpeg:0.7']);
    expect(candidatePlan(['image/png', 'image/jpeg'], false)).toEqual([]);
    const both = candidatePlan(['image/png', 'image/jpeg', 'image/webp'], false);
    expect(both.map((c) => c.quality)).toEqual([0.92, 0.85, 0.78, 0.7, 'lossless']);
    expect(both.every((c) => c.mimeType === 'image/webp')).toBe(true);
    expect(candidatePlan(['image/png'], true)).toEqual([]);
  });
});

describe('alphaUnused', () => {
  it('is true only when every alpha is 255', () => {
    expect(alphaUnused(img(2, 2, () => 255))).toBe(true);
    expect(alphaUnused(img(2, 2, (i, c) => (c === 3 && i === 3 ? 254 : 255)))).toBe(false);
  });
});

describe('rolesOf', () => {
  const json = {
    images: [{}, {}, {}, {}],
    textures: [{ source: 0 }, { source: 1 }, { extensions: { EXT_texture_webp: { source: 2 } } }, { source: 3 }],
    materials: [
      { pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 0 }, alphaMode: 'MASK', alphaCutoff: 0.3 },
      { pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 1 } }, occlusionTexture: { index: 1 }, alphaMode: 'BLEND' },
      { emissiveTexture: { index: 2 }, extensions: { KHR_materials_clearcoat: { clearcoatNormalTexture: { index: 3 } }, KHR_materials_sheen: { sheenColorTexture: { index: 2 }, sheenRoughnessTexture: { index: 1 } }, KHR_materials_future: { oddTexture: { index: 3 } } } },
    ],
  };

  it('collects every role of an image shared by several slots', () => {
    expect([...rolesOf(json, 0)].sort()).toEqual(['color', 'normal']);
    expect([...rolesOf(json, 1)].sort()).toEqual(['orm']);
    expect([...rolesOf(json, 2)].sort()).toEqual(['color']);
    expect([...rolesOf(json, 3)].sort()).toEqual(['normal', 'orm']); // unknown slot defaults to the exact orm style
  });

  it('reports alpha uses of base colour', () => {
    expect(alphaUsesOf(json, 0)).toEqual([{ mode: 'MASK', cutoff: 0.3 }, { mode: 'BLEND', cutoff: 0.5 }]);
    expect(alphaUsesOf(json, 1)).toEqual([]);
  });

  it('returns no roles for an unused image or malformed JSON', () => {
    expect(rolesOf(json, 9).size).toBe(0);
    expect(rolesOf({ materials: [null, 3], textures: 'x' }, 0).size).toBe(0);
  });
});
