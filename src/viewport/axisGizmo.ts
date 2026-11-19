import { gizmoAxes, type GizmoAxis, type QuaternionLike } from './gizmo';

const NS = 'http://www.w3.org/2000/svg';
const SIZE = 64;
const CENTER = SIZE / 2;
const LENGTH = 21;
const COLORS = { x: '#ff6b6b', y: '#6bdc7d', z: '#5ea8ff' } as const;

/** Small decorative XYZ indicator (SVG, no GL). It shows the camera orientation; the nearer axis is drawn last. */
export class AxisGizmo {
  readonly element: SVGSVGElement;
  private readonly groups = new Map<GizmoAxis['axis'], SVGGElement>();
  private readonly lines = new Map<GizmoAxis['axis'], SVGLineElement>();
  private readonly labels = new Map<GizmoAxis['axis'], SVGTextElement>();
  private last: [number, number, number, number] | null = null;

  constructor(parent: HTMLElement) {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'axis-gizmo');
    svg.setAttribute('viewBox', `0 0 ${SIZE} ${SIZE}`);
    svg.setAttribute('width', String(SIZE));
    svg.setAttribute('height', String(SIZE));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const axis of ['x', 'y', 'z'] as const) {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('data-axis', axis);
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', String(CENTER));
      line.setAttribute('y1', String(CENTER));
      line.setAttribute('stroke', COLORS[axis]);
      line.setAttribute('stroke-width', '2.5');
      line.setAttribute('stroke-linecap', 'round');
      const text = document.createElementNS(NS, 'text');
      text.setAttribute('fill', COLORS[axis]);
      text.setAttribute('font-size', '11');
      text.setAttribute('font-weight', '700');
      text.setAttribute('font-family', 'system-ui, sans-serif');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('dominant-baseline', 'central');
      text.textContent = axis.toUpperCase();
      g.append(line, text);
      svg.appendChild(g);
      this.groups.set(axis, g);
      this.lines.set(axis, line);
      this.labels.set(axis, text);
    }
    this.element = svg;
    parent.appendChild(svg);
    this.update({ x: 0, y: 0, z: 0, w: 1 });
  }

  /** Redraw only when the quaternion differs from the last one drawn. */
  update(q: QuaternionLike): void {
    const l = this.last;
    if (l && l[0] === q.x && l[1] === q.y && l[2] === q.z && l[3] === q.w) return;
    this.last = [q.x, q.y, q.z, q.w];
    const axes = gizmoAxes(q).sort((a, b) => a.depth - b.depth);
    for (const a of axes) {
      const ex = CENTER + a.x * LENGTH;
      const ey = CENTER - a.y * LENGTH; // SVG y points down
      const line = this.lines.get(a.axis)!;
      line.setAttribute('x2', ex.toFixed(2));
      line.setAttribute('y2', ey.toFixed(2));
      const label = this.labels.get(a.axis)!;
      label.setAttribute('x', (CENTER + a.x * (LENGTH + 8)).toFixed(2));
      label.setAttribute('y', (CENTER - a.y * (LENGTH + 8)).toFixed(2));
      const g = this.groups.get(a.axis)!;
      g.setAttribute('opacity', (0.55 + 0.45 * ((a.depth + 1) / 2)).toFixed(2));
      this.element.appendChild(g); // ascending depth: the nearest axis ends up last, so it is drawn on top
    }
  }

  dispose(): void {
    this.element.remove();
  }
}
