import { describe, expect, it } from 'vitest';
import {
  nearestDistances,
  prepareDeviationSurface,
  sampleSurface,
  shapeDeviation,
  type DeviationSurface,
} from './shapeDeviation';

/** Grid plane in XY at height z, spanning [0,size]², n×n quads. */
function plane(n: number, size = 1, z = 0, x0 = 0): DeviationSurface {
  const positions = new Float32Array((n + 1) * (n + 1) * 3);
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const o = (j * (n + 1) + i) * 3;
      positions[o] = x0 + (i / n) * size;
      positions[o + 1] = (j / n) * size;
      positions[o + 2] = z;
    }
  }
  const indices = new Uint32Array(n * n * 6);
  let k = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      indices.set([a, b, d, a, d, c], k);
      k += 6;
    }
  }
  return { positions, indices };
}

function cube(half: number): DeviationSurface {
  const v: number[] = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) v.push(x * half, y * half, z * half);
  const indices = new Uint16Array([
    0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3,
  ]);
  return { positions: new Float32Array(v), indices };
}

function sphere(seg: number, radius: number): DeviationSurface {
  const pos: number[] = [];
  for (let i = 0; i <= seg; i++) {
    const th = (i / seg) * Math.PI;
    for (let j = 0; j < seg * 2; j++) {
      const ph = (j / (seg * 2)) * Math.PI * 2;
      pos.push(radius * Math.sin(th) * Math.cos(ph), radius * Math.cos(th), radius * Math.sin(th) * Math.sin(ph));
    }
  }
  const idx: number[] = [];
  const w = seg * 2;
  for (let i = 0; i < seg; i++) {
    for (let j = 0; j < w; j++) {
      const a = i * w + j, b = i * w + ((j + 1) % w), c = (i + 1) * w + j, d = (i + 1) * w + ((j + 1) % w);
      idx.push(a, c, b, b, c, d);
    }
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

describe('shapeDeviation', () => {
  it('is ~0 for identical meshes', () => {
    const r = shapeDeviation(plane(8), plane(8));
    expect(r.maxM).toBeLessThanOrEqual(1e-6);
    expect(r.samplesA).toBe(Math.min(20000, 4 * 128));
  });

  it('measures a plane shifted along its normal', () => {
    const r = shapeDeviation(plane(6), plane(6, 1, 0.003));
    expect(r.maxM).toBeGreaterThan(0.003 - 1e-6);
    expect(r.maxM).toBeLessThan(0.003 + 1e-6);
    expect(r.meanM).toBeCloseTo(0.003, 6);
  });

  it('catches missing area in both directions', () => {
    const full = plane(4);
    const half = plane(4, 0.5);
    const r = shapeDeviation(full, half);
    // farthest point of the unit square from the half square is the corner (1,1): dist = sqrt(0.5²+0.5²)
    expect(r.maxM).toBeGreaterThan(0.6);
    expect(r.maxM).toBeLessThanOrEqual(Math.SQRT1_2 + 1e-6);
    // one direction only (half -> full) would be ~0
    const oneWay = nearestDistances(sampleSurface(half, 2000, 3), full);
    expect(Math.max(...oneWay)).toBeLessThanOrEqual(1e-6);
  });

  it('measures a cube against a slightly scaled cube', () => {
    const r = shapeDeviation(cube(0.5), cube(0.505));
    expect(r.maxM).toBeGreaterThan(0.004);
    // face offset is 0.005; samples near edges and corners are farther, up to sqrt(3) × 0.005
    expect(r.maxM).toBeLessThanOrEqual(Math.sqrt(3) * 0.005 + 1e-6);
  });

  it('is ~0 for the same plane with a different triangulation', () => {
    const r = shapeDeviation(plane(40), plane(3));
    expect(r.maxM).toBeLessThanOrEqual(1e-6);
  });

  it('gives a small bounded value for a coarser sphere', () => {
    const r = shapeDeviation(sphere(32, 1), sphere(8, 1));
    expect(r.maxM).toBeGreaterThan(0);
    // chord sagitta of the coarse sphere is about 1 - cos(pi/16) ≈ 0.02, plus the edge diagonal
    expect(r.maxM).toBeLessThan(0.08);
  });

  it('ignores degenerate triangles', () => {
    const base = plane(2);
    const positions = new Float32Array([...base.positions, 5, 5, 5]);
    const extra = positions.length / 3 - 1;
    const indices = new Uint32Array([...base.indices!, extra, extra, extra]);
    const r = shapeDeviation({ positions, indices }, base);
    expect(r.maxM).toBeLessThanOrEqual(1e-6);
    const degenerate = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]), indices: null };
    expect(sampleSurface(degenerate, 10, 1).length).toBe(0);
  });

  it('is deterministic for a seed', () => {
    const a = sphere(12, 1), b = sphere(6, 1);
    expect(shapeDeviation(a, b, { samples: 500 })).toEqual(shapeDeviation(a, b, { samples: 500 }));
    expect(Array.from(sampleSurface(a, 20, 7))).toEqual(Array.from(sampleSurface(a, 20, 7)));
  });

  it('matches brute force on nearest distances', () => {
    const s = sphere(10, 1);
    const pts = sampleSurface(plane(2, 3, 0.2, -1), 200, 5);
    const fast = nearestDistances(pts, s);
    // brute force through a one-triangle-at-a-time comparison
    const n = s.indices!.length / 3;
    for (let q = 0; q < 20; q++) {
      let best = Infinity;
      for (let t = 0; t < n; t++) {
        const tri: DeviationSurface = {
          positions: s.positions,
          indices: s.indices!.subarray(t * 3, t * 3 + 3),
        };
        const d = nearestDistances(pts.subarray(q * 3, q * 3 + 3), tri)[0]!;
        if (d < best) best = d;
      }
      expect(fast[q]).toBeCloseTo(best, 9);
    }
  });

  it('compares two 100k-triangle grids quickly', () => {
    const a = plane(224, 1, 0), b = plane(224, 1, 0.001);
    const t0 = performance.now();
    const r = shapeDeviation(a, b);
    const ms = performance.now() - t0;
    console.log(`shapeDeviation 100k tris: ${ms.toFixed(0)} ms`);
    expect(r.maxM).toBeLessThan(0.001 + 1e-6);
    expect(ms).toBeLessThan(5000);
  });
});

describe('prepared original surface', () => {
  it('gives exactly the same deviation as the unprepared call, for several simplified surfaces', () => {
    const a = plane(40);
    const prepared = prepareDeviationSurface(a);
    for (const b of [plane(10, 1, 0.002), plane(5, 1, -0.01), cube(0.4)]) {
      expect(shapeDeviation(a, b, {}, prepared)).toEqual(shapeDeviation(a, b));
    }
  });
  it('is ignored when the options differ from the preparation', () => {
    const a = plane(20);
    const prepared = prepareDeviationSurface(a, { seed: 7 });
    expect(shapeDeviation(a, plane(4, 1, 0.003), {}, prepared)).toEqual(shapeDeviation(a, plane(4, 1, 0.003)));
  });
});