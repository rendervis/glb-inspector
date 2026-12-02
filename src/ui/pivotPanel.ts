// "Set pivot" and "Move object" controls for the editor dock (#editor-pivot). Pure DOM: the state is a PivotState (editDetailModel),
// the panel reports edits through callbacks. Values are patched in place while typing so focus and caret are never lost.
import type { Bounds } from '../analysis/types';
import { el } from './dom';
import {
  LABEL_MOVE_OBJECT, LABEL_SET_PIVOT, PIVOT_SCOPE_TEXT, pivotBlockReason, pivotPreview, pivotReset, pivotSetAnchor, pivotSetCustom, pivotSetMove,
  type AnchorKind, type Axis3, type PivotState,
} from './editDetailModel';

export interface PivotPanelCallbacks {
  onPivotAnchor?(kind: AnchorKind): void;
  onPivotCustom?(axis: Axis3, value: number): void;
  onPivotMove?(axis: Axis3, value: number): void;
  onPivotReset?(): void;
  /** The pivot group was opened or closed: the viewer shows the origin marker (where the pivot is now) while it is open. */
  onPivotShow?(open: boolean): void;
}

/** What the pivot panel shows: the state, the bounds of the model (null = not measured) and the unit factor of a chosen unit fix. */
export interface PivotView { state: PivotState; bounds: Bounds | null; unitFactor?: number | null }

export const PIVOT_RESET_LABEL = 'Reset pivot and move';
export const ANCHOR_LABEL: Record<AnchorKind, string> = { keep: 'Keep original', floor: 'Floor', wall: 'Wall', ceiling: 'Ceiling', custom: 'Custom' };
/** One sentence per choice: what it does in AR, where the anchor point is the file origin. */
export const ANCHOR_EXPLAIN: Record<AnchorKind, string> = {
  keep: 'AR keeps using the origin the file already has.',
  floor: 'AR places the model by the centre of its underside, so it stands on the floor.',
  wall: 'AR places the model by the centre of its back face, so it sits against a wall.',
  ceiling: 'AR places the model by the centre of its top, so it hangs from a ceiling.',
  custom: 'AR places the model by the point you give, measured in metres from the model\u2019s lowest corner (smallest X, Y and Z).',
};
const KINDS: readonly AnchorKind[] = ['keep', 'floor', 'wall', 'ceiling', 'custom'];
const AXES = ['x', 'y', 'z'] as const;

const fmt = (n: number): string => String(Math.round(n * 1000) / 1000);
const fmtVec = (v: readonly number[]): string => `(${v.map(fmt).join(', ')})`;
const current = new WeakMap<HTMLElement, PivotView>();

/** "The model moves by (x, y, z) m", "The model does not move", or null when nothing can be shown. */
export function pivotChangeText(view: PivotView): string | null {
  const p = pivotPreview(view.state, view.bounds, view.unitFactor ?? null);
  if (!p.change) return null;
  return p.change.every((n) => Math.abs(n) < 0.0005) ? 'The model does not move.' : `The model moves by ${fmtVec(p.change)} m`;
}

const m3 = (n: number): string => (Math.round(Math.abs(n) * 1000) / 1000).toFixed(3);
/**
 * Where the pivot (the file origin, the point AR places on the floor or wall) is now, relative to the model on screen: its height
 * against the model's lowest point and its offset from the model's centre in X and Z. Null without measured bounds.
 */
export function pivotWhereText(bounds: Bounds | null): string | null {
  if (!bounds) return null;
  const [x0, y0, z0] = bounds.min, [x1, , z1] = bounds.max;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, tol = 0.0005;
  const height = Math.abs(y0) <= tol ? 'level with the lowest point' : y0 > 0 ? `${m3(y0)} m below the lowest point` : `${m3(y0)} m above the lowest point`;
  const off = [Math.abs(cx) > tol ? `${m3(cx)} m ${cx > 0 ? '-X' : '+X'}` : null, Math.abs(cz) > tol ? `${m3(cz)} m ${cz > 0 ? '-Z' : '+Z'}` : null].filter(Boolean);
  const side = off.length === 0 ? 'centred in X and Z' : `${off.join(' and ')} from the centre`;
  return `Pivot now: ${height}, ${side}. The axes in the viewer mark it.`;
}

/** The one-line summary shown while the group is collapsed. */
export function pivotSummaryText(view: PivotView): string {
  const s = view.state;
  const head = `Pivot: ${ANCHOR_LABEL[s.anchor.kind]}`;
  const moved = s.move.some((v) => v !== 0);
  if (s.anchor.kind === 'keep' && !moved) return head;
  const change = pivotBlockReason(s, view.bounds) ? null : pivotChangeText(view);
  return change ? `${head}. ${change}` : head;
}

export function renderPivotPanel(view: PivotView, cb: PivotPanelCallbacks = {}, open = false): HTMLElement {
  const root = el('div', { id: 'editor-pivot', class: 'editor-pivot' });
  current.set(root, view);
  const read = (id: string): number => {
    const t = root.querySelector<HTMLInputElement>(`#${id}`)!.value.trim();
    return t === '' ? NaN : Number(t);
  };
  const apply = (fn: (s: PivotState) => PivotState): void => {
    const prev = current.get(root)!;
    const next = { ...prev, state: fn(prev.state) };
    current.set(root, next);
    patchPivotPanel(root, next);
  };
  const num = (id: string, axis: string): HTMLElement => el('label', { class: 'editor-pivot__field', for: id }, axis.toUpperCase(),
    el('input', { type: 'number', id, step: 'any', inputmode: 'decimal', 'aria-label': `${axis.toUpperCase()} in metres` }));

  const radios = KINDS.map((kind) => {
    const id = `pivot-anchor-${kind}`;
    const input = el('input', { type: 'radio', name: 'pivot-anchor', id, value: kind });
    input.addEventListener('change', () => { if (input.checked) { apply((s) => pivotSetAnchor(s, kind)); cb.onPivotAnchor?.(kind); } });
    return el('label', { class: 'editor-pivot__choice', for: id, title: ANCHOR_EXPLAIN[kind] }, input, ` ${ANCHOR_LABEL[kind]}`);
  });
  const reset = el('button', { type: 'button', class: 'btn', id: 'pivot-reset' }, PIVOT_RESET_LABEL);
  reset.addEventListener('click', () => { apply(pivotReset); cb.onPivotReset?.(); });

  const details = el('details', { class: 'editor-pivot__details', id: 'pivot-details', ...(open ? { open: true } : {}) },
    el('summary', { id: 'pivot-summary' }),
    el('p', { class: 'opt-note opt-status--error', id: 'pivot-block', role: 'status', hidden: true }),
    el('p', { class: 'opt-note editor-pivot__line', id: 'pivot-where' }),
    el('p', { class: 'sr-only', id: 'pivot-scope' }, PIVOT_SCOPE_TEXT),
    el('fieldset', { class: 'editor-pivot__group', id: 'pivot-anchor' }, el('legend', {}, LABEL_SET_PIVOT), el('div', { class: 'editor-pivot__segments' }, ...radios),
      el('p', { class: 'opt-note editor-pivot__line', id: 'pivot-explain' }),
      el('div', { class: 'editor-pivot__grid', id: 'pivot-custom', hidden: true }, ...AXES.map((a) => num(`pivot-custom-${a}`, a)))),
    el('fieldset', { class: 'editor-pivot__group', id: 'pivot-move' }, el('legend', {}, `${LABEL_MOVE_OBJECT} (metres)`),
      el('div', { class: 'editor-pivot__grid' }, ...AXES.map((a) => num(`pivot-move-${a}`, a)))),
    el('p', { class: 'opt-note editor-pivot__line', id: 'pivot-change', role: 'status', 'aria-live': 'polite' }),
    el('p', { class: 'opt-note opt-status--error', id: 'pivot-error', role: 'alert', hidden: true }),
    reset);
  root.append(details);
  details.addEventListener('toggle', () => cb.onPivotShow?.(details.open));

  AXES.forEach((a, i) => {
    const axis = i as Axis3;
    root.querySelector<HTMLInputElement>(`#pivot-custom-${a}`)!.addEventListener('input', () => { const v = read(`pivot-custom-${a}`); apply((s) => pivotSetCustom(s, axis, v)); cb.onPivotCustom?.(axis, v); });
    root.querySelector<HTMLInputElement>(`#pivot-move-${a}`)!.addEventListener('input', () => { const v = read(`pivot-move-${a}`); apply((s) => pivotSetMove(s, axis, v)); cb.onPivotMove?.(axis, v); });
  });
  patchPivotPanel(root, view);
  return root;
}

/** Updates values, change text, disabled state and messages in place. The input being edited is never overwritten. */
export function patchPivotPanel(root: ParentNode, view: PivotView): void {
  const q = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`);
  if (root instanceof HTMLElement) current.set(root, view);
  const s = view.state;
  const block = pivotBlockReason(s, view.bounds);
  for (const kind of KINDS) {
    const r = q<HTMLInputElement>(`pivot-anchor-${kind}`);
    if (r) { r.checked = s.anchor.kind === kind; r.disabled = block !== null; }
  }
  const setNum = (id: string, value: number): void => {
    const input = q<HTMLInputElement>(id);
    if (!input) return;
    input.disabled = block !== null;
    if (document.activeElement === input) return;
    input.value = fmt(value);
  };
  AXES.forEach((a, i) => { setNum(`pivot-custom-${a}`, s.custom[i]); setNum(`pivot-move-${a}`, s.move[i]); });
  const custom = q('pivot-custom'); if (custom) custom.hidden = s.anchor.kind !== 'custom';
  const explain = q('pivot-explain'); if (explain) { explain.textContent = ANCHOR_EXPLAIN[s.anchor.kind]; explain.title = ANCHOR_EXPLAIN[s.anchor.kind]; }
  const reset = q<HTMLButtonElement>('pivot-reset'); if (reset) reset.disabled = block !== null;
  const why = q('pivot-block'); if (why) { why.textContent = block ?? ''; why.hidden = block === null; }
  const change = q('pivot-change');
  if (change) { const t = block ? null : pivotChangeText(view); change.textContent = t ?? ''; change.hidden = t === null; }
  const err = q('pivot-error'); if (err) { err.textContent = s.error ?? ''; err.hidden = s.error === null; }
  const where = q('pivot-where');
  if (where) { const t = pivotWhereText(view.bounds); where.textContent = t ?? ''; where.hidden = t === null; }
  const sum = q('pivot-summary');
  if (sum) { sum.textContent = block ? `Pivot: unavailable. ${block}` : pivotSummaryText(view); sum.title = sum.textContent; }
}
