// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import indexHtml from '../../index.html?raw';
import { DEFAULT_STRIP_OPTIONS, optionsKey } from '../optimize/stripOptions';
import { renderOptimizeStrip, type OptimizeStripCallbacks } from './optimizeStrip';
import { deriveStripModel, type StripModel, type StripState } from './optimizeStripModel';
import { done, outcome, running, stripState, verification, KEY, kitEstimate, TEST_BUDGETS } from './stripTestKit';

const callbacks = (): OptimizeStripCallbacks => ({ onCleanup: vi.fn(), onBudgetFloor: vi.fn(), onEditBudgets: vi.fn(), onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn() });
const mount = (over: Partial<StripState> = {}, patch: Partial<StripModel> = {}, cb = callbacks()) => {
  const root = document.createElement('div');
  document.body.append(root);
  renderOptimizeStrip(root, { ...deriveStripModel(stripState(over)), ...patch }, cb);
  return { root, cb };
};
const key = optionsKey(DEFAULT_STRIP_OPTIONS, KEY);
const verified = (over: Partial<StripState> = {}) => ({ state: done(verification(2000, 1000)), copyKey: key, ...over });

describe('the strip in the page', () => {
  const doc = new DOMParser().parseFromString(indexHtml, 'text/html');
  it('is always visible, after the workspace, and the old collapsible panel is gone', () => {
    const strip = doc.getElementById('optimize-strip')!;
    expect(strip.hasAttribute('hidden')).toBe(false);
    expect(doc.getElementById('strip-body')).not.toBeNull();
    const kids = [...doc.getElementById('app')!.children].map((c) => c.id);
    expect(kids.indexOf('optimize-strip')).toBeGreaterThan(kids.indexOf('workspace'));
    for (const id of ['optimize', 'optimize-toggle', 'optimize-body', 'optimize-summary']) expect(doc.getElementById(id), id).toBeNull();
  });
});

describe('without a ready model', () => {
  it('disables every control and says why', () => {
    const { root } = mount({ availability: { ok: false, reason: 'Open a model first.' } });
    expect(root.querySelector('#opt-status')!.textContent).toBe('Open a model first.');
    for (const c of root.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('select, input, #opt-preview, #opt-download, #opt-discard')) expect(c.disabled, c.id).toBe(true);
    expect(root.querySelector('#opt-preview-why')!.textContent).toBe('Open a model first.');
  });
});

describe('layout of the strip', () => {
  it('shows the title, automatic cleanup, the lowest-allowed-resolution choice with a tooltip, the estimate and a collapsed Advanced region', () => {
    const { root } = mount();
    expect(root.querySelector('#strip-title')!.textContent).toBe('Reduce file size');
    expect(root.querySelector('.strip__eyebrow')!.textContent).toBe('Rescue Lab');
    expect(root.querySelector('#opt-cleanup')).toBeNull(); // cleanup is automatic; its switches are in Advanced
    expect(root.querySelector('#opt-budget-floor')).toBeNull(); // the lowest allowed resolution lives in Advanced
    expect(root.querySelector('#opt-comparison')).toBeNull(); // the table appears only with measured values
    expect(root.querySelector('#opt-estimate [data-row="fileBytes"]')).not.toBeNull();
    expect(root.querySelector('#opt-preview')!.textContent).toBe('Create optimized copy');
    expect(root.querySelector('#opt-download')!.textContent).toBe('Download optimized GLB');
    expect(root.querySelector('#opt-advanced')!.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector('#opt-advanced-body')!.hasAttribute('hidden')).toBe(true);
  });
  it('shows the target line and an Edit budgets button that calls the callback', () => {
    const { root, cb } = mount({ destination: { id: 'shopify' }, budgets: { ...TEST_BUDGETS, fileSizeMiB: 4 } });
    expect(root.querySelector('#opt-target-line')!.textContent).toContain('Target: 4.00 MiB from Budgets (Shopify)');
    expect(root.querySelector('#opt-cap-line')).toBeNull();
    const edit = root.querySelector<HTMLButtonElement>('#opt-edit-budgets')!;
    expect(edit.type).toBe('button');
    edit.click();
    expect(cb.onEditBudgets).toHaveBeenCalledTimes(1);
  });
  it('shows the cap line when a texture is above the largest side', () => {
    const { root } = mount({ budgets: { ...TEST_BUDGETS, maxTextureDimension: 512 } });
    expect(root.querySelector('#opt-cap-line')!.textContent).toBe('Textures above 512 px are lowered to 512 px (Budgets).');
  });
  it('labels estimated values as estimates, visibly', () => {
    const { root } = mount({ estimate: kitEstimate(DEFAULT_STRIP_OPTIONS, new Map([[0, 512], [1, 512]])) });
    expect(root.querySelector('#opt-estimate [data-row="textureBytes"] dt')!.textContent).toBe('Estimated texture data');
    expect(root.querySelector('#opt-estimate [data-row="textureBytes"] [data-estimate="true"]')!.textContent!.startsWith('~')).toBe(true);
    expect(root.querySelector('#opt-estimate-note')!.textContent).toMatch(/measured when you create the optimized copy/);
  });
  it('reports dropdown changes through the callbacks', () => {
    const { root, cb } = mount({ advancedOpen: true });
    const floor = root.querySelector<HTMLSelectElement>('#opt-budget-floor')!;
    floor.value = '512';
    floor.dispatchEvent(new Event('change'));
    expect(cb.onBudgetFloor).toHaveBeenCalledWith(512);
  });
  it('disables resizing with the reason when the browser cannot do it, but keeps cleanup available', () => {
    const { root } = mount({ advancedOpen: true, resize: { status: 'unavailable', reason: 'OffscreenCanvas is not available in this browser.' } });
    expect(root.querySelector('#opt-resize-note')!.textContent).toContain('Resizing is unavailable: OffscreenCanvas');
    expect(root.querySelector<HTMLSelectElement>('#opt-budget-floor')!.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('#opt-preview')!.disabled).toBe(false); // cleanup alone can still run
  });
});

describe('texture resolution: Budgets line in the main column, lowest allowed resolution in Advanced', () => {
  const side = (n: number) => ({ ...TEST_BUDGETS, maxTextureDimension: n });
  it('the main column has a read-only Budgets line beside the target line and Edit budgets, and no floor select', () => {
    const { root } = mount({ budgets: side(2048) });
    const line = root.querySelector('#opt-texture-limit-line')!;
    expect(line.textContent).toBe('Textures: at most 2048 px (Budgets)');
    expect(line.querySelector('input, select, button')).toBeNull();
    expect(root.querySelector('#opt-target-line')!.parentElement).toBe(line.parentElement);
    expect(root.querySelector('#opt-edit-budgets')).not.toBeNull();
    expect(root.querySelector('#opt-budget-floor')).toBeNull();
  });
  it('#opt-budget-floor sits inside the Advanced body with its explanation and its label', () => {
    const { root } = mount({ advancedOpen: true });
    const floor = root.querySelector<HTMLSelectElement>('#opt-budget-floor')!;
    expect(root.querySelector('#opt-advanced-body')!.contains(floor)).toBe(true);
    expect(floor.value).toBe('1024');
    expect(root.querySelector('label[for="opt-budget-floor"]')!.textContent).toBe('Lowest allowed texture resolution');
    expect(root.querySelector('#opt-floor-explain')!.textContent).toMatch(/only when the copy is still above the file-size target, and never below this value/);
    expect(floor.getAttribute('aria-describedby')).toContain('opt-floor-explain');
    expect(root.querySelector('#opt-budget-floor-info')!.getAttribute('aria-describedby')).toBe('opt-budget-floor-tip');
    expect(root.querySelector('#opt-budget-floor-tip')!.getAttribute('role')).toBe('tooltip');
  });
  it('offers only options at most the Budgets side, plus "Do not resize textures"', () => {
    const values = (n: number) => [...mount({ advancedOpen: true, budgets: side(n) }).root.querySelectorAll<HTMLOptionElement>('#opt-budget-floor option')].map((o) => o.value);
    expect(values(1500)).toEqual(['1024', '512', 'keep']);
    expect(values(8192)).toEqual(['4096', '2048', '1024', '512', 'keep']);
    for (const n of [512, 1024, 2048]) expect(values(n).every((v) => v === 'keep' || Number(v) <= n)).toBe(true);
  });
  it('shows the clamp note and the lowered value when the stored floor is above the limit; no note otherwise', () => {
    const lowered = mount({ advancedOpen: true, budgets: side(512), options: { ...DEFAULT_STRIP_OPTIONS, floor: 1024 } }).root;
    expect(lowered.querySelector('#opt-floor-note')!.textContent).toBe('Lowest allowed resolution lowered to 512 px because Budgets allows at most 512 px.');
    expect(lowered.querySelector<HTMLSelectElement>('#opt-budget-floor')!.value).toBe('512');
    expect(mount({ advancedOpen: true, budgets: side(2048) }).root.querySelector('#opt-floor-note')).toBeNull();
  });
  it('is disabled while a run is in progress', () => {
    expect(mount({ advancedOpen: true, state: running([]) }).root.querySelector<HTMLSelectElement>('#opt-budget-floor')!.disabled).toBe(true);
    expect(mount({ advancedOpen: true }).root.querySelector<HTMLSelectElement>('#opt-budget-floor')!.disabled).toBe(false);
  });
});

describe('Advanced disclosure', () => {
  it('lists every texture with an enabled input and reports typing', () => {
    const { root, cb } = mount({ advancedOpen: true });
    expect(root.querySelector('#opt-advanced')!.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('[data-texture="0"]')!.textContent).toContain('1024 \u00d7 512');
    const input = root.querySelector<HTMLInputElement>('#opt-max-0')!;
    expect(input.disabled).toBe(false);
    input.value = '256';
    input.dispatchEvent(new Event('input'));
    expect(cb.onMax).toHaveBeenCalledWith(0, '256');
  });
  it('shows an invalid input with aria-invalid and a message', () => {
    const { root } = mount({ advancedOpen: true, inputs: new Map([[0, 'abc']]), errors: new Map([[0, 'Enter a whole number of pixels, for example 1024.']]) });
    expect(root.querySelector('#opt-max-0')!.getAttribute('aria-invalid')).toBe('true');
    expect(root.querySelector('#opt-max-0-error')!.textContent).toContain('whole number');
  });
  it('holds the cleanup switches (both on by default) and offers Discard', () => {
    const { root, cb } = mount({ advancedOpen: true, ...verified() });
    const dedup = root.querySelector<HTMLInputElement>('#opt-dedup')!;
    expect(dedup.checked).toBe(true);
    expect(root.querySelector<HTMLInputElement>('#opt-prune')!.checked).toBe(true);
    dedup.checked = false;
    dedup.dispatchEvent(new Event('change'));
    expect(cb.onOptions).toHaveBeenCalledWith({ dedup: false, prune: true });
    root.querySelector<HTMLButtonElement>('#opt-discard')!.click();
    expect(cb.onDiscard).toHaveBeenCalled();
  });
  it('renders the per-texture result cell', () => {
    const { root } = mount({ advancedOpen: true, state: { status: 'unchanged', images: [outcome(0, 'unchanged')], kept: null } });
    expect(root.querySelector('[data-texture="0"] .opt-result')!.textContent).toBe('Kept original: kept');
    expect(root.querySelector('[data-texture="1"] .opt-result')!.textContent).toBe('');
  });
  it('disables a texture that cannot be resized', () => {
    const { root } = mount({ advancedOpen: true, rows: [{ ...stripState().rows[0]!, resizable: false, reason: 'Only PNG and JPEG images can be resized.' }] });
    expect(root.querySelector<HTMLInputElement>('#opt-max-0')!.disabled).toBe(true);
    expect(root.querySelector('[data-texture="0"]')!.textContent).toContain('Only PNG and JPEG');
  });
});

describe('results', () => {
  it('a verified copy has an enabled Download, an Original/Optimized toggle and the preserved badge', () => {
    const { root, cb } = mount({ ...verified(), variant: 'optimized' });
    const download = root.querySelector<HTMLButtonElement>('#opt-download')!;
    expect(download.disabled).toBe(false);
    download.click();
    expect(cb.onDownload).toHaveBeenCalled();
    expect(root.querySelector<HTMLInputElement>('#opt-variant-optimized')!.checked).toBe(true);
    root.querySelector<HTMLInputElement>('#opt-variant-original')!.click();
    expect(cb.onVariant).toHaveBeenCalledWith('original');
    expect(root.querySelector('#opt-preserved')).not.toBeNull();
    expect(root.querySelector('#opt-status')!.textContent).toBe('Copy ready \u2014 previewing optimized model');
  });
  it('a copy that must not be downloaded has a disabled button and the reasons', () => {
    const { root } = mount({ state: done(verification(1000, 900, false)), copyKey: key });
    expect(root.querySelector<HTMLButtonElement>('#opt-download')!.disabled).toBe(true);
    expect(root.querySelector('#opt-download-why')!.textContent).toContain('Geometry data changed');
    expect(root.querySelector<HTMLInputElement>('#opt-variant-optimized')!.disabled).toBe(true);
    expect(root.querySelector('#opt-preserved')).toBeNull();
  });
  it('while running there is a progress bar and Cancel, and no enabled Download', () => {
    const { root, cb } = mount({ state: running([outcome(0, 'resized')]) });
    expect(root.querySelector<HTMLProgressElement>('#opt-progress')!.value).toBe(40);
    expect(root.querySelector<HTMLButtonElement>('#opt-preview')!.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('#opt-download')!.disabled).toBe(true);
    root.querySelector<HTMLButtonElement>('#opt-cancel')!.click();
    expect(cb.onCancel).toHaveBeenCalled();
  });
  it('Create optimized copy calls back when enabled', () => {
    const { root, cb } = mount();
    root.querySelector<HTMLButtonElement>('#opt-preview')!.click();
    expect(cb.onPreview).toHaveBeenCalled();
  });
});

describe('no out-of-scope controls', () => {
  it('has no control for geometry simplification, UV repair or topology repair', () => {
    for (const over of [{}, { state: running([]) }, verified()]) {
      const { root } = mount({ advancedOpen: true, ...over });
      const controls = [...root.querySelectorAll('button, input, select, textarea, a, label')].map((c) => `${c.id} ${c.textContent} ${c.getAttribute('aria-label') ?? ''}`).join(' | ');
      expect(controls).not.toMatch(/simplif|decimat|repair|topolog|reduce (polygons|triangles)|weld|uv unwrap/i);
    }
  });
  it('uses only native controls in reading order, with no positive tabindex', () => {
    const { root } = mount({ advancedOpen: true, ...verified() });
    expect([...root.querySelectorAll('[tabindex]')].every((e) => Number(e.getAttribute('tabindex')) <= 0)).toBe(true);
    expect([...root.querySelectorAll('button, input, select')].every((e) => ['BUTTON', 'INPUT', 'SELECT'].includes(e.tagName))).toBe(true);
  });
});

describe('focus', () => {
  it('keeps focus on the same control across a re-render', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const model = deriveStripModel(stripState({ advancedOpen: true }));
    renderOptimizeStrip(root, model, callbacks());
    root.querySelector<HTMLInputElement>('#opt-dedup')!.focus();
    renderOptimizeStrip(root, { ...model, advanced: { ...model.advanced, dedup: true } }, callbacks());
    expect(document.activeElement?.id).toBe('opt-dedup');
  });
  it('moves focus to the target the model names: Cancel when a run starts, the status as a fallback', () => {
    const root = document.createElement('div');
    document.body.append(root);
    renderOptimizeStrip(root, { ...deriveStripModel(stripState({ state: running([]) })), focus: 'cancel' }, callbacks());
    expect(document.activeElement?.id).toBe('opt-cancel');
    renderOptimizeStrip(root, { ...deriveStripModel(stripState({ state: { status: 'cancelled' } })), focus: 'preview' }, callbacks());
    expect(document.activeElement?.id).toBe('opt-preview');
    renderOptimizeStrip(root, { ...deriveStripModel(stripState({ state: { status: 'cancelled' } })), focus: 'status' }, callbacks());
    expect(document.activeElement?.id).toBe('opt-status');
    renderOptimizeStrip(root, { ...deriveStripModel(stripState({ advancedOpen: true })), focus: 'resize-select' }, callbacks());
    expect(document.activeElement?.id).toBe('opt-budget-floor');
  });
});

describe('optimization button label and replace note (R17.2, R17.4, R17.5)', () => {
  const NOTE = 'Replaces the current optimized copy.';
  const cases = [
    { name: 'Original shown, copy exists', over: { ...verified(), variant: 'original' as const }, label: 'Create optimized copy', note: true },
    { name: 'copy shown, copy exists', over: { ...verified(), variant: 'optimized' as const }, label: 'Optimize', note: false },
    { name: 'Original shown, no copy', over: { variant: 'original' as const }, label: 'Create optimized copy', note: false },
    { name: 'copy variant selected, no copy', over: { variant: 'optimized' as const }, label: 'Create optimized copy', note: false },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { root } = mount(c.over);
      const button = root.querySelector<HTMLButtonElement>('#opt-preview')!;
      const note = root.querySelector('#opt-replace-note');
      expect(button.textContent).toBe(c.label);
      expect(note?.textContent ?? null).toBe(c.note ? NOTE : null);
      expect(button.getAttribute('aria-describedby') ?? '').toContain(c.note ? 'opt-replace-note' : '');
      if (!c.note) expect(button.hasAttribute('aria-describedby') && button.getAttribute('aria-describedby')!.includes('opt-replace-note')).toBe(false);
    });
  }
});