// Pure planner for the measured-dimension annotation: thin dimension lines with extension lines and endpoint ticks,
// offset from the silhouette. It decides WHICH box edges to use for the current camera and where each label goes, so
// labels never overlap each other, the toolbars or the viewport border. No Three.js: the caller supplies projection.

export type Axis = 'height' | 'width' | 'depth';
export type Vec3 = readonly [number, number, number];
export interface Pt { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }
export interface Projected extends Pt { visible: boolean }

/** Tunable constants, all in CSS pixels unless stated. */
export const PLAN = {
  offsetPx: 18,
  tickPx: 6,
  overshootPx: 4,
  gapPx: 3,
  minLinePx: 56,
  safeMarginPx: 8,
  labelPadPx: 4,
  lineGapPx: 6,
  stickyBonus: 0.1,
  weights: { outward: 0.5, near: 0.3, length: 0.2 },
  label: { charPx: 7.4, heightPx: 20 },
} as const;

export const AXIS_PRIORITY: readonly Axis[] = ['height', 'width', 'depth'];
const LETTER: Record<Axis, string> = { height: 'H', width: 'W', depth: 'D' };

/** Which dimension labels are shown: none, the height only, or height, width and depth. */
export type DimensionMode = 'off' | 'height' | 'all';
export function visibleAxes(mode: DimensionMode): ReadonlySet<Axis> {
  return new Set<Axis>(mode === 'off' ? [] : mode === 'height' ? ['height'] : AXIS_PRIORITY);
}
/** Keep only the parts of a plan whose axis the mode shows. The plan itself is computed for all axes. */
export function filterPlan(plan: DimensionPlan, mode: DimensionMode): DimensionPlan {
  if (mode === 'all') return plan;
  const keep = visibleAxes(mode);
  const parts = plan.readout === null ? [] : plan.readout.split('  \u00b7  ').filter((p) => keep.has(axisOfLetter(p.charAt(0))));
  return { dimensions: plan.dimensions.filter((d) => keep.has(d.axis)), readout: parts.length > 0 ? parts.join('  \u00b7  ') : null, omitted: plan.omitted.filter((a) => keep.has(a)) };
}
function axisOfLetter(letter: string): Axis {
  return letter === 'H' ? 'height' : letter === 'W' ? 'width' : 'depth';
}

export function formatDimension(metres: number): string {
  return `${(Number.isFinite(metres) ? metres : 0).toFixed(3)} m`;
}
export function estimateLabel(text: string): { w: number; h: number } {
  return { w: Math.ceil(text.length * PLAN.label.charPx + 2 * PLAN.labelPadPx + 6), h: PLAN.label.heightPx };
}

export interface Segment { from: Pt; to: Pt }
export interface PlannedDimension {
  axis: Axis;
  candidateId: string;
  text: string;
  /** The measured value this label shows, in metres. */
  value: number;
  line: Segment;
  extensions: [Segment, Segment];
  ticks: [Segment, Segment];
  label: Rect;
  score: number;
}
export interface DimensionPlan {
  dimensions: PlannedDimension[];
  /** Text for axes that could not be drawn without a collision (shown in the readout chip), or null. */
  readout: string | null;
  omitted: Axis[];
}
export interface PlanInput {
  min: Vec3;
  max: Vec3;
  project(point: Vec3): Projected;
  camera: Vec3;
  viewport: { width: number; height: number };
  /** Areas the annotation must keep clear of (toolbars, hint, selection label, readout chip). */
  reserved: readonly Rect[];
  /** Candidate ids chosen for the previous frame; they get a small bonus so the choice does not flicker. */
  previous?: Partial<Record<Axis, string>>;
  measure?: (text: string) => { w: number; h: number };
}

// ---- geometry helpers -------------------------------------------------------------------------------------------------
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
const inflate = (r: Rect, by: number): Rect => ({ x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by });
export function segmentIntersectsRect(s: Segment, r: Rect): boolean {
  // Liang-Barsky clip
  let t0 = 0;
  let t1 = 1;
  const dx = s.to.x - s.from.x;
  const dy = s.to.y - s.from.y;
  const p = [-dx, dx, -dy, dy];
  const q = [s.from.x - r.x, r.x + r.w - s.from.x, s.from.y - r.y, r.y + r.h - s.from.y];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i]! < 0) return false;
    } else {
      const t = q[i]! / p[i]!;
      if (p[i]! < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
      else { if (t < t0) return false; if (t < t1) t1 = t; }
    }
  }
  return true;
}
/** Shortest distance between two segments (0 when they cross). */
export function segmentDistance(a: Segment, b: Segment): number {
  const cross = (o: Pt, p: Pt, q: Pt) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
  const d1 = cross(a.from, a.to, b.from), d2 = cross(a.from, a.to, b.to), d3 = cross(b.from, b.to, a.from), d4 = cross(b.from, b.to, a.to);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  const point = (p: Pt, s: Segment) => {
    const vx = s.to.x - s.from.x, vy = s.to.y - s.from.y;
    const len2 = vx * vx + vy * vy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - s.from.x) * vx + (p.y - s.from.y) * vy) / len2));
    return Math.hypot(p.x - (s.from.x + t * vx), p.y - (s.from.y + t * vy));
  };
  return Math.min(point(a.from, b), point(a.to, b), point(b.from, a), point(b.to, a));
}
const rectEdges = (r: Rect): Segment[] => {
  const a = { x: r.x, y: r.y }, b = { x: r.x + r.w, y: r.y }, c = { x: r.x + r.w, y: r.y + r.h }, d = { x: r.x, y: r.y + r.h };
  return [{ from: a, to: b }, { from: b, to: c }, { from: c, to: d }, { from: d, to: a }];
};
function convexHull(points: Pt[]): Pt[] {
  const p = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Pt[] = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, q) <= 0) lower.pop(); lower.push(q); }
  const upper: Pt[] = [];
  for (const q of [...p].reverse()) { while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, q) <= 0) upper.pop(); upper.push(q); }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}
function insideHull(pt: Pt, hull: Pt[]): boolean {
  if (hull.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!, b = hull[(i + 1) % hull.length]!;
    const c = (b.x - a.x) * (pt.y - a.y) - (b.y - a.y) * (pt.x - a.x);
    if (c !== 0) { const s = c > 0 ? 1 : -1; if (sign === 0) sign = s; else if (s !== sign) return false; }
  }
  return true;
}
const finite = (p: Pt) => Number.isFinite(p.x) && Number.isFinite(p.y);
const add = (p: Pt, d: Pt, k: number): Pt => ({ x: p.x + d.x * k, y: p.y + d.y * k });

// ---- candidates -----------------------------------------------------------------------------------------------------------
interface Candidate { id: string; axis: Axis; a: Vec3; b: Vec3; outward: Vec3 }

function candidates(min: Vec3, max: Vec3): Candidate[] {
  const out: Candidate[] = [];
  const xs = [min[0], max[0]] as const, zs = [min[2], max[2]] as const;
  // height: 4 vertical edges x 2 outward directions (along X or along Z, away from the box)
  for (let ix = 0; ix < 2; ix++) for (let iz = 0; iz < 2; iz++) {
    const sx = ix === 0 ? -1 : 1, sz = iz === 0 ? -1 : 1;
    const a: Vec3 = [xs[ix]!, min[1], zs[iz]!], b: Vec3 = [xs[ix]!, max[1], zs[iz]!];
    out.push({ id: `h:${ix}${iz}:x`, axis: 'height', a, b, outward: [sx, 0, 0] });
    out.push({ id: `h:${ix}${iz}:z`, axis: 'height', a, b, outward: [0, 0, sz] });
  }
  // width: the two bottom edges along X, outward along -z / +z
  for (let iz = 0; iz < 2; iz++) out.push({ id: `w:${iz}`, axis: 'width', a: [min[0], min[1], zs[iz]!], b: [max[0], min[1], zs[iz]!], outward: [0, 0, iz === 0 ? -1 : 1] });
  // depth: the two bottom edges along Z, outward along -x / +x
  for (let ix = 0; ix < 2; ix++) out.push({ id: `d:${ix}`, axis: 'depth', a: [xs[ix]!, min[1], min[2]], b: [xs[ix]!, min[1], max[2]], outward: [ix === 0 ? -1 : 1, 0, 0] });
  return out;
}

interface Laid extends PlannedDimension { }

export function planDimensions(input: PlanInput): DimensionPlan {
  const { min, max, viewport } = input;
  const measure = input.measure ?? estimateLabel;
  const empty: DimensionPlan = { dimensions: [], readout: null, omitted: [] };
  const size: Vec3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (![...min, ...max].every(Number.isFinite) || viewport.width <= 0 || viewport.height <= 0 || size.some((s) => s < 0)) return empty;
  const value: Record<Axis, number> = { height: size[1], width: size[0], depth: size[2] };

  const corners: Vec3[] = [];
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) corners.push([x, y, z]);
  const projectedCorners = corners.map((c) => input.project(c));
  const hull = convexHull(projectedCorners.filter((p) => finite(p)));
  const centre = input.project([(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]);
  const safe: Rect = { x: PLAN.safeMarginPx, y: PLAN.safeMarginPx, w: viewport.width - 2 * PLAN.safeMarginPx, h: viewport.height - 2 * PLAN.safeMarginPx };
  const inSafe = (p: Pt) => p.x >= safe.x && p.x <= safe.x + safe.w && p.y >= safe.y && p.y <= safe.y + safe.h;
  const rectInSafe = (r: Rect) => r.x >= safe.x && r.y >= safe.y && r.x + r.w <= safe.x + safe.w && r.y + r.h <= safe.y + safe.h;
  const diag = Math.hypot(viewport.width, viewport.height);
  const cam = input.camera;

  const scored: Array<{ cand: Candidate; laid: Laid }> = [];
  const dist = (c: Candidate) => {
    const m: Vec3 = [(c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2, (c.a[2] + c.b[2]) / 2];
    return Math.hypot(m[0] - cam[0], m[1] - cam[1], m[2] - cam[2]);
  };
  const all = candidates(min, max);
  const dists = all.map(dist);
  const dMin = Math.min(...dists), dMax = Math.max(...dists);

  for (let i = 0; i < all.length; i++) {
    const c = all[i]!;
    const pa = input.project(c.a), pb = input.project(c.b);
    if (!pa.visible || !pb.visible || !finite(pa) || !finite(pb)) continue; // behind the camera or outside the view
    const mid: Vec3 = [(c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2, (c.a[2] + c.b[2]) / 2];
    const span = Math.max(size[0], size[1], size[2], 1e-9);
    const pm = input.project(mid);
    const po = input.project([mid[0] + c.outward[0] * span * 0.1, mid[1] + c.outward[1] * span * 0.1, mid[2] + c.outward[2] * span * 0.1]);
    if (!finite(pm) || !finite(po)) continue;
    let dx = po.x - pm.x, dy = po.y - pm.y;
    const dl = Math.hypot(dx, dy);
    if (dl < 2) continue; // the outward direction points along the view ray: no usable side
    dx /= dl; dy /= dl;
    const d: Pt = { x: dx, y: dy };
    const A = add(pa, d, PLAN.offsetPx), B = add(pb, d, PLAN.offsetPx);
    const lineLen = Math.hypot(B.x - A.x, B.y - A.y);
    if (lineLen < PLAN.minLinePx) continue; // too short to read
    const u: Pt = { x: (B.x - A.x) / lineLen, y: (B.y - A.y) / lineLen };
    const text = `${LETTER[c.axis]} ${formatDimension(value[c.axis])}`;
    const m = measure(text);
    const half = Math.abs(d.x) * m.w / 2 + Math.abs(d.y) * m.h / 2;
    const mc = add({ x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 }, d, half + PLAN.labelPadPx);
    const label: Rect = { x: mc.x - m.w / 2, y: mc.y - m.h / 2, w: m.w, h: m.h };
    const tickDir: Pt = { x: (u.x + d.x) / Math.hypot(u.x + d.x, u.y + d.y || 1e-9), y: (u.y + d.y) / Math.hypot(u.x + d.x, u.y + d.y || 1e-9) };
    const tick = (p: Pt): Segment => ({ from: add(p, tickDir, -PLAN.tickPx), to: add(p, tickDir, PLAN.tickPx) });
    const ext = (p: Pt, q: Pt): Segment => ({ from: add(p, d, PLAN.gapPx), to: add(q, d, PLAN.overshootPx) });
    const line: Segment = { from: A, to: B };
    const laid: Laid = {
      axis: c.axis, candidateId: c.id, text, value: value[c.axis], line, extensions: [ext(pa, A), ext(pb, B)], ticks: [tick(A), tick(B)], label, score: 0,
    };
    // hard filters: everything inside the safe area and clear of the reserved regions
    const points = [A, B, laid.ticks[0].from, laid.ticks[0].to, laid.ticks[1].from, laid.ticks[1].to, laid.extensions[0].to, laid.extensions[1].to];
    if (!points.every(inSafe) || !rectInSafe(label)) continue;
    if (input.reserved.some((r) => rectsIntersect(inflate(label, 2), r) || segmentIntersectsRect(line, r))) continue;
    // soft score
    const outwardness = (() => {
      const cx = pm.x - centre.x, cy = pm.y - centre.y;
      const cl = Math.hypot(cx, cy);
      return cl < 1e-6 ? 0 : (d.x * cx + d.y * cy) / cl;
    })();
    const near = dMax - dMin < 1e-9 ? 1 : 1 - (dists[i]! - dMin) / (dMax - dMin);
    let score = PLAN.weights.outward * ((outwardness + 1) / 2) + PLAN.weights.near * near + PLAN.weights.length * Math.min(1, lineLen / (diag * 0.5));
    if (insideHull({ x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 }, hull)) score -= 0.5;
    if (input.previous?.[c.axis] === c.id) score += PLAN.stickyBonus;
    laid.score = score;
    scored.push({ cand: c, laid });
  }

  const placed: Laid[] = [];
  const collides = (x: Laid): boolean => placed.some((p) => {
    if (rectsIntersect(inflate(x.label, PLAN.lineGapPx / 2), inflate(p.label, PLAN.lineGapPx / 2))) return true;
    const sx = [x.line, ...x.extensions, ...x.ticks], sp = [p.line, ...p.extensions, ...p.ticks];
    if (sx.some((s) => segmentIntersectsRect(s, inflate(p.label, PLAN.lineGapPx / 2))) || sp.some((s) => segmentIntersectsRect(s, inflate(x.label, PLAN.lineGapPx / 2)))) return true;
    return segmentDistance(x.line, p.line) < PLAN.lineGapPx;
  });
  const omitted: Axis[] = [];
  for (const axis of AXIS_PRIORITY) {
    const options = scored.filter((s) => s.cand.axis === axis).sort((a, b) => b.laid.score - a.laid.score || (a.cand.id < b.cand.id ? -1 : 1));
    const pick = options.find((o) => !collides(o.laid));
    if (pick) placed.push(pick.laid); else omitted.push(axis);
  }
  const readout = omitted.length === 0 ? null : omitted.map((a) => `${LETTER[a]} ${formatDimension(value[a])}`).join('  \u00b7  ');
  return { dimensions: placed, readout, omitted };
}
export { rectEdges };