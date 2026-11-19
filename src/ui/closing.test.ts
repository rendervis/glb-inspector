// @vitest-environment jsdom
// Closing round for 0.5.0: F2 (Create must follow the ACTIVE budget plan, not the hidden normal-mode options) and F4 (texts
// follow the real state: rendering, enabled cleanup options, the new name, and the reason a target cannot be reached).
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STRIP_OPTIONS, type StripOptions } from '../optimize/stripOptions';
import { explainResult, type ExplainInput } from '../optimize/reduce';
import type { BudgetOutcome } from '../optimize/session';
import { ORIGINAL_CONTEXT_NOTE } from './inspectorView';
import { renderOptimizeStrip } from './optimizeStrip';
import { copyOnScreen, deriveStripModel } from './optimizeStripModel';
import { row, stripState } from './stripTestKit';

const budget = (over: Partial<NonNullable<StripOptions['budget']>> = {}): StripOptions['budget'] => ({ enabled: true, maxBytes: 500_000, floor: 512, ...over });
const opts = (over: Partial<StripOptions> = {}): StripOptions => ({ ...DEFAULT_STRIP_OPTIONS, budget: budget(), ...over });
const bigRows = [row(0, { width: 1024, height: 1024 }), row(1, { width: 512, height: 512 })];
const smallRows = [row(0, { width: 512, height: 512 }), row(1, { width: 256, height: 256 })];
const cleanupOff = { dedup: false, prune: false };

describe('F2: Create follows the active budget plan', () => {
  it('both cleanup switches off + budget on + a resize the budget allows: Create is AVAILABLE (resize "keep" in normal mode is irrelevant)', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, options: opts({ ...cleanupOff, resize: 'keep' }) }));
    expect(m.actions.preview).toEqual({ enabled: true, why: null });
  });
  it('the same state with the budget OFF still needs a cleanup option or a smaller size (normal mode unchanged)', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, options: { ...DEFAULT_STRIP_OPTIONS, ...cleanupOff } }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/Choose a cleanup option or a smaller texture size/);
  });
  it('cleanup off and resizing not allowed ("Do not resize textures"): disabled, with the budget\'s own reason', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, options: opts({ ...cleanupOff, budget: budget({ floor: 'keep' }) }) }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/cleanup is off and resizing is not allowed/i);
  });
  it('cleanup off and every texture already at or below the lowest allowed resolution: disabled, and it says why', () => {
    const m = deriveStripModel(stripState({ rows: smallRows, options: opts({ ...cleanupOff }) }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/no texture is larger than the lowest allowed resolution/i);
  });
  it('cleanup ON with nothing to resize stays available (cleanup alone can help)', () => {
    expect(deriveStripModel(stripState({ rows: smallRows, options: opts() })).actions.preview.enabled).toBe(true);
  });
  it('a budget without a size stays blocked by the missing size, not by the plan', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, options: opts({ budget: budget({ maxBytes: null }) }) }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/Enter the maximum file size/);
  });
});

describe('F4: the description of cleanup follows the options that are really on', () => {
  const text = (o: Partial<StripOptions>) => deriveStripModel(stripState({ options: { ...DEFAULT_STRIP_OPTIONS, ...o } })).cleanupText;
  it('both on: ghost data removed and identical data stored once', () => {
    expect(text({ dedup: true, prune: true })).toMatch(/ghost data.*removed/i);
    expect(text({ dedup: true, prune: true })).toMatch(/identical data is stored once/i);
  });
  it('only ghost data: it does not claim that duplicates are shared', () => {
    expect(text({ dedup: false, prune: true })).toMatch(/ghost data.*removed/i);
    expect(text({ dedup: false, prune: true })).not.toMatch(/stored once/i);
    expect(text({ dedup: false, prune: true })).toMatch(/not shared/i);
  });
  it('only sharing: it does not claim that ghost data is removed', () => {
    expect(text({ dedup: true, prune: false })).toMatch(/identical data is stored once/i);
    expect(text({ dedup: true, prune: false })).toMatch(/ghost data is kept/i);
  });
  it('both off: it says cleanup is off and nothing is removed or shared', () => {
    const t = text({ dedup: false, prune: false });
    expect(t).toMatch(/cleanup is off/i);
    expect(t).not.toMatch(/removed\./);
    expect(t).toMatch(/Parts, materials, variants, names and animations are kept/);
  });
  it('it is what the strip shows', () => {
    const root = document.createElement('div');
    document.body.append(root);
    renderOptimizeStrip(root, deriveStripModel(stripState({ options: { ...DEFAULT_STRIP_OPTIONS, dedup: false, prune: false } })), { onResize: vi.fn(), onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn() });
    expect(root.querySelector('.strip__sub')!.textContent).toMatch(/cleanup is off/i);
    expect(root.querySelector('.strip__sub')!.textContent).not.toMatch(/Cleanup runs automatically/);
  });
});

describe('F4: nothing says the copy is on screen without a working 3D view', () => {
  it('copyOnScreen is true only for the optimized variant, with a copy, while a view is really drawing', () => {
    expect(copyOnScreen('optimized', true, true)).toBe(true);
    expect(copyOnScreen('optimized', true, false)).toBe(false); // WebGL missing or context lost
    expect(copyOnScreen('original', true, true)).toBe(false);
    expect(copyOnScreen('optimized', false, true)).toBe(false);
  });
});

describe('F4: names and reasons', () => {
  it('the original-context note names "Reduce file size", not the old panel name', () => {
    expect(ORIGINAL_CONTEXT_NOTE).toContain('Reduce file size');
    expect(ORIGINAL_CONTEXT_NOTE).not.toContain('Optimize a copy');
    expect(ORIGINAL_CONTEXT_NOTE).not.toMatch(/on screen/);
  });
  const missed: BudgetOutcome = { targetBytes: 100_000, originalBytes: 900_000, met: false, chosen: 0, attempts: [{ index: 0, label: 'Cleanup only', maxSide: null, outcome: 'verified', outputBytes: 880_000, metTarget: false, smallerThanOriginal: true, resizedImages: 0, reason: null }] };
  const base: ExplainInput = { applied: ['prune'], removed: null, images: [], budget: missed, floor: 1024, breakdown: { totalBytes: 880_000, imageBytes: 860_000, otherBytes: 20_000, imageCount: 2, sharedImages: 0, repeatedInJson: 0, complete: true, notes: [] }, smaller: true, largestSide: 1024 };
  it('target missed because every texture is already at or below the lowest allowed resolution: it says so', () => {
    const lines = explainResult(base).join('\n');
    expect(lines).toMatch(/Every texture is already at or below the lowest resolution you allowed \(1024 px\)/);
    expect(lines).toMatch(/no resolution reduction/i);
    expect(lines).not.toMatch(/geometry/i);
  });
  it('when a texture IS above the lowest allowed resolution that sentence does not appear', () => {
    expect(explainResult({ ...base, largestSide: 2048 }).join('\n')).not.toMatch(/already at or below the lowest resolution/);
  });
  it('an original that already meets the target is shown with that exact sentence', () => {
    const met: BudgetOutcome = { ...missed, targetBytes: 1_000_000, met: true, chosen: null };
    const m = deriveStripModel(stripState({ options: opts({ budget: budget({ maxBytes: 1_000_000 }) }), state: { status: 'unchanged', images: [], kept: null, reasons: ['Original already meets the target (1.00 MiB); nothing was resized.'], budget: met } }));
    expect(m.result?.target).toEqual({ text: expect.stringMatching(/^Original already meets the target/), met: true });
  });
});