// Draws the planned dimension lines as one SVG plus one HTML label per axis. The DOM is only written when the plan
// actually changes (rounded to whole pixels), so an idle orbit-less view costs nothing per frame.
import { filterPlan, planDimensions, type DimensionMode, type Axis, type DimensionPlan, type PlannedDimension, type Rect, type Segment, type Vec3, type Projected } from './dimensions';

const SVG_NS = 'http://www.w3.org/2000/svg';
const AXES: readonly Axis[] = ['height', 'width', 'depth'];

export interface OverlayFrame {
  project(point: Vec3): Projected;
  camera: Vec3;
  width: number;
  height: number;
}

export class DimensionOverlay {
  private readonly svg: SVGSVGElement;
  private readonly groups = new Map<Axis, SVGGElement>();
  private readonly labels = new Map<Axis, HTMLElement>();
  private bounds: { min: Vec3; max: Vec3 } | null = null;
  private mode: DimensionMode = 'height';
  private signature = '';
  private previous: Partial<Record<Axis, string>> = {};
  private reservedRects: Rect[] = [];
  private observer: ResizeObserver | null = null;
  private lastPlan: DimensionPlan = { dimensions: [], readout: null, omitted: [] };

  constructor(private readonly host: HTMLElement, private readonly readout: HTMLElement | null) {
    this.svg = document.createElementNS(SVG_NS, 'svg');
    this.svg.setAttribute('class', 'dim-svg');
    this.svg.setAttribute('aria-hidden', 'true');
    this.svg.setAttribute('focusable', 'false');
    host.setAttribute('aria-hidden', 'true');
    host.appendChild(this.svg);
  }

  /** Replace the measured bounds (null removes the annotation). The visibility toggle state is kept. */
  setBounds(bounds: { min: readonly number[]; max: readonly number[] } | null): void {
    this.bounds = bounds ? { min: [bounds.min[0]!, bounds.min[1]!, bounds.min[2]!], max: [bounds.max[0]!, bounds.max[1]!, bounds.max[2]!] } : null;
    this.previous = {};
    this.signature = '\u0000';
    if (!this.bounds) this.render({ dimensions: [], readout: null, omitted: [] });
  }

  setMode(mode: DimensionMode): void {
    this.mode = mode;
    this.signature = '\u0000'; // force a redraw with the new state
    if (mode === 'off') this.render({ dimensions: [], readout: null, omitted: [] });
  }

  /** Kept for callers that only know on/off: on shows every dimension. */
  setVisible(visible: boolean): void {
    this.setMode(visible ? 'all' : 'off');
  }

  get plan(): DimensionPlan {
    return this.lastPlan;
  }

  /**
   * Keep the annotation clear of these elements (toolbars, hint, selection label, readout chip). Rectangles are cached
   * and refreshed when an element or the host changes size, not read every frame.
   */
  watchReserved(elements: readonly (Element | null)[]): void {
    this.observer?.disconnect();
    const list = elements.filter((e): e is Element => e !== null);
    const measure = () => {
      const base = this.host.getBoundingClientRect();
      this.reservedRects = list.map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).map((r) => ({ x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height }));
      this.signature = '\u0000';
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    this.observer = new ResizeObserver(measure);
    for (const e of [this.host, ...list]) this.observer.observe(e);
  }

  /** Called every frame; cheap unless the plan changed. */
  update(frame: OverlayFrame): void {
    if (!this.bounds || this.mode === 'off' || frame.width <= 0 || frame.height <= 0) return;
    const full = planDimensions({
      min: this.bounds.min, max: this.bounds.max, project: frame.project, camera: frame.camera,
      viewport: { width: frame.width, height: frame.height }, reserved: this.reservedRects, previous: this.previous,
    });
    const plan = filterPlan(full, this.mode);
    this.previous = Object.fromEntries(full.dimensions.map((d) => [d.axis, d.candidateId]));
    this.render(plan, `${frame.width}x${frame.height}`);
  }

  dispose(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.svg.remove();
    for (const label of this.labels.values()) label.remove();
    this.labels.clear();
    this.groups.clear();
    if (this.readout) { this.readout.textContent = ''; this.readout.style.visibility = 'hidden'; }
  }

  private render(plan: DimensionPlan, viewKey = ''): void {
    const sig = viewKey + JSON.stringify(plan.dimensions.map((d) => [d.axis, d.candidateId, d.text, round(d.line), round(d.label)])) + (plan.readout ?? '');
    if (sig === this.signature) return;
    this.signature = sig;
    this.lastPlan = plan;
    for (const axis of AXES) {
      const dim = plan.dimensions.find((d) => d.axis === axis);
      if (!dim) { this.groups.get(axis)?.setAttribute('visibility', 'hidden'); const l = this.labels.get(axis); if (l) l.hidden = true; continue; }
      this.draw(dim);
    }
    if (this.readout) {
      // The chip keeps its place in the layout (visibility, not display) so its reserved rectangle is stable.
      this.readout.textContent = plan.readout ?? '';
      this.readout.style.visibility = plan.readout ? 'visible' : 'hidden';
    }
  }

  private draw(dim: PlannedDimension): void {
    let group = this.groups.get(dim.axis);
    if (!group) {
      group = document.createElementNS(SVG_NS, 'g');
      group.setAttribute('class', `dim dim--${dim.axis}`);
      group.setAttribute('data-axis', dim.axis);
      for (const kind of ['ext', 'ext', 'line', 'tick', 'tick']) {
        const line = document.createElementNS(SVG_NS, 'line');
        line.setAttribute('class', `dim__${kind}`);
        group.appendChild(line);
      }
      this.svg.appendChild(group);
      this.groups.set(dim.axis, group);
    }
    group.setAttribute('visibility', 'visible');
    const segments: Segment[] = [...dim.extensions, dim.line, ...dim.ticks];
    group.querySelectorAll('line').forEach((el, i) => {
      const s = segments[i]!;
      el.setAttribute('x1', s.from.x.toFixed(1)); el.setAttribute('y1', s.from.y.toFixed(1));
      el.setAttribute('x2', s.to.x.toFixed(1)); el.setAttribute('y2', s.to.y.toFixed(1));
    });
    let label = this.labels.get(dim.axis);
    if (!label) {
      label = document.createElement('span');
      label.className = 'bounds-label';
      label.dataset.axis = dim.axis;
      this.host.appendChild(label);
      this.labels.set(dim.axis, label);
    }
    label.hidden = false;
    label.textContent = dim.text;
    label.style.width = `${dim.label.w}px`;
    label.style.height = `${dim.label.h}px`;
    label.style.transform = `translate(${Math.round(dim.label.x)}px, ${Math.round(dim.label.y)}px)`;
  }
}

function round(v: Segment | Rect): number[] {
  return 'from' in v ? [v.from.x, v.from.y, v.to.x, v.to.y].map(Math.round) : [v.x, v.y, v.w, v.h].map(Math.round);
}