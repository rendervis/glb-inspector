import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { loadMeshopt } from "../codecs/meshopt";
import { simplifyPrimitive, simplifyToDeviation, type MeshoptSimplifierLike } from "./simplify";

let simp: MeshoptSimplifierLike;
beforeAll(async () => {
  simp = (await loadMeshopt()).MeshoptSimplifier as unknown as MeshoptSimplifierLike;
});

function grid(n: number, size = 1) {
  const positions = new Float32Array((n + 1) * (n + 1) * 3);
  for (let y = 0; y <= n; y++)
    for (let x = 0; x <= n; x++) {
      const v = (y * (n + 1) + x) * 3;
      positions[v] = (x / n) * size;
      positions[v + 2] = (y / n) * size;
    }
  const idx: number[] = [];
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const a = y * (n + 1) + x;
      idx.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
    }
  return { positions, indices: new Uint32Array(idx) };
}

function sphere(radius: number, seg: number) {
  const rings = seg;
  const pos: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const th = (r / rings) * Math.PI;
    for (let s = 0; s <= seg * 2; s++) {
      const ph = (s / (seg * 2)) * Math.PI * 2;
      pos.push(radius * Math.sin(th) * Math.cos(ph), radius * Math.cos(th), radius * Math.sin(th) * Math.sin(ph));
    }
  }
  const w = seg * 2 + 1;
  const idx: number[] = [];
  for (let r = 0; r < rings; r++)
    for (let s = 0; s < seg * 2; s++) {
      const a = r * w + s;
      idx.push(a, a + w, a + 1, a + 1, a + w, a + w + 1);
    }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

describe("simplifyPrimitive", () => {
  it("collapses a dense flat grid to very few triangles with ~0 deviation", () => {
    const g = grid(200);
    const r = simplifyToDeviation({ ...g, worldScale: 1 }, 0.001, simp);
    expect(r.fromTriangles).toBe(80000);
    // The search floor is ratio 0.05 (4000 triangles), reached within the 6 steps to about 0.066.
    expect(r.ratio).toBeLessThan(0.07);
    expect(r.deviationM.max).toBeLessThan(1e-4);
    const few = simplifyPrimitive({ ...g, worldScale: 1 }, 0.001, simp);
    // LockBorder keeps the 800 border vertices, which bounds how far a flat grid can go.
    expect(few.triangles).toBeLessThan(1000);
  });

  it("is deterministic", () => {
    const g = sphere(0.5, 40);
    const a = simplifyToDeviation({ ...g, worldScale: 1 }, 0.001, simp);
    const b = simplifyToDeviation({ ...g, worldScale: 1 }, 0.001, simp);
    expect(Array.from(a.indices)).toEqual(Array.from(b.indices));
    expect(a.ratio).toBe(b.ratio);
  });

  it("returns the input when the ratio is 1", () => {
    const g = grid(4);
    const r = simplifyPrimitive({ ...g, worldScale: 1 }, 1, simp);
    expect(r.indices).toBe(g.indices);
  });

  it("keeps the outline of an open plane", () => {
    const g = grid(60, 2);
    const r = simplifyPrimitive({ ...g, worldScale: 1 }, 0.05, simp);
    expect(r.triangles).toBeLessThan(7200);
    const used = new Set(r.indices);
    const n = 60;
    for (const [x, y] of [[0, 0], [n, 0], [0, n], [n, n]] as const) {
      expect(used.has(y * (n + 1) + x)).toBe(true);
    }
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const i of used) {
      minX = Math.min(minX, g.positions[i * 3]!);
      maxX = Math.max(maxX, g.positions[i * 3]!);
      minZ = Math.min(minZ, g.positions[i * 3 + 2]!);
      maxZ = Math.max(maxZ, g.positions[i * 3 + 2]!);
    }
    expect([minX, maxX, minZ, maxZ]).toEqual([0, 2, 0, 2]);
  });

  it("keeps UV seams: no triangle crosses between the two sides", () => {
    const n = 40;
    const k = 20;
    const base = grid(n);
    // Left side uses the original vertices; right side gets its own copies of columns x >= k.
    const w = n + 1;
    const rightId = new Map<number, number>();
    const pos: number[] = Array.from(base.positions);
    const uv: number[] = [];
    for (let v = 0; v < w * w; v++) uv.push((v % w) / n, Math.floor(v / w) / n);
    for (let y = 0; y <= n; y++)
      for (let x = k; x <= n; x++) {
        const v = y * w + x;
        rightId.set(v, pos.length / 3);
        pos.push(base.positions[v * 3]!, 0, base.positions[v * 3 + 2]!);
        uv.push(x / n + 0.5, y / n);
      }
    const idx: number[] = [];
    for (let i = 0; i < base.indices.length; i += 3) {
      const t = [base.indices[i]!, base.indices[i + 1]!, base.indices[i + 2]!];
      const right = t.every((v) => v % w >= k) && t.some((v) => v % w > k);
      idx.push(...(right ? t.map((v) => rightId.get(v)!) : t));
    }
    const positions = new Float32Array(pos);
    const isRight = (v: number) => v >= w * w;
    const r = simplifyPrimitive(
      { positions, indices: new Uint32Array(idx), uvs: [new Float32Array(uv)], worldScale: 1 }, 0.05, simp,
    );
    expect(r.triangles).toBeLessThan(idx.length / 3 * 0.7);
    for (let i = 0; i < r.indices.length; i += 3) {
      const sides = [0, 1, 2].map((j) => {
        const v = r.indices[i + j]!;
        return isRight(v) ? "R" : positions[v * 3]! > k / n + 1e-6 ? "R" : "L";
      });
      // A triangle may touch the seam line from either side but never mixes right-copy ids with strictly-left vertices.
      const strictLeft = [0, 1, 2].some((j) => !isRight(r.indices[i + j]!) && positions[r.indices[i + j]! * 3]! < k / n - 1e-6);
      const anyRightCopy = [0, 1, 2].some((j) => isRight(r.indices[i + j]!));
      expect(strictLeft && anyRightCopy).toBe(false);
      void sides;
    }
    // Both copies of the seam line are still referenced.
    const used = new Set(r.indices);
    const seamRight = [...used].filter((v) => isRight(v) && Math.abs(positions[v * 3]! - k / n) < 1e-6);
    const seamLeft = [...used].filter((v) => !isRight(v) && Math.abs(positions[v * 3]! - k / n) < 1e-6);
    expect(seamRight.length).toBeGreaterThanOrEqual(2);
    expect(seamLeft.length).toBeGreaterThanOrEqual(2);
  });
});

describe("simplifyToDeviation", () => {
  it("reduces a dense sphere within 1 mm (measured)", () => {
    const g = sphere(0.5, 100);
    expect(g.indices.length / 3).toBeGreaterThan(39000);
    const r = simplifyToDeviation({ ...g, worldScale: 1 }, 0.001, simp);
    expect(r.triangles).toBeLessThan(r.fromTriangles);
    expect(r.deviationM.max).toBeLessThanOrEqual(0.001);
  });

  it("simplifies less at world scale 100 under the same mm limit", () => {
    const g = sphere(0.5, 40);
    const small = simplifyToDeviation({ ...g, worldScale: 1 }, 0.001, simp);
    const big = simplifyToDeviation({ ...g, worldScale: 100 }, 0.001, simp);
    expect(big.triangles).toBeGreaterThan(small.triangles);
  });

  // **Validates: Requirements 9.1, 9.3, 9.4**
  it("Property 4: measured deviation never exceeds the limit", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.1, max: 2, noNaN: true }),
        fc.integer({ min: 20, max: 40 }),
        fc.double({ min: 0.0005, max: 0.01, noNaN: true }),
        (radius, seg, limit) => {
          const g = sphere(radius, seg);
          const r = simplifyToDeviation({ ...g, worldScale: 1 }, limit, simp);
          expect(r.deviationM.max).toBeLessThanOrEqual(limit);
          expect(r.triangles).toBeLessThanOrEqual(r.fromTriangles);
        },
      ),
      { numRuns: 10 },
    );
  });
});
