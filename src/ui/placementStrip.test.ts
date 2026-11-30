// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Bounds } from '../analysis/types';
import { DEFAULT_STRIP_OPTIONS, optionsKey, type StripOptions } from '../optimize/stripOptions';
import { renderOptimizeStrip, type OptimizeStripCallbacks } from './optimizeStrip';
import { deriveStripModel, focusAfter, PLACEMENT_UNMEASURED, type PlacementState, type StripState } from './optimizeStripModel';
import { KEY, stripState } from './stripTestKit';

const bounds = (min: [number, number, number], max: [number, number, number], approximate = false): Bounds => ({ min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]], approximate, units: 'm' });
const ok = (b: Bounds | null, over: Partial<PlacementState> = {}): PlacementState => ({ bounds: b, refusal: null, fails: { floor: false, scale: false }, ...over });
const ON_FLOOR = bounds([-0.5, 0, -0.25], [0.5, 1, 0.25]);
const LIFTED = bounds([-0.5, 0.4, -0.25], [0.5, 1.4, 0.25]);
const X100 = bounds([-90, 0, -45], [90, 85, 45]);
const X100_LIFTED = bounds([-90, 20, -45], [90, 105, 45]);
const model = (over: Partial<StripState>) => deriveStripModel(stripState({ advancedOpen: true, ...over }));
const callbacks = (): OptimizeStripCallbacks => ({ onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn(), onPlacement: vi.fn(), onRevealPlacement: vi.fn() });
const mount = (over: Partial<StripState>, cb = callbacks()) => {
  const root = document.createElement('div');
  document.body.append(root);
  renderOptimizeStrip(root, model(over), cb);
  return { root, cb };
};

describe('placement choices in the strip', () => {
  it('are hidden for a model already on the floor and in metres', () => {
    const { root } = mount({ placementState: ok(ON_FLOOR) });
    expect(root.querySelector('#opt-placement')).toBeNull();
    expect(root.querySelector('#opt-placement-line')).toBeNull();
    expect(model({ placementState: ok(ON_FLOOR) }).placement.kind).toBe('hidden');
  });

  it('offer no floor checkbox and no preselection for a lifted model', () => {
    const { root } = mount({ placementState: ok(LIFTED) });
    expect(root.querySelector('#opt-place-floor')).toBeNull();
    expect(root.querySelector('#opt-place-units')).toBeNull();
    expect(root.textContent).not.toContain('Only the top-level transforms change');
    expect(model({ placementState: ok(LIFTED) }).placement.kind).toBe('hidden');
  });

  it('list the unit candidates of a x100 model with their resulting sizes, "No change" selected', () => {
    const { root } = mount({ placementState: ok(X100) });
    const select = root.querySelector<HTMLSelectElement>('#opt-place-units')!;
    const labels = [...select.options].map((o) => o.textContent);
    expect(labels[0]).toBe('No change');
    expect(labels).toContain('Centimetres \u2192 metres: 1.80 \u00d7 0.85 \u00d7 0.90 m');
    expect(select.value).toBe('none');
  });

  it('show the refusal instead of the controls for an animated root', () => {
    const reason = 'An animation moves the top-level part "Root", so moving it would conflict with the animation.';
    const { root } = mount({ placementState: ok(LIFTED, { refusal: reason }) });
    expect(root.querySelector('#opt-placement-note')!.textContent).toBe(reason);
    expect(root.querySelector('#opt-place-floor')).toBeNull();
    expect(root.querySelector('#opt-place-units')).toBeNull();
  });

  it('say the bounds could not be measured when they are approximate or missing', () => {
    for (const b of [null, bounds([0, 1, 0], [1, 2, 1], true)]) {
      expect(mount({ placementState: ok(b) }).root.querySelector('#opt-placement-note')!.textContent).toBe(PLACEMENT_UNMEASURED);
    }
  });

  it('Fix units sends the new choice shape and the checkbox no longer exists', () => {
    const units = mount({ placementState: ok(X100) });
    expect(units.root.querySelector('#opt-place-floor')).toBeNull();
    const select = units.root.querySelector<HTMLSelectElement>('#opt-place-units')!;
    select.value = '0.01';
    select.dispatchEvent(new Event('change'));
    expect(units.cb.onPlacement).toHaveBeenCalledWith({ anchor: { kind: 'keep' }, move: [0, 0, 0], unitFactor: 0.01 });
  });

  it('Fix units keeps the chosen anchor and move when it fires', () => {
    const options: StripOptions = { ...DEFAULT_STRIP_OPTIONS, placement: { anchor: { kind: 'floor' }, move: [1, 0, 2], unitFactor: null } };
    const { root, cb } = mount({ options, placementState: ok(X100) });
    const select = root.querySelector<HTMLSelectElement>('#opt-place-units')!;
    select.value = '0.01';
    select.dispatchEvent(new Event('change'));
    expect(cb.onPlacement).toHaveBeenCalledWith({ anchor: { kind: 'floor' }, move: [1, 0, 2], unitFactor: 0.01 });
  });

  it('reflect options.placement, and it changes the options key', () => {
    const chosen: StripOptions = { ...DEFAULT_STRIP_OPTIONS, placement: { anchor: { kind: 'keep' }, move: [0, 0, 0], unitFactor: 0.01 } };
    expect(optionsKey(chosen, KEY)).not.toBe(optionsKey(DEFAULT_STRIP_OPTIONS, KEY));
    const anchored: StripOptions = { ...DEFAULT_STRIP_OPTIONS, placement: { anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor: null } };
    expect(optionsKey(anchored, KEY)).not.toBe(optionsKey(DEFAULT_STRIP_OPTIONS, KEY));
    const { root } = mount({ options: chosen, placementState: ok(X100_LIFTED) });
    expect(root.querySelector<HTMLSelectElement>('#opt-place-units')!.value).toBe('0.01');
    expect(root.querySelector('#opt-place-floor')).toBeNull();
  });

  it('show a units-only strip line when the scale rule fails, with a button that reveals Fix units', () => {
    const { root, cb } = mount({ destination: { id: 'amazon' }, advancedOpen: false, placementState: ok(X100, { fails: { floor: false, scale: true } }) });
    expect(root.querySelector('#opt-placement-line')!.textContent).toContain('This model is not in metres \u2014 see Fix units in Advanced.');
    const button = root.querySelector<HTMLButtonElement>('#opt-placement-reveal')!;
    expect(button.textContent).toBe('Show Fix units');
    button.click();
    expect(cb.onRevealPlacement).toHaveBeenCalled();
  });

  it('show no "not on the floor" line; a failing floor rule gives the neutral hint instead', () => {
    const failing = ok(LIFTED, { fails: { floor: true, scale: false } });
    const { root } = mount({ destination: { id: 'amazon' }, advancedOpen: false, placementState: failing });
    expect(root.querySelector('#opt-placement-line')).toBeNull();
    expect(root.querySelector('#opt-placement-reveal')).toBeNull();
    expect(root.querySelector('#opt-floor-hint')!.textContent).toContain('The model\'s lowest point is not at Y = 0. The Floor anchor puts its bottom centre at the origin.');
    expect(root.querySelector('#opt-floor-hint-reveal')).not.toBeNull();
    expect(root.querySelector('#opt-place-floor')).toBeNull();
    expect(model({ placementState: failing }).placement.kind).toBe('hidden');
  });

  it('show the floor hint only when the floor rule fails, and not for Wall or Ceiling anchors', () => {
    expect(mount({ placementState: ok(LIFTED) }).root.querySelector('#opt-floor-hint')).toBeNull();
    const failing = ok(LIFTED, { fails: { floor: true, scale: false } });
    expect(mount({ placementState: failing }).root.querySelector('#opt-floor-hint')).not.toBeNull();
    for (const kind of ['wall', 'ceiling'] as const) {
      const options: StripOptions = { ...DEFAULT_STRIP_OPTIONS, placement: { anchor: { kind }, move: [0, 0, 0], unitFactor: null } };
      expect(mount({ options, placementState: failing }).root.querySelector('#opt-floor-hint')).toBeNull();
    }
  });

  it('show no strip line when the rule passes, and focus goes to the first control', () => {
    expect(model({ placementState: ok(LIFTED) }).placementLine).toBeNull();
    expect(focusAfter('placement-options', model({ placementState: ok(LIFTED) }))).toBe('status');
    expect(focusAfter('placement-options', model({ placementState: ok(X100, { fails: { floor: false, scale: true } }) }))).toBe('placement-units');
    expect(focusAfter('placement-options', model({ placementState: ok(bounds([-1, 0, -1], [1, 0.0001, 1])) }))).toBe('status');
  });
});
