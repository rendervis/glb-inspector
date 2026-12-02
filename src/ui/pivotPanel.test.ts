// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Bounds } from '../analysis/types';
import { createEditorDock, createPivotState, OFF_VIEW, PIVOT_NOT_FINITE_TEXT, PIVOT_NO_BOUNDS_TEXT, PIVOT_SCOPE_TEXT, pivotSetAnchor, pivotSetMove, type EditViewState } from './editDetail';
import { patchPivotPanel, pivotSummaryText, renderPivotPanel } from './pivotPanel';

const bounds: Bounds = { min: [1, 2, 3], max: [3, 4, 5], size: [2, 2, 2], approximate: false, units: 'm' };
const IDS = ['pivot-anchor', 'pivot-anchor-keep', 'pivot-anchor-floor', 'pivot-anchor-wall', 'pivot-anchor-ceiling', 'pivot-anchor-custom',
  'pivot-custom-x', 'pivot-custom-y', 'pivot-custom-z', 'pivot-move-x', 'pivot-move-y', 'pivot-move-z', 'pivot-change', 'pivot-block', 'pivot-error', 'pivot-reset'];
const input = (root: ParentNode, id: string) => root.querySelector<HTMLInputElement>(`#${id}`)!;
const type = (root: ParentNode, id: string, value: string) => { const i = input(root, id); i.value = value; i.dispatchEvent(new Event('input', { bubbles: true })); };
const text = (root: ParentNode, id: string) => root.querySelector(`#${id}`)!.textContent;
const view = (state = createPivotState()) => ({ state, bounds });

describe('pivot panel', () => {
  it('renders every stable id, collapsed, with Keep original chosen and the scope text', () => {
    const root = renderPivotPanel(view());
    for (const id of IDS) expect(root.querySelector(`#${id}`), id).not.toBeNull();
    expect(input(root, 'pivot-anchor-keep').checked).toBe(true);
    expect(root.querySelector<HTMLDetailsElement>('#pivot-details')!.open).toBe(false);
    expect(text(root, 'pivot-summary')).toBe('Pivot: Keep original');
    expect(text(root, 'pivot-scope')).toBe(PIVOT_SCOPE_TEXT);
    expect(text(root, 'pivot-explain')).toMatch(/origin/);
  });

  it('shows the Custom fields only for Custom and reports callbacks', () => {
    const cb = { onPivotAnchor: vi.fn(), onPivotCustom: vi.fn(), onPivotMove: vi.fn(), onPivotReset: vi.fn() };
    const root = renderPivotPanel(view(), cb);
    expect(root.querySelector<HTMLElement>('#pivot-custom')!.hidden).toBe(true);
    const custom = input(root, 'pivot-anchor-custom'); custom.checked = true; custom.dispatchEvent(new Event('change'));
    expect(cb.onPivotAnchor).toHaveBeenCalledWith('custom');
    expect(root.querySelector<HTMLElement>('#pivot-custom')!.hidden).toBe(false);
    type(root, 'pivot-custom-y', '0.5');
    expect(cb.onPivotCustom).toHaveBeenCalledWith(1, 0.5);
    type(root, 'pivot-move-z', '2');
    expect(cb.onPivotMove).toHaveBeenCalledWith(2, 2);
    input(root, 'pivot-anchor-floor').checked = true; input(root, 'pivot-anchor-floor').dispatchEvent(new Event('change'));
    expect(root.querySelector<HTMLElement>('#pivot-custom')!.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>('#pivot-reset')!.click();
    expect(cb.onPivotReset).toHaveBeenCalled();
    expect(input(root, 'pivot-move-z').value).toBe('0');
    expect(input(root, 'pivot-anchor-keep').checked).toBe(true);
  });

  it('shows the position change in metres', () => {
    const root = renderPivotPanel(view());
    expect(text(root, 'pivot-change')).toBe('The model does not move.');
    type(root, 'pivot-move-x', '1.5');
    expect(text(root, 'pivot-change')).toBe('The model moves by (1.5, 0, 0) m');
    const floor = input(root, 'pivot-anchor-floor'); floor.checked = true; floor.dispatchEvent(new Event('change'));
    // anchor point (2, 2, 4), move (1.5, 0, 0)
    expect(text(root, 'pivot-change')).toBe('The model moves by (-0.5, -2, -4) m');
    expect(text(root, 'pivot-summary')).toContain('Pivot: Floor. The model moves by');
  });

  it('disables both groups with the refusal reason, or when bounds are missing or approximate', () => {
    const root = renderPivotPanel(view(createPivotState({ refusal: 'The root is animated.' })));
    expect(text(root, 'pivot-block')).toBe('The root is animated.');
    expect(root.querySelector<HTMLElement>('#pivot-block')!.hidden).toBe(false);
    for (const id of ['pivot-anchor-floor', 'pivot-anchor-custom', 'pivot-move-x', 'pivot-custom-z', 'pivot-reset']) expect(input(root, id).disabled, id).toBe(true);
    expect(root.querySelector<HTMLElement>('#pivot-change')!.hidden).toBe(true);
    const none = renderPivotPanel({ state: createPivotState(), bounds: null });
    expect(text(none, 'pivot-block')).toBe(PIVOT_NO_BOUNDS_TEXT);
    expect(input(none, 'pivot-move-y').disabled).toBe(true);
    const approx = renderPivotPanel({ state: createPivotState(), bounds: { ...bounds, approximate: true } });
    expect(input(approx, 'pivot-anchor-wall').disabled).toBe(true);
  });

  it('shows the error for a non-finite value and keeps the previous value in the state', () => {
    const root = renderPivotPanel(view());
    type(root, 'pivot-move-x', '2');
    type(root, 'pivot-move-x', '');
    expect(text(root, 'pivot-error')).toBe(PIVOT_NOT_FINITE_TEXT);
    expect(root.querySelector<HTMLElement>('#pivot-error')!.hidden).toBe(false);
    expect(text(root, 'pivot-change')).toBe('The model moves by (2, 0, 0) m');
    type(root, 'pivot-move-x', '3');
    expect(root.querySelector<HTMLElement>('#pivot-error')!.hidden).toBe(true);
  });

  it('patches in place without overwriting the focused input', () => {
    document.body.replaceChildren();
    const root = renderPivotPanel(view());
    document.body.append(root);
    const x = input(root, 'pivot-move-x');
    x.focus(); x.value = '1.5';
    patchPivotPanel(root, view(pivotSetMove(createPivotState(), 0, 5)));
    expect(x.value).toBe('1.5');
    expect(input(root, 'pivot-move-y')).toBe(input(root, 'pivot-move-y'));
    expect(pivotSummaryText(view(pivotSetAnchor(createPivotState(), 'ceiling')))).toContain('Pivot: Ceiling');
  });
});

describe('dock setPivot', () => {
  const mk = () => {
    document.body.replaceChildren();
    const dock = createEditorDock({});
    document.body.append(dock.content());
    const v: EditViewState = { ...OFF_VIEW, phase: 'active' };
    dock.open(v);
    dock.setTool('pivot', v); // Pivot is its own tool in the Edit tab
    return { dock, v, root: dock.content() };
  };

  it('renders the pivot group once a state is set, then patches it in place', () => {
    const { dock, v, root } = mk();
    expect(root.querySelector('#pivot-anchor')).toBeNull();
    dock.setPivot(view(), v);
    const move = input(root, 'pivot-move-x');
    expect(move).not.toBeNull();
    move.focus();
    dock.setPivot(view(pivotSetAnchor(createPivotState(), 'wall')), v);
    expect(input(root, 'pivot-move-x')).toBe(move);
    expect(document.activeElement).toBe(move);
    expect(input(root, 'pivot-anchor-wall').checked).toBe(true);
    dock.setPivot(null, v);
    expect(root.querySelector('#pivot-anchor')).toBeNull();
  });

  it('keeps the group open across a full re-render and leaves Normals without it', () => {
    const { dock, v, root } = mk();
    dock.setPivot(view(), v);
    root.querySelector<HTMLDetailsElement>('#pivot-details')!.open = true;
    dock.render(v);
    expect(root.querySelector<HTMLDetailsElement>('#pivot-details')!.open).toBe(true);
    dock.setViewMode('normals', v);
    expect(root.querySelector('#pivot-anchor')).toBeNull();
    expect(root.querySelector('#editor-pivot')).toBeNull();
  });
});
