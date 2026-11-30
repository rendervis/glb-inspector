// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createEditorDock, renderEditorPanel, OFF_VIEW, createUvEditState, uvSetEditAnyway, type EditViewState } from './editDetail';
import { patchUvPanel, renderUvPanel } from './uvPanel';
import { uvApplyMatch, uvSetScale, type AutoMatchResult } from './editDetailModel';

const facts = { worldPerUv: { u: 1, v: 1 }, baseDensity: { u: 1024, v: 1024 } };
const IDS = ['uv-scale-u', 'uv-scale-v', 'uv-lock', 'uv-rotation', 'uv-offset-u', 'uv-offset-v', 'uv-repeat-u', 'uv-repeat-v', 'uv-density', 'uv-reset', 'uv-edit-anyway', 'uv-block'];
const input = (root: ParentNode, id: string) => root.querySelector<HTMLInputElement>(`#${id}`)!;
const type = (root: ParentNode, id: string, value: string) => { const i = input(root, id); i.value = value; i.dispatchEvent(new Event('input', { bubbles: true })); };

describe('UV panel', () => {
  it('renders every stable id with the lock on and the starting values', () => {
    const root = renderUvPanel(createUvEditState(facts));
    for (const id of IDS) expect(root.querySelector(`#${id}`), id).not.toBeNull();
    expect(input(root, 'uv-lock').checked).toBe(true);
    expect(input(root, 'uv-scale-u').value).toBe('1');
    expect(input(root, 'uv-repeat-u').value).toBe('100');
    expect(root.querySelector('#uv-density')!.textContent).toBe('Texel density: 1024 px/m');
    expect(root.querySelector<HTMLElement>('#uv-edit-anyway')!.hidden).toBe(true);
  });

  it('follows the lock: scale U moves V, and unlocking keeps V; callbacks fire on input', () => {
    const cb = { onUvScale: vi.fn(), onUvLock: vi.fn(), onUvRepeat: vi.fn() };
    const root = renderUvPanel(createUvEditState(facts), cb);
    type(root, 'uv-scale-u', '2');
    expect(input(root, 'uv-scale-v').value).toBe('2');
    expect(cb.onUvScale).toHaveBeenLastCalledWith(2, 2, 'u');
    expect(root.querySelector('#uv-density')!.textContent).toBe('Texel density: 2048 px/m');
    const lock = input(root, 'uv-lock'); lock.checked = false; lock.dispatchEvent(new Event('change'));
    expect(cb.onUvLock).toHaveBeenCalledWith(false);
    type(root, 'uv-scale-u', '4');
    expect(input(root, 'uv-scale-v').value).toBe('2');
    type(root, 'uv-repeat-u', '50');
    expect(cb.onUvRepeat).toHaveBeenLastCalledWith(50, expect.any(Number), 'u');
    expect(input(root, 'uv-scale-u').value).toBe('2');
  });

  it('shows the error for a refused value and keeps the previous mapping', () => {
    const root = renderUvPanel(createUvEditState(facts));
    type(root, 'uv-rotation', '');
    expect(root.querySelector<HTMLElement>('#uv-error')!.hidden).toBe(false);
    type(root, 'uv-rotation', '30');
    expect(root.querySelector<HTMLElement>('#uv-error')!.hidden).toBe(true);
  });

  it('disables inputs while blocked and shows the reason', () => {
    const root = renderUvPanel(createUvEditState({ ...facts, blockReason: 'This texture already has a transform.' }));
    for (const id of ['uv-scale-u', 'uv-scale-v', 'uv-lock', 'uv-rotation', 'uv-offset-u', 'uv-offset-v', 'uv-repeat-u', 'uv-repeat-v', 'uv-reset']) expect(input(root, id).disabled, id).toBe(true);
    expect(root.querySelector('#uv-block')!.textContent).toBe('This texture already has a transform.');
    expect(root.querySelector<HTMLElement>('#uv-edit-anyway')!.hidden).toBe(true);
  });

  it('offers Edit anyway for a baked set and enables the inputs after it', () => {
    const onUvEditAnyway = vi.fn();
    const baked = createUvEditState({ ...facts, baked: 'packed-0-1' });
    const root = renderUvPanel(baked, { onUvEditAnyway });
    expect(root.querySelector<HTMLElement>('#uv-edit-anyway')!.hidden).toBe(false);
    expect(root.querySelector('#uv-block')!.textContent).toContain('baked');
    expect(input(root, 'uv-scale-u').disabled).toBe(true);
    root.querySelector<HTMLButtonElement>('#uv-edit-anyway')!.click();
    expect(onUvEditAnyway).toHaveBeenCalled();
    patchUvPanel(root, uvSetEditAnyway(baked, true));
    expect(input(root, 'uv-scale-u').disabled).toBe(false);
    expect(root.querySelector<HTMLElement>('#uv-edit-anyway')!.hidden).toBe(true);
  });

  it('Reset calls back, and patching leaves the focused input alone', () => {
    const onUvReset = vi.fn();
    const s = createUvEditState(facts);
    const root = renderUvPanel(s, { onUvReset });
    document.body.append(root);
    root.querySelector<HTMLButtonElement>('#uv-reset')!.click();
    expect(onUvReset).toHaveBeenCalled();
    const i = input(root, 'uv-scale-u'); i.focus(); i.value = '1.5';
    patchUvPanel(root, s);
    expect(i.value).toBe('1.5');
    root.remove();
  });

  it('is rendered in the UV view of the dock and patched in place by setUv', () => {
    const dockEl = document.createElement('div'); document.body.append(dockEl);
    const view: EditViewState = { ...OFF_VIEW, phase: 'active', trianglesBefore: 30, trianglesAfter: 30 };
    const dock = createEditorDock({}, dockEl, null);
    dock.setViewMode('uv', view);
    dock.open(view);
    dock.setUv(createUvEditState(facts), view);
    const before = dockEl.querySelector('#uv-scale-u');
    expect(before).not.toBeNull();
    dock.setUv({ ...createUvEditState(facts), transform: { scaleU: 3, scaleV: 3, rotationDeg: 0, offsetU: 0, offsetV: 0 } }, view);
    expect(dockEl.querySelector('#uv-scale-u')).toBe(before);
    expect((before as HTMLInputElement).value).toBe('3');
    dockEl.remove();
  });

  it('keeps the placeholder when no UV state is given', () => {
    const view: EditViewState = { ...OFF_VIEW, phase: 'active', trianglesBefore: 30, trianglesAfter: 30 };
    const el = renderEditorPanel({ view, mode: 'uv', target: { key: 'model', name: 'Whole model', reason: null, canConfirmWhole: false }, pending: 0 }, {});
    expect(el.querySelector('#editor-uv')).not.toBeNull();
  });
});

const matchResult: AutoMatchResult = {
  reference: { densityPxM: 512, source: 'default' },
  changed: [{ mesh: 0, name: 'Top', scaleU: 2, scaleV: 2, repeatSize: { u: 0.5, v: 0.5 } }],
  skipped: [{ mesh: 1, name: 'Leg', reason: 'The UV mapping looks baked or an atlas, so it was left alone.' }],
};

describe('UV panel Auto-match', () => {
  it('puts the button above a closed Advanced fold that holds the manual controls', () => {
    const onAutoMatch = vi.fn();
    const root = renderUvPanel(createUvEditState(facts), { onAutoMatch });
    const btn = root.querySelector<HTMLButtonElement>('#uv-auto-match')!;
    const adv = root.querySelector<HTMLDetailsElement>('#uv-advanced')!;
    expect(btn.textContent).toBe('Auto-match texture scale');
    expect(btn.compareDocumentPosition(adv) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(adv.open).toBe(false);
    for (const id of ['uv-scale-u', 'uv-scale-v', 'uv-lock', 'uv-rotation', 'uv-offset-u', 'uv-offset-v', 'uv-repeat-u', 'uv-repeat-v']) expect(adv.querySelector('#' + id), id).not.toBeNull();
    btn.click();
    expect(onAutoMatch).toHaveBeenCalledTimes(1);
  });

  it('renders reference, target, changed and skipped lines from a result', () => {
    const root = renderUvPanel(uvApplyMatch(createUvEditState(facts), matchResult, 0));
    expect(root.querySelector<HTMLElement>('#uv-match')!.hidden).toBe(false);
    expect(root.querySelector('#uv-match-reference')!.textContent).toContain('512 px/m (default 512 px/m)');
    expect(root.querySelector('#uv-match-target')!.textContent).toContain('50 × 50 cm');
    expect(root.querySelector('#uv-match-changed')!.textContent).toContain('Top');
    expect(root.querySelector('#uv-match-skipped')!.textContent).toContain('Leg: The UV mapping looks baked');
    expect(input(root, 'uv-scale-u').value).toBe('2');
  });

  it('keeps a manual change over the matched value', () => {
    const matched = uvApplyMatch(createUvEditState(facts), matchResult, 0);
    expect(matched.match!.manualOverride).toBe(false);
    const manual = uvSetScale(matched, 'u', 5);
    expect(manual.transform.scaleU).toBe(5);
    expect(manual.match!.manualOverride).toBe(true);
    const root = renderUvPanel(manual);
    expect(root.querySelector('#uv-match-manual')).not.toBeNull();
  });
});
