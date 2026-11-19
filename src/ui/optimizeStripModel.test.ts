import { describe, expect, it } from 'vitest';
import { DEFAULT_STRIP_OPTIONS, optionsKey, type StripOptions } from '../optimize/stripOptions';
import type { OptimizeState } from '../optimize/session';
import type { VerifyResult } from '../optimize/verify';
import { changeText, deriveStripModel, focusAfter, stripActions, type StripState } from './optimizeStripModel';
import { done, outcome, running, stripState, verification } from './stripTestKit';

const none: StripOptions = { ...DEFAULT_STRIP_OPTIONS, prune: false, dedup: false };

describe('changeText', () => {
  it('states direction and size, and "(no change)" only for equal values', () => {
    expect(changeText(1000, 625)).toBe('-37.5%');
    expect(changeText(1000, 1042)).toBe('+4.2%');
    expect(changeText(5, 5)).toBe('(no change)');
    expect(changeText(100000, 99999)).toBe('-<0.1%');
    expect(changeText(null, 5)).toBe('');
    expect(changeText(0, 5)).toBe('');
  });
});

describe('Preview optimization is disabled with a reason', () => {
  it('without a ready model it carries the availability reason', () => {
    const m = deriveStripModel(stripState({ availability: { ok: false, reason: 'Open a model first.' } }));
    expect(m.actions.preview).toEqual({ enabled: false, why: 'Open a model first.' });
    expect(m.status.text).toBe('Open a model first.');
    expect(m.cleanup.disabled).toBe(true);
  });
  it('is disabled with an explanation when nothing would change, enabled once something is selected', () => {
    const off = deriveStripModel(stripState({ options: none }));
    expect(off.actions.preview.enabled).toBe(false);
    expect(off.actions.preview.why).toMatch(/Choose a cleanup option or a smaller texture size/);
    expect(deriveStripModel(stripState()).actions.preview).toEqual({ enabled: true, why: null });
    expect(deriveStripModel(stripState({ options: { ...none, resize: 512 } })).actions.preview.enabled).toBe(true);
  });
  it('a maximum at or above the current size is not an effective change', () => {
    expect(deriveStripModel(stripState({ options: { ...none, resize: 4096 } })).actions.preview.enabled).toBe(false);
  });
  it('an invalid size blocks it, and so does a running optimization', () => {
    const bad = deriveStripModel(stripState({ errors: new Map([[0, 'x']]) }));
    expect(bad.actions.preview).toEqual({ enabled: false, why: 'Correct the highlighted size first.' });
    expect(deriveStripModel(stripState({ state: running([]) })).actions.preview.enabled).toBe(false);
  });
  it('unavailable resizing disables the dropdown with the reason but keeps cleanup', () => {
    const m = deriveStripModel(stripState({ resize: { status: 'unavailable', reason: 'No OffscreenCanvas.' } }));
    expect(m.resize).toMatchObject({ disabled: true, unavailableReason: 'No OffscreenCanvas.' });
    expect(m.cleanup.disabled).toBe(false);
    expect(m.actions.preview.enabled).toBe(true);
  });
});

describe('download gating', () => {
  const verified = (over: Partial<StripState> = {}) => stripState({ state: done(verification(2000, 1000)), copyKey: optionsKey(DEFAULT_STRIP_OPTIONS), ...over });
  it('is enabled for a verified, current copy', () => {
    const m = deriveStripModel(verified());
    expect(m.actions.download).toEqual({ enabled: true, why: null });
    expect(m.actions.variantToggle.enabled).toBe(true);
    expect(m.originalPreserved).toBe(true);
    expect(m.column).toEqual({ label: 'Optimized', source: 'measured' });
  });
  it('is disabled with the reasons when the gate refuses the copy', () => {
    const m = deriveStripModel(stripState({ state: done(verification(1000, 900, false)), copyKey: optionsKey(DEFAULT_STRIP_OPTIONS) }));
    expect(m.actions.download.enabled).toBe(false);
    expect(m.actions.download.why).toContain('Geometry data changed');
    expect(m.actions.variantToggle.enabled).toBe(false);
    expect(m.status.text).toMatch(/^The copy failed verification and cannot be downloaded: Geometry data changed/);
    expect(m.status.text).not.toMatch(/ready/i);
  });
  it('is disabled when the options changed since the copy was made, and the column falls back to estimates', () => {
    const m = deriveStripModel(verified({ options: { ...DEFAULT_STRIP_OPTIONS, resize: 512 } }));
    expect(m.stale).toBe(true);
    expect(m.actions.download.enabled).toBe(false);
    expect(m.column).toEqual({ label: 'Estimated after optimization', source: 'estimate' });
    expect(m.actions.variantToggle.enabled).toBe(true); // the previous copy can still be shown
  });
  it('is disabled while running and before any copy exists', () => {
    expect(stripActions(stripState({ state: running([]) })).download.enabled).toBe(false);
    expect(stripActions(stripState()).download).toEqual({ enabled: false, why: 'Create the optimized copy first.' });
  });
  it('a refusal that kept the previous copy keeps its actions', () => {
    const kept = done(verification(1000, 500));
    const m = deriveStripModel(stripState({ copyKey: optionsKey(DEFAULT_STRIP_OPTIONS), state: { status: 'refused', reason: 'Nothing to do.', items: [], kept: kept.status === 'done' ? kept.result : null } }));
    expect(m.status.text).toContain('The previous copy is kept');
    expect(m.actions.download.enabled).toBe(true);
    expect(m.actions.discard.enabled).toBe(true);
  });
});

describe('measured values replace estimates only after verification', () => {
  it('shows estimates (visibly labelled "Estimated after optimization") before a copy and measured values after', () => {
    const before = deriveStripModel(stripState());
    expect(before.rows.every((r) => r.estimate)).toBe(true);
    expect(before.column.label).toBe('Estimated after optimization');
    const after = deriveStripModel(stripState({ state: done(verification(2000, 1000)), copyKey: optionsKey(DEFAULT_STRIP_OPTIONS) }));
    expect(after.rows.every((r) => !r.estimate)).toBe(true);
  });
  it('shows "measuring…" for an unknown triangle count', () => {
    const s = stripState();
    const rowsOut = deriveStripModel({ ...s, estimate: { rows: [{ ...s.estimate.rows[0], original: null, optimized: null }, ...s.estimate.rows.slice(1)] as StripState['estimate']['rows'] } }).rows;
    expect(rowsOut[0]!.original).toBe('measuring\u2026');
  });
});

describe('status messages', () => {
  const text = (over: Partial<StripState>) => deriveStripModel(stripState(over)).status.text;
  const key = optionsKey(DEFAULT_STRIP_OPTIONS);
  it('names a verified copy by the variant on screen', () => {
    expect(text({ state: done(verification(1000, 500)), copyKey: key, variant: 'optimized' })).toBe('Copy ready \u2014 previewing optimized model');
    expect(text({ state: done(verification(1000, 500)), copyKey: key, variant: 'original' })).toBe('Copy ready \u2014 showing the original. Choose Optimized to preview the copy.');
  });
  it('reports a started download', () => {
    expect(text({ state: done(verification(1000, 500)), copyKey: key, downloadStarted: true })).toBe('Download started');
  });
  it.each([
    [{ status: 'refused', reason: 'Estimated working memory 2 GiB exceeds the limit of 1 GiB.', items: [], kept: null }, 'exceeds the limit'],
    [{ status: 'failed', message: 'decode failed' }, 'decode failed'],
    [{ status: 'timed-out', deadlineMs: 180000 }, 'longer than 180 s'],
    [{ status: 'cancelled' }, 'Nothing was kept'],
  ] as const)('%j', (state, expected) => {
    expect(text({ state: state as OptimizeState<VerifyResult> })).toContain(expected);
  });
  it('"No changes made" lists the reason for every image and any extra reasons', () => {
    const m = deriveStripModel(stripState({ state: { status: 'unchanged', images: [outcome(0, 'unchanged'), { ...outcome(1, 'unchanged'), reason: 'Re-encoding would not make the file smaller.' }], kept: null, reasons: ['Nothing unused or duplicated was found'] } }));
    expect(m.status.text).toBe('No changes made');
    expect(m.status.reasons).toHaveLength(3);
    expect(m.status.reasons.join(' ')).toContain('would not make the file smaller');
  });
  it('lists the unsupported items of a refusal', () => {
    const m = deriveStripModel(stripState({ state: { status: 'refused', reason: 'Contains KHR_draco_mesh_compression', items: [{ kind: 'extension', name: 'KHR_draco_mesh_compression', where: '/extensionsUsed/0', reason: 'Draco-compressed geometry cannot be decoded.' }], kept: null } }));
    expect(m.status.reasons[0]).toContain('KHR_draco_mesh_compression (/extensionsUsed/0)');
  });
  it('while running there is progress, no download and no "ready" text', () => {
    const m = deriveStripModel(stripState({ state: running([outcome(0, 'resized')]) }));
    expect(m.progress?.fraction).toBeCloseTo(0.4);
    expect(m.progress?.text).toContain('Textures done: 1 of 2');
    expect(m.actions.cancel.visible).toBe(true);
    expect(m.status.text).not.toMatch(/Copy ready/);
  });
});

describe('focusAfter', () => {
  const m = (previewEnabled: boolean, cancelVisible = false) => ({ actions: { ...stripActions(stripState()), preview: { enabled: previewEnabled, why: null }, cancel: { visible: cancelVisible } } });
  it('start goes to Cancel, finish to the status', () => {
    expect(focusAfter('start', m(false, true))).toBe('cancel');
    expect(focusAfter('start', m(false, false))).toBe('status');
    expect(focusAfter('finish', m(true))).toBe('status');
  });
  it('cancel and discard go to Preview, falling back to the status when Preview is disabled', () => {
    for (const e of ['cancel', 'discard'] as const) {
      expect(focusAfter(e, m(true))).toBe('preview');
      expect(focusAfter(e, m(false))).toBe('status');
    }
  });
  it('resize-options goes to the Resize dropdown unless it is disabled', () => {
    expect(focusAfter('resize-options', { ...m(true), resize: { value: 'keep', disabled: false, unavailableReason: null } })).toBe('resize-select');
    expect(focusAfter('resize-options', { ...m(true), resize: { value: 'keep', disabled: true, unavailableReason: 'x' } })).toBe('status');
  });
});

describe('per-texture results in Advanced', () => {
  const key = optionsKey(DEFAULT_STRIP_OPTIONS);
  it('shows sizes for a resized image and the reason for a kept one, and nothing when stale or before a run', () => {
    const state = done(verification(2000, 1000));
    if (state.status !== 'done') throw new Error('fixture');
    state.result.images = [outcome(0, 'resized'), outcome(1, 'unchanged')];
    const m = deriveStripModel(stripState({ state, copyKey: key }));
    expect(m.advanced.results.get(0)).toContain('1024 \u00d7 512 to 256 \u00d7 128');
    expect(m.advanced.results.get(1)).toBe('Kept original: kept');
    expect(deriveStripModel(stripState({ state, copyKey: 'other' })).advanced.results.size).toBe(0);
    expect(deriveStripModel(stripState()).advanced.results.size).toBe(0);
  });
});
