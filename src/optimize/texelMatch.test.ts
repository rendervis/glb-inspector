import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TARGET_DENSITY_PX_M, axisWorldPerUv, scaleForTargetDensity, groupTargetDensity, triangleUvJacobian,
} from './texelMatch';
import { repeatSizeOf, IDENTITY_UV } from './uvEdit';

type V3 = [number, number, number];
type Tri = { a: V3; b: V3; c: V3; uva: [number, number]; uvb: [number, number]; uvc: [number, number] };

/** A rectangle spanned by world vectors `eu` (UV u direction) and `ev` (UV v direction) from `o`; UVs run 0..1 on both axes. */
function quad(o: V3, eu: V3, ev: V3, swapUv = false): Tri[] {
  const add = (p: V3, q: V3): V3 => [p[0] + q[0], p[1] + q[1], p[2] + q[2]];
  const p00 = o, p10 = add(o, eu), p01 = add(o, ev), p11 = add(add(o, eu), ev);
  const uv = (u: number, v: number): [number, number] => (swapUv ? [v, u] : [u, v]);
  return [
    { a: p00, b: p10, c: p11, uva: uv(0, 0), uvb: uv(1, 0), uvc: uv(1, 1) },
    { a: p00, b: p11, c: p01, uva: uv(0, 0), uvb: uv(1, 1), uvc: uv(0, 1) },
  ];
}

const near = (x: number, y: number) => expect(x).toBeCloseTo(y, 6);

describe('triangleUvJacobian', () => {
  it('returns the world derivatives per UV unit for a 2 x 1 m triangle', () => {
    const j = triangleUvJacobian([0, 0, 0], [2, 0, 0], [2, 1, 0], [0, 0], [1, 0], [1, 1]);
    expect(j).not.toBeNull();
    [0, 1, 2].forEach((i) => { near(j!.du[i], [2, 0, 0][i]); near(j!.dv[i], [0, 1, 0][i]); });
  });

  it('returns null for a triangle with zero UV area', () => {
    expect(triangleUvJacobian([0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0], [1, 1], [2, 2])).toBeNull();
    expect(triangleUvJacobian([0, 0, 0], [1, 0, 0], [0, 1, 0], [0.5, 0.5], [0.5, 0.5], [0.5, 0.5])).toBeNull();
  });
});

describe('axisWorldPerUv (Requirement 14.6, 14.7)', () => {
  it('reports u: 2, v: 1 for a 2 m x 1 m quad with UVs 0..1 (isotropic would be sqrt(2) on both)', () => {
    const r = axisWorldPerUv(quad([0, 0, 0], [2, 0, 0], [0, 1, 0]));
    expect(r).not.toBeNull();
    near(r!.u, 2);
    near(r!.v, 1);
    expect(Math.abs(r!.u - Math.SQRT2)).toBeGreaterThan(0.1);
  });

  it('gives a Repeat_Size of 2 m x 1 m for that quad at identity scale', () => {
    const r = axisWorldPerUv(quad([0, 0, 0], [2, 0, 0], [0, 1, 0]))!;
    const rep = repeatSizeOf(IDENTITY_UV, r);
    near(rep.u, 2);
    near(rep.v, 1);
  });

  it('handles a strongly anisotropic quad (10 m x 0.25 m)', () => {
    const r = axisWorldPerUv(quad([0, 0, 0], [10, 0, 0], [0, 0.25, 0]))!;
    near(r.u, 10);
    near(r.v, 0.25);
  });

  it('is unchanged by rotating the quad in world space', () => {
    // 2 m x 1 m quad turned 90 degrees about z, then tilted so it stands in the y/z plane.
    const turned = axisWorldPerUv(quad([5, 5, 5], [0, 2, 0], [-1, 0, 0]))!;
    near(turned.u, 2);
    near(turned.v, 1);
    const s = Math.SQRT1_2;
    const tilted = axisWorldPerUv(quad([0, 0, 0], [0, 2 * s, 2 * s], [1, 0, 0]))!;
    near(tilted.u, 2);
    near(tilted.v, 1);
  });

  it('swaps the axes when the UV is rotated 90 degrees (u and v exchanged)', () => {
    const r = axisWorldPerUv(quad([0, 0, 0], [2, 0, 0], [0, 1, 0], true))!;
    near(r.u, 1);
    near(r.v, 2);
  });

  it('weights by UV area: a small UV patch does not outweigh a large one', () => {
    const big = quad([0, 0, 0], [2, 0, 0], [0, 1, 0]);
    const tiny: Tri[] = [{ a: [0, 0, 0], b: [100, 0, 0], c: [0, 100, 0], uva: [0, 0], uvb: [1e-6, 0], uvc: [0, 1e-6] }];
    const r = axisWorldPerUv([...big, ...tiny])!;
    expect(r.u).toBeLessThan(2.01);
    expect(r.v).toBeLessThan(1.01);
  });

  it('returns null for no triangles or only degenerate UV triangles', () => {
    expect(axisWorldPerUv([])).toBeNull();
    expect(axisWorldPerUv([{ a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0], uva: [0, 0], uvb: [0, 0], uvc: [0, 0] }])).toBeNull();
  });
});

describe('groupTargetDensity', () => {
  it('defaults to 512 px/m for a lone part or an empty group', () => {
    expect(DEFAULT_TARGET_DENSITY_PX_M).toBe(512);
    expect(groupTargetDensity([{ partId: 'a', densityPxM: 100 }])).toEqual({ density: 512, source: 'default', sourceIds: [] });
    expect(groupTargetDensity([])).toEqual({ density: 512, source: 'default', sourceIds: [] });
  });

  it('uses the median of ALL members, including each part itself', () => {
    const parts = [
      { partId: 'a', densityPxM: 9999 },
      { partId: 'b', densityPxM: 100 },
      { partId: 'c', densityPxM: 300 },
    ];
    expect(groupTargetDensity(parts)).toEqual({ density: 300, source: 'median', sourceIds: ['c'] });
  });

  it('takes the mean of the two middle values for an even count, so two parts meet in the middle', () => {
    const r = groupTargetDensity([{ partId: 'a', densityPxM: 4096 }, { partId: 'b', densityPxM: 2048 }]);
    expect(r).toEqual({ density: 3072, source: 'median', sourceIds: ['b', 'a'] });
  });
});
describe('scaleForTargetDensity', () => {
  const axis = { u: 2, v: 1 };

  it('scales both axes by target / current, so the aspect of the mapping is kept', () => {
    const s = scaleForTargetDensity(axis, 256, 512)!;
    near(s.scaleU, 2);
    near(s.scaleV, 2);
  });

  it('shrinks the scale when the part is denser than the target', () => {
    const s = scaleForTargetDensity(axis, 1024, 512)!;
    near(s.scaleU, 0.5);
    near(s.scaleV, 0.5);
  });

  it('returns 1 when the density already matches', () => {
    const s = scaleForTargetDensity(axis, 512, 512)!;
    near(s.scaleU, 1);
    near(s.scaleV, 1);
  });

  it('returns null for non-positive or non-finite inputs', () => {
    expect(scaleForTargetDensity(axis, 0, 512)).toBeNull();
    expect(scaleForTargetDensity(axis, 256, 0)).toBeNull();
    expect(scaleForTargetDensity(axis, Number.NaN, 512)).toBeNull();
    expect(scaleForTargetDensity({ u: 0, v: 1 }, 256, 512)).toBeNull();
  });
});
