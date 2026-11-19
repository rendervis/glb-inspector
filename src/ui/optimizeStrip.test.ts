// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import indexHtml from '../../index.html?raw';
import { DEFAULT_STRIP_OPTIONS, optionsKey } from '../optimize/stripOptions';
import { renderOptimizeStrip, type OptimizeStripCallbacks } from './optimizeStrip';
import { deriveStripModel, type StripModel, type StripState } from './optimizeStripModel';
import { done, outcome, running, stripState, verification } from './stripTestKit';

const callbacks = (): OptimizeStripCallbacks => ({ onCleanup: vi.fn(), onResize: vi.fn(), onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn() });
const mount = (over: Partial<StripState> = {}, patch: Partial<StripModel> = {}, cb = callbacks()) => {
  const root = document.createElement('div');
  document.body.append(root);
  renderOptimizeStrip(root, { ...deriveStripModel(stripState(over)), ...patch }, cb);
  return { root, cb };
};
const key = optionsKey(DEFAULT_STRIP_OPTIONS);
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
  it('shows the title, automatic cleanup, the texture-resolution choice with a tooltip, the estimate and a collapsed Advanced region', () => {
    const { root } = mount();
    expect(root.querySelector('#strip-title')!.textContent).toBe('Reduce file size');
    expect(root.querySelector('.strip__eyebrow')!.textContent).toBe('Rescue Lab');
    expect(root.querySelector('#opt-cleanup')).toBeNull(); // cleanup is automatic; its switches are in Advanced
    expect(root.querySelector<HTMLSelectElement>('#opt-resize')!.value).toBe('keep');
    expect(root.querySelector('#opt-resize-info')!.getAttribute('aria-describedby')).toBe('opt-resize-tip');
    expect(root.querySelector('#opt-resize-tip')!.getAttribute('role')).toBe('tooltip');
    expect(root.querySelector('#opt-comparison')).toBeNull(); // the table appears only with measured values
    expect(root.querySelector('#opt-estimate [data-row="fileBytes"]')).not.toBeNull();
    expect(root.querySelector('#opt-preview')!.textContent).toBe('Create optimized copy');
    expect(root.querySelector('#opt-download')!.textContent).toBe('Download optimized GLB');
    expect(root.querySelector('#opt-advanced')!.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector('#opt-advanced-body')!.hasAttribute('hidden')).toBe(true);
  });
  it('labels estimated values as estimates, visibly', () => {
    const { root } = mount({ options: { ...DEFAULT_STRIP_OPTIONS, resize: 512 } });
    expect(root.querySelector('#opt-estimate [data-row="textureBytes"] dt')!.textContent).toBe('Estimated texture data');
    expect(root.querySelector('#opt-estimate [data-row="textureBytes"] [data-estimate="true"]')!.textContent!.startsWith('~')).toBe(true);
    expect(root.querySelector('#opt-estimate-note')!.textContent).toMatch(/measured when you create the optimized copy/);
  });
  it('reports dropdown changes through the callbacks', () => {
    const { root, cb } = mount();
    const resize = root.querySelector<HTMLSelectElement>('#opt-resize')!;
    resize.value = '1024';
    resize.dispatchEvent(new Event('change'));
    expect(cb.onResize).toHaveBeenCalledWith(1024);
  });
  it('disables resizing with the reason when the browser cannot do it, but keeps cleanup available', () => {
    const { root } = mount({ resize: { status: 'unavailable', reason: 'OffscreenCanvas is not available in this browser.' } });
    expect(root.querySelector('#opt-resize-note')!.textContent).toContain('Resizing is unavailable: OffscreenCanvas');
    expect(root.querySelector<HTMLSelectElement>('#opt-resize')!.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('#opt-preview')!.disabled).toBe(false); // cleanup alone can still run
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
    renderOptimizeStrip(root, { ...deriveStripModel(stripState()), focus: 'resize-select' }, callbacks());
    expect(document.activeElement?.id).toBe('opt-resize');
  });
});
