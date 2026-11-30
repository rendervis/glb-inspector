import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { composeTRS, multiply, transformPoint, type Mat4 } from '../analysis/mat4';
import type { Bounds } from '../analysis/types';
import { needsPlacement, placeRoot, placementOffset, placementRefusal, unitCandidates, type RootTransform } from './placement';

const num = (min: number, max: number) => fc.double({ min, max, noNaN: true, noDefaultInfinity: true });
const vec3 = (min: number, max: number) => fc.tuple(num(min, max), num(min, max), num(min, max));
const quat = fc.tuple(num(-1, 1), num(-1, 1), num(-1, 1), num(-1, 1)).map((q) => {
  const l = Math.hypot(...q);
  return (l < 1e-3 ? [0, 0, 0, 1] : q.map((v) => v / l)) as number[];
});
const scale3 = vec3(0.1, 4);
const trs = fc.record({ translation: vec3(-50, 50).map((v) => v as number[]), rotation: quat, scale: scale3.map((v) => v as number[]) });
const matrixNode = fc.tuple(vec3(-50, 50), quat, scale3).map(([t, q, s]) => ({ matrix: composeTRS(t, q, s) }));
const rootNode: fc.Arbitrary<RootTransform> = fc.oneof(trs, matrixNode);
const localOf = (n: RootTransform): Mat4 => (n.matrix ? n.matrix : composeTRS(n.translation ?? [0, 0, 0], n.rotation ?? [0, 0, 0, 1], n.scale ?? [1, 1, 1]));
const apply = (m: Mat4, p: number[]): number[] => {
  const o: [number, number, number] = [0, 0, 0];
  transformPoint(m, p[0]!, p[1]!, p[2]!, o);
  return o;
};

const boundsOf = (min: number[], max: number[]): Bounds => ({
  min: min as [number, number, number],
  max: max as [number, number, number],
  size: [max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!],
  approximate: false,
  units: 'm',
});

describe('placement math (Property 3)', () => {
  it('world points map to s*p + d after placeRoot, through a child hierarchy', () => {
    // **Validates: Requirements 8.3, 8.4**
    fc.assert(
      fc.property(rootNode, fc.array(fc.tuple(vec3(-5, 5), quat, scale3), { maxLength: 3 }), vec3(-20, 20), num(0.001, 1000), vec3(-100, 100), (root, kids, p, s, d) => {
        const placed = placeRoot(root, s, d);
        let before = localOf(root);
        let after = localOf(placed);
        for (const [t, q, sc] of kids) {
          const c = composeTRS(t, q, sc);
          before = multiply(before, c);
          after = multiply(after, c);
        }
        const a = apply(before, p);
        const b = apply(after, p);
        for (let i = 0; i < 3; i++) {
          const want = s * a[i]! + d[i]!;
          expect(Math.abs(b[i]! - want)).toBeLessThanOrEqual(1e-6 * Math.max(1, Math.abs(want)));
        }
      }),
    );
  });

  it('after placement the measured bounds rest on Y=0 and are centred', () => {
    // **Validates: Requirements 8.3, 8.4**
    fc.assert(
      fc.property(rootNode, vec3(-3, 3), vec3(0.01, 3), num(0.01, 100), (root, lo, ext, s) => {
        const hi = lo.map((v, i) => v + ext[i]!);
        const corners: number[][] = [];
        for (let m = 0; m < 8; m++) corners.push([m & 1 ? hi[0]! : lo[0], m & 2 ? hi[1]! : lo[1], m & 4 ? hi[2]! : lo[2]]);
        const worldBounds = (local: Mat4) => {
          const pts = corners.map((c) => apply(local, c));
          return boundsOf([0, 1, 2].map((i) => Math.min(...pts.map((p) => p[i]!))), [0, 1, 2].map((i) => Math.max(...pts.map((p) => p[i]!))));
        };
        const b = worldBounds(localOf(root));
        const placed = worldBounds(localOf(placeRoot(root, s, placementOffset(b, s))));
        expect(Math.abs(placed.min[1])).toBeLessThan(1e-6 * Math.max(1, s * 100));
        expect(Math.abs((placed.min[0] + placed.max[0]) / 2)).toBeLessThan(1e-6 * Math.max(1, s * 100));
        expect(Math.abs((placed.min[2] + placed.max[2]) / 2)).toBeLessThan(1e-6 * Math.max(1, s * 100));
      }),
    );
  });
});

describe('unitCandidates', () => {
  it('offers x0.01 with 1.8 m for a 180 cm sofa exported as 180 units', () => {
    const c = unitCandidates(boundsOf([0, 0, 0], [180, 80, 90]));
    const cm = c.find((x) => x.factor === 0.01)!;
    expect(cm.size[0]).toBeCloseTo(1.8, 9);
    expect(c.map((x) => x.factor)).toContain(0.0254);
    expect(c.map((x) => x.factor)).not.toContain(0.1);
  });
  it('offers an enlargement for a tiny model and nothing for a normal one', () => {
    expect(unitCandidates(boundsOf([0, 0, 0], [0.01, 0.005, 0.005])).map((x) => x.factor)).toEqual([10, 100]);
    expect(unitCandidates(boundsOf([0, 0, 0], [1, 1, 1]))).toEqual([]);
  });
});

describe('needsPlacement', () => {
  it('detects floor and centre offsets', () => {
    expect(needsPlacement(boundsOf([-1, 0, -1], [1, 1, 1]))).toEqual({ floor: false, centre: false });
    expect(needsPlacement(boundsOf([0, 0.5, -1], [2, 1, 1]))).toEqual({ floor: true, centre: true });
  });
});

describe('placementRefusal', () => {
  const base = { scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Top', children: [1] }, { name: 'Leaf' }] };
  it('accepts a plain scene', () => expect(placementRefusal(base)).toBeNull());
  it('refuses when there is no default scene', () => expect(placementRefusal({ nodes: [{}] })).not.toBeNull());
  it('refuses when an animation targets a root', () => {
    const msg = placementRefusal({ ...base, animations: [{ channels: [{ target: { node: 0, path: 'rotation' } }] }] });
    expect(msg).toContain('"Top"');
  });
  it('allows an animation on a child', () => {
    expect(placementRefusal({ ...base, animations: [{ channels: [{ target: { node: 1, path: 'rotation' } }] }] })).toBeNull();
  });
  it('refuses a skin with a joint outside the roots', () => {
    const json = { scenes: [{ nodes: [0] }], nodes: [{ children: [1] }, {}, {}], skins: [{ joints: [1, 2] }] };
    expect(placementRefusal(json)).not.toBeNull();
    expect(placementRefusal({ ...json, skins: [{ joints: [1] }] })).toBeNull();
  });
});
