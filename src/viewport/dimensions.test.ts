import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AXIS_PRIORITY, PLAN, estimateLabel, formatDimension, planDimensions, rectEdges, rectsIntersect, segmentDistance, segmentIntersectsRect, type PlanInput, type Rect, type Vec3 } from './dimensions';

/** A small pinhole camera so the planner is exercised with realistic projections (no Three.js needed). */
function camera(position: Vec3, target: Vec3, width: number, height: number, fovDeg = 40) {
  const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const norm = (a: Vec3): Vec3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const f = norm(sub(target, position));
  const r = norm(cross(f, [0, 1, 0]));
  const u = cross(r, f);
  const tan = Math.tan((fovDeg * Math.PI) / 360);
  const aspect = width / height;
  return (p: Vec3) => {
    const v = sub(p, position);
    const z = dot(v, f);
    if (z <= 0.01) return { x: NaN, y: NaN, visible: false };
    const nx = dot(v, r) / (z * tan * aspect), ny = dot(v, u) / (z * tan);
    return { x: (nx * 0.5 + 0.5) * width, y: (-ny * 0.5 + 0.5) * height, visible: Math.abs(nx) <= 1 && Math.abs(ny) <= 1 };
  };
}
const arbSize = fc.tuple(fc.double({ min: 0.05, max: 3, noNaN: true }), fc.double({ min: 0.05, max: 3, noNaN: true }), fc.double({ min: 0.05, max: 3, noNaN: true }));
const arbCam = fc.tuple(fc.double({ min: -6, max: 6, noNaN: true }), fc.double({ min: -2, max: 6, noNaN: true }), fc.double({ min: -6, max: 6, noNaN: true }));
const arbView = fc.constantFrom({ width: 1440, height: 700 }, { width: 900, height: 520 }, { width: 390, height: 480 }, { width: 320, height: 260 });
const RESERVED: Rect[] = [{ x: 8, y: 8, w: 300, h: 40 }, { x: 8, y: 0, w: 260, h: 0 }];

function inputFor(size: [number, number, number], cam: [number, number, number], view: { width: number; height: number }, reserved: Rect[] = RESERVED, previous?: PlanInput['previous']): PlanInput {
  const min: Vec3 = [-size[0] / 2, 0, -size[2] / 2], max: Vec3 = [size[0] / 2, size[1], size[2] / 2];
  const target: Vec3 = [0, size[1] / 2, 0];
  return { min, max, camera: cam, viewport: view, reserved: reserved.map((r) => ({ ...r, y: view.height - 56 + r.y * 0 })).concat(reserved), project: camera(cam, target, view.width, view.height), previous };
}
const safeRect = (v: { width: number; height: number }): Rect => ({ x: PLAN.safeMarginPx, y: PLAN.safeMarginPx, w: v.width - 16, h: v.height - 16 });
const contains = (outer: Rect, p: { x: number; y: number }) => p.x >= outer.x - 1e-6 && p.x <= outer.x + outer.w + 1e-6 && p.y >= outer.y - 1e-6 && p.y <= outer.y + outer.h + 1e-6;

describe('planDimensions', () => {
  it('well-formed and visible: everything is inside the viewport, clear of reserved regions, long enough, and labelled with the measured value', () => {
    fc.assert(fc.property(arbSize, arbCam, arbView, (size, cam, view) => {
      const input = inputFor(size, cam, view);
      const plan = planDimensions(input);
      const safe = safeRect(view);
      for (const d of plan.dimensions) {
        for (const s of [d.line, ...d.extensions, ...d.ticks]) { expect(contains(safe, s.from)).toBe(true); expect(contains(safe, s.to)).toBe(true); }
        expect(contains(safe, { x: d.label.x, y: d.label.y })).toBe(true);
        expect(contains(safe, { x: d.label.x + d.label.w, y: d.label.y + d.label.h })).toBe(true);
        for (const r of input.reserved) { expect(rectsIntersect(d.label, r)).toBe(false); expect(segmentIntersectsRect(d.line, r)).toBe(false); }
        expect(Math.hypot(d.line.to.x - d.line.from.x, d.line.to.y - d.line.from.y)).toBeGreaterThanOrEqual(PLAN.minLinePx - 1e-6);
        expect(d.text).toMatch(/^[HWD] \d+\.\d{3} m$/);
      }
    }), { numRuns: 300 });
  });
  it('labels and lines never collide', () => {
    fc.assert(fc.property(arbSize, arbCam, arbView, (size, cam, view) => {
      const plan = planDimensions(inputFor(size, cam, view));
      for (let i = 0; i < plan.dimensions.length; i++) for (let j = i + 1; j < plan.dimensions.length; j++) {
        const a = plan.dimensions[i]!, b = plan.dimensions[j]!;
        expect(rectsIntersect(a.label, b.label)).toBe(false);
        for (const s of [b.line, ...b.extensions, ...b.ticks]) expect(rectEdges(a.label).some((e) => segmentDistance(e, s) === 0) || segmentIntersectsRect(s, a.label)).toBe(false);
        expect(segmentDistance(a.line, b.line)).toBeGreaterThanOrEqual(PLAN.lineGapPx - 1e-6);
      }
    }), { numRuns: 300 });
  });
  it('omission follows priority and every omitted axis is in the readout', () => {
    fc.assert(fc.property(arbSize, arbCam, arbView, (size, cam, view) => {
      const plan = planDimensions(inputFor(size, cam, view));
      const placed = plan.dimensions.map((d) => d.axis);
      expect(placed).toEqual(AXIS_PRIORITY.filter((a) => placed.includes(a))); // priority order
      expect([...placed, ...plan.omitted].sort()).toEqual([...AXIS_PRIORITY].sort());
      if (plan.omitted.length === 0) expect(plan.readout).toBeNull();
      else for (const a of plan.omitted) expect(plan.readout).toContain(`${a === 'height' ? 'H' : a === 'width' ? 'W' : 'D'} `);
    }));
  });
  it('uses one precision and the measured value, from the actual bounds', () => {
    fc.assert(fc.property(arbSize, arbCam, (size, cam) => {
      const plan = planDimensions(inputFor(size, cam, { width: 1440, height: 800 }));
      const expected = { height: size[1], width: size[0], depth: size[2] };
      for (const d of plan.dimensions) {
        expect(d.value).toBeCloseTo(expected[d.axis], 9);
        expect(d.text.slice(2)).toBe(formatDimension(expected[d.axis]));
      }
    }));
    expect(formatDimension(0.6)).toBe('0.600 m');
    expect(formatDimension(0.74)).toBe('0.740 m');
  });
  it('is deterministic', () => {
    fc.assert(fc.property(arbSize, arbCam, arbView, (size, cam, view) => {
      const input = inputFor(size, cam, view);
      expect(planDimensions(input)).toEqual(planDimensions({ ...input }));
    }));
  });
  it('hides annotations that are behind the camera or off screen', () => {
    const input = inputFor([0.6, 0.74, 0.6], [0, 0.4, -3], { width: 900, height: 520 }); // camera looks at the model from far; flip
    const behind = { ...input, project: camera([0, 0.4, 3], [0, 0.4, 6], 900, 520) }; // looking away from the model
    const plan = planDimensions(behind);
    expect(plan.dimensions).toHaveLength(0);
    expect(plan.readout).toContain('H 0.740 m');
  });
  it('degrades to the readout when the viewport is too small, and never throws on degenerate input', () => {
    const tiny = planDimensions(inputFor([0.6, 0.74, 0.6], [2, 1.2, 2.6], { width: 120, height: 90 }));
    expect(tiny.dimensions.length + tiny.omitted.length).toBe(3);
    expect(() => planDimensions({ ...inputFor([1, 1, 1], [2, 2, 2], { width: 0, height: 0 }) })).not.toThrow();
    expect(planDimensions({ ...inputFor([1, 1, 1], [2, 2, 2], { width: 800, height: 600 }), min: [NaN, 0, 0] }).dimensions).toHaveLength(0);
  });
  it('keeps the previous candidate when scores are close (stickiness)', () => {
    const base = inputFor([0.6, 0.74, 0.6], [2, 1.2, 2.6], { width: 1200, height: 700 });
    const first = planDimensions(base);
    const h = first.dimensions.find((d) => d.axis === 'height');
    expect(h).toBeDefined();
    const again = planDimensions({ ...base, previous: { height: h!.candidateId } });
    expect(again.dimensions.find((d) => d.axis === 'height')!.candidateId).toBe(h!.candidateId);
  });
  it('places all three dimensions for a typical framed view on desktop and mobile', () => {
    for (const view of [{ width: 1200, height: 700 }, { width: 390, height: 480 }]) {
      const plan = planDimensions({ ...inputFor([0.6, 0.74, 0.6], [1.75, 1.3, 2.2], view), reserved: [{ x: 8, y: view.height - 52, w: view.width - 16, h: 44 }] });
      expect(plan.dimensions.map((d) => d.axis), JSON.stringify(view)).toEqual(['height', 'width', 'depth']);
    }
  });
  it('estimates label sizes from the text', () => {
    expect(estimateLabel('H 0.740 m').w).toBeGreaterThan(estimateLabel('H 1 m').w);
  });
});