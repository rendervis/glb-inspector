// @vitest-environment jsdom
// The "Reduce file size" strip: measured result first, preservation proof from the real checks, the budget controls,
// an honest not-smaller result, and the original kept when no copy saved space.
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STRIP_OPTIONS, optionsKey, type StripOptions } from '../optimize/stripOptions';
import type { SemanticReport } from '../optimize/semantics';
import type { BudgetOutcome } from '../optimize/session';
import { renderOptimizeStrip } from './optimizeStrip';
import { deriveStripModel, type StripState } from './optimizeStripModel';
import { done, stripState, verification, KEY } from './stripTestKit';

const cb = () => ({ onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn(), onBudgetFloor: vi.fn() });
const mount = (over: Partial<StripState>, callbacks = cb()) => { const root = document.createElement('div'); document.body.append(root); renderOptimizeStrip(root, deriveStripModel(stripState(over)), callbacks); return { root, callbacks }; };
const allChecks = (status: 'preserved' | 'changed' = 'preserved'): SemanticReport => ({ checks: ['hierarchy', 'parts', 'scenes', 'transforms', 'material-identity', 'materials', 'variants', 'geometry', 'attributes'].map((id) => ({ id, title: id, status: id === 'materials' ? status : 'preserved', details: status === 'changed' && id === 'materials' ? ['x'] : [] })), removed: { materials: 1, meshes: 0, textures: 0, images: 0, accessors: 0 }, allPreserved: status === 'preserved' });
function verifiedCopy(original: number, optimized: number, opts: { options?: StripOptions; budget?: BudgetOutcome; semantics?: SemanticReport } = {}): Partial<StripState> {
  const v = verification(original, optimized);
  const s = { ...v, semantics: opts.semantics ?? allChecks(), measurements: { validator: { errorOccurrences: [], truncated: false } } as never };
  const st = done(s);
  if (st.status === 'done') { st.result.output = new Uint8Array(optimized); if (opts.budget) st.result.budget = opts.budget; }
  const options = opts.options ?? DEFAULT_STRIP_OPTIONS;
  return { state: st, copyKey: optionsKey(options, KEY), options, variant: 'optimized', originalHasVariants: true };
}

describe('the measured result dominates after a run', () => {
  it('"Original size \u2192 Optimized size \u00b7 X% smaller", the measured table, Download optimized GLB as the amber action', () => {
    const { root } = mount(verifiedCopy(850_000, 469_000));
    expect(root.querySelector('#opt-result')!.textContent).toBe('830.1 KiB \u2192 458.0 KiB \u00b7 44.8% smaller');
    expect(root.querySelector('#opt-column')!.textContent).toBe('Optimized');
    expect(root.querySelector('#opt-estimate')).toBeNull(); // no estimate beside a measured result
    const download = root.querySelector<HTMLButtonElement>('#opt-download')!;
    expect(download.textContent).toBe('Download optimized GLB');
    expect(download.classList.contains('btn--primary')).toBe(true);
    expect(root.querySelector('#opt-preview')!.classList.contains('btn--primary')).toBe(false);
  });
  it('the preservation proof shows each real result, with distinct statuses', () => {
    const { root } = mount(verifiedCopy(850_000, 469_000));
    const items = [...root.querySelectorAll<HTMLElement>('#opt-proof li')].map((li) => [li.dataset.proof, li.dataset.status, li.textContent]);
    expect(items.map((i) => i[0])).toEqual(['parts', 'materials', 'variants', 'geometry', 'validator']);
    expect(items.every((i) => i[1] === 'preserved')).toBe(true);
    expect(items[0]![2]).toMatch(/Parts and hierarchy preserved/);
  });
  it('variants are "not applicable" for a file without variants, never a green tick', () => {
    const { root } = mount({ ...verifiedCopy(850_000, 469_000), originalHasVariants: false });
    expect(root.querySelector<HTMLElement>('#opt-proof [data-proof="variants"]')!.dataset.status).toBe('not-applicable');
  });
  it('a copy that is not smaller is said plainly and explained, never shown as a reduction', () => {
    const { root } = mount(verifiedCopy(1000, 1010));
    expect(root.querySelector('#opt-result')!.textContent).toBe('1000 B \u2192 1010 B \u00b7 not smaller (1% larger)');
    expect(root.querySelector('#opt-result')!.classList.contains('strip__result--smaller')).toBe(false);
    expect(root.querySelector('#opt-explain')!.textContent).toMatch(/not smaller than the original/);
  });
  it('the status line does not call a not-smaller copy a success', () => {
    const model = deriveStripModel(stripState(verifiedCopy(1000, 1010)));
    expect(model.status.text).toMatch(/not smaller than the original/);
    expect(model.status.text).not.toMatch(/Copy ready \u2014 previewing/);
    expect(model.status.tone).toBe('');
    expect(deriveStripModel(stripState(verifiedCopy(1000, 900))).status.text).toBe('Copy ready \u2014 previewing optimized model');
  });
  it('D1: a verified copy that only moves the model says so plainly, and Download is enabled', () => {
    const s = verifiedCopy(1000, 1010);
    if (s.state?.status === 'done') s.state.result.report = { applied: [], resizedImages: [], placement: { factor: 1, offset: [0, -0.5, 0] } } as never;
    const model = deriveStripModel(stripState(s));
    expect(model.status.text).toBe('The copy is not smaller (1000 B \u2192 1010 B) because it only changes position; it was verified and can be downloaded.');
    expect(model.actions.download.enabled).toBe(true);
  });
  it('before any run: the size breakdown, ghost data and a labelled estimate, and "Create optimized copy" is the amber action', () => {
    const { root } = mount({ breakdown: { totalBytes: 850_000, imageBytes: 825_000, otherBytes: 25_000, imageCount: 3, sharedImages: 0, repeatedInJson: 0, complete: true, notes: [] }, ghost: '1 unused material: data nothing in the file refers to.' });
    expect([...root.querySelectorAll('#opt-breakdown dt')].map((d) => d.firstChild!.textContent)).toEqual(['File size', 'Embedded images', 'Other model data']);
    expect(root.querySelector('#opt-breakdown')!.textContent).toMatch(/geometry, animation, JSON and the GLB container/);
    expect(root.querySelector('#opt-ghost')!.textContent).toMatch(/^Ghost data: 1 unused material/);
    expect(root.querySelector('#opt-preview')!.classList.contains('btn--primary')).toBe(true);
    expect(root.querySelector('#opt-result')).toBeNull();
  });
  it('an incomplete breakdown says so', () => {
    const { root } = mount({ breakdown: { totalBytes: 1000, imageBytes: 100, otherBytes: 900, imageCount: 2, sharedImages: 0, repeatedInJson: 0, complete: false, notes: ['image 1: not embedded in the file'] } });
    expect(root.querySelector('#opt-breakdown-note')!.textContent).toMatch(/incomplete: image 1: not embedded/);
  });
});

describe('the strip follows Budgets', () => {
  it('has no budget checkbox and no maximum-size field; it shows the lowest allowed resolution with the loss-of-detail note', () => {
    const { root, callbacks } = mount({ advancedOpen: true });
    expect(root.querySelector('#opt-budget')).toBeNull();
    expect(root.querySelector('#opt-budget-max')).toBeNull();
    expect(root.querySelector('#opt-resize')).toBeNull();
    expect(root.querySelector('label[for="opt-budget-floor"]')!.textContent).toBe('Lowest allowed texture resolution');
    expect(root.querySelector('#opt-budget-note')!.textContent).toMatch(/loses detail/);
    const floor = root.querySelector<HTMLSelectElement>('#opt-budget-floor')!;
    expect(floor.value).toBe('1024');
    floor.value = '512';
    floor.dispatchEvent(new Event('change'));
    expect(callbacks.onBudgetFloor).toHaveBeenCalledWith(512);
  });
  it('Create is enabled when the planner has an attempt, and disabled with the planner reason when it has none', () => {
    expect(mount({}).root.querySelector<HTMLButtonElement>('#opt-preview')!.disabled).toBe(false);
    const none = mount({ options: { ...DEFAULT_STRIP_OPTIONS, dedup: false, prune: false, encode: false, floor: 'keep' } }).root;
    expect(none.querySelector<HTMLButtonElement>('#opt-preview')!.disabled).toBe(true);
    expect(none.querySelector('#opt-preview-why')!.textContent).toMatch(/resizing is not allowed/);
  });  it('a met target and a missed target are both stated, with the attempts in "What was done"', () => {
    const opts: StripOptions = { ...DEFAULT_STRIP_OPTIONS, floor: 512 };
    const att = (i: number, side: number | null, size: number, met: boolean) => ({ index: i, label: side ? `Cleanup + textures at most ${side} px` : 'Cleanup only (texture resolution kept)', maxSide: side, outcome: 'verified' as const, outputBytes: size, metTarget: met, smallerThanOriginal: true, resizedImages: side ? 1 : 0, reason: null });
    const met = mount(verifiedCopy(850_000, 400_000, { options: opts, budget: { targetBytes: 500_000, originalBytes: 850_000, met: true, chosen: 1, attempts: [att(0, null, 800_000, false), att(1, 1024, 400_000, true)] } })).root;
    expect(met.querySelector('#opt-target')!.textContent).toBe('Target 488.3 KiB met');
    expect(met.querySelector('#opt-explain')!.textContent).toMatch(/Attempt 2, Cleanup \+ textures at most 1024 px: verified, 390\.6 KiB \(meets the target\)/);
    const missed = mount(verifiedCopy(850_000, 600_000, { options: opts, budget: { targetBytes: 500_000, originalBytes: 850_000, met: false, chosen: 1, attempts: [att(0, null, 800_000, false), att(1, 512, 600_000, false)] } })).root;
    expect(missed.querySelector('#opt-target')!.textContent).toBe('Target 488.3 KiB not met. This is the smallest verified copy that was made.');
    expect(missed.querySelector('#opt-target')!.classList.contains('strip__target--missed')).toBe(true);
  });
  it('when no copy was smaller, the original is kept as the best version and nothing can be downloaded', () => {
    const budget: BudgetOutcome = { targetBytes: 100_000, originalBytes: 850_000, met: false, chosen: null, attempts: [{ index: 0, label: 'Cleanup only (texture resolution kept)', maxSide: null, outcome: 'verified', outputBytes: 851_000, metTarget: false, smallerThanOriginal: false, resizedImages: 0, reason: null }] };
    const { root } = mount({ options: { ...DEFAULT_STRIP_OPTIONS, floor: 'keep' }, state: { status: 'unchanged', images: [], kept: null, reasons: ['No verified copy was smaller than the original, so the original is kept as the best version.'], budget } });
    expect(root.querySelector('#opt-result')!.textContent).toMatch(/original kept/);
    expect(root.querySelector('#opt-target')!.textContent).toMatch(/the original is the best version/);
    expect(root.querySelector<HTMLButtonElement>('#opt-download')!.disabled).toBe(true);
    expect(root.querySelector('#opt-proof')).toBeNull(); // no copy, so nothing is claimed as preserved
  });
});