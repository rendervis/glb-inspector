// @vitest-environment jsdom
// Closing round for 0.5.0: F2 (Create must follow the ACTIVE budget plan, not the hidden normal-mode options) and F4 (texts
// follow the real state: rendering, enabled cleanup options, the new name, and the reason a target cannot be reached).
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STRIP_OPTIONS, type StripOptions } from '../optimize/stripOptions';
import { explainResult, type ExplainInput } from '../optimize/reduce';
import type { BudgetOutcome } from '../optimize/session';
import { renderOptimizeStrip } from './optimizeStrip';
import { copyOnScreen, deriveStripModel } from './optimizeStripModel';
import { row, stripState, TEST_BUDGETS } from './stripTestKit';

const opts = (over: Partial<StripOptions> = {}): StripOptions => ({ ...DEFAULT_STRIP_OPTIONS, floor: 512, ...over });
const bigRows = [row(0, { width: 1024, height: 1024 }), row(1, { width: 512, height: 512 })];
const smallRows = [row(0, { width: 512, height: 512 }), row(1, { width: 256, height: 256 })];
// Re-encoding is a step of its own (default on): these cases are about cleanup and resizing, so it is switched off here.
const cleanupOff = { dedup: false, prune: false, encode: false };

describe('F2: Create follows the plan the Budgets make', () => {
  it('both cleanup switches off + a resize the lowest allowed resolution permits: Create is AVAILABLE', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, options: opts({ ...cleanupOff }) }));
    expect(m.actions.preview).toEqual({ enabled: true, why: null });
  });
  it('F1: the original already meets every budget and cleanup is off: nothing to change, and it says so', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, budgets: { ...TEST_BUDGETS, fileSizeMiB: 10 }, options: opts({ ...cleanupOff }) }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/already meets every budget/i);
  });
  it('F1: the original already meets every budget and cleanup is on: only the cleanup attempt is available', () => {
    expect(deriveStripModel(stripState({ rows: bigRows, budgets: { ...TEST_BUDGETS, fileSizeMiB: 10 }, options: opts() })).actions.preview.enabled).toBe(true);
  });
  it('cleanup off and resizing not allowed ("Do not resize textures"): disabled, with the planner\'s own reason', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, options: opts({ ...cleanupOff, floor: 'keep' }) }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/cleanup is off and resizing is not allowed/i);
  });
  it('cleanup off and every texture already at or below the lowest allowed resolution: disabled, and it says why', () => {
    const m = deriveStripModel(stripState({ rows: smallRows, options: opts({ ...cleanupOff }) }));
    expect(m.actions.preview.enabled).toBe(false);
    expect(m.actions.preview.why).toMatch(/no texture is larger than the lowest allowed resolution/i);
  });
  it('re-encoding alone keeps Create available when cleanup is off and nothing needs resizing, even when the original meets every budget', () => {
    const on = { dedup: false, prune: false, encode: true };
    expect(deriveStripModel(stripState({ rows: smallRows, options: opts(on) })).actions.preview.enabled).toBe(true);
    expect(deriveStripModel(stripState({ rows: bigRows, budgets: { ...TEST_BUDGETS, fileSizeMiB: 10 }, options: opts(on) })).actions.preview.enabled).toBe(true);
  });
  it('cleanup ON with nothing to resize stays available (cleanup alone can help)', () => {
    expect(deriveStripModel(stripState({ rows: smallRows, options: opts() })).actions.preview.enabled).toBe(true);
  });
  it('a texture above the budget\'s largest side is capped even with cleanup off and no resizing below the budget', () => {
    const m = deriveStripModel(stripState({ rows: bigRows, budgets: { ...TEST_BUDGETS, maxTextureDimension: 512 }, options: opts({ ...cleanupOff, floor: 'keep' }) }));
    expect(m.actions.preview).toEqual({ enabled: true, why: null });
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
    renderOptimizeStrip(root, deriveStripModel(stripState({ options: { ...DEFAULT_STRIP_OPTIONS, dedup: false, prune: false } })), { onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn() });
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
    const m = deriveStripModel(stripState({ options: opts(), state: { status: 'unchanged', images: [], kept: null, reasons: ['Original already meets the target (1.00 MiB); nothing was resized.'], budget: met } }));
    expect(m.result?.target).toEqual({ text: expect.stringMatching(/^Original already meets the target/), met: true });
  });
});