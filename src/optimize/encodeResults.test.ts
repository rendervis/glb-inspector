// Per-texture encode results in words, the WebP note, and the option key. **Validates: Requirements 6.4**
import { describe, expect, it } from 'vitest';
import { DEFAULT_BUDGETS } from '../settings';
import { explainResult, describeImageOutcome } from './reduce';
import type { ImageOutcome } from './session';
import { DEFAULT_STRIP_OPTIONS, optionsKey } from './stripOptions';
import { deriveStripModel, textureResults, WEBP_NOTE } from '../ui/optimizeStripModel';
import { stripState } from '../ui/stripTestKit';

const out = (over: Partial<ImageOutcome>): ImageOutcome => ({
  imageIndex: 0, textureIndices: [0], materials: [], requestedMax: 0, status: 'resized', reason: null, fromBytes: 831_897, toBytes: 98_406,
  fromSize: [1024, 1024], toSize: [1024, 1024], fromMime: 'image/png', toMime: 'image/jpeg', measured: { ok: true, meanError: 1.24, p99Error: 6 }, ...over,
});

describe('per-texture encode results', () => {
  it('states format and bytes before and after with the measured error', () => {
    expect(describeImageOutcome(out({}))).toBe('PNG 812.4 KiB \u2192 JPEG 96.1 KiB, mean error 1.2');
  });
  it('adds the sizes when the image was also resized, and the angle for normal maps', () => {
    const t = describeImageOutcome(out({ toSize: [512, 512], measured: { ok: true, meanError: 0, p99Error: 0, meanAngleDeg: 0.4 } }));
    expect(t).toBe('1024 \u00d7 1024 \u2192 512 \u00d7 512, PNG 812.4 KiB \u2192 JPEG 96.1 KiB, mean angle 0.40\u00b0');
  });
  it('gives the reason when kept, and the explanation lists both', () => {
    const kept = out({ imageIndex: 1, status: 'unchanged', reason: 'no smaller encoding within tolerance; alpha is used, so JPEG was not tried', toBytes: null, toSize: null, measured: null, toMime: null });
    expect(describeImageOutcome(kept)).toBe('Kept original: no smaller encoding within tolerance; alpha is used, so JPEG was not tried');
    const lines = explainResult({ applied: [], removed: null, images: [out({}), kept], budget: null, floor: null, breakdown: null, smaller: true });
    expect(lines.some((l) => l.includes('PNG 812.4 KiB \u2192 JPEG 96.1 KiB, mean error 1.2.'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Image 1 kept: no smaller encoding within tolerance'))).toBe(true);
  });
  it('the strip table text uses the same wording', () => {
    const state = { status: 'done', result: { images: [out({})] } } as never;
    expect(textureResults(state, false).get(0)).toBe('PNG 812.4 KiB \u2192 JPEG 96.1 KiB, mean error 1.2');
  });
});

describe('the option', () => {
  it('is part of the options key', () => {
    const ctx = { budgets: DEFAULT_BUDGETS, destination: { id: 'custom' } as never };
    expect(optionsKey({ ...DEFAULT_STRIP_OPTIONS, encode: true }, ctx)).not.toBe(optionsKey({ ...DEFAULT_STRIP_OPTIONS, encode: false }, ctx));
    expect(DEFAULT_STRIP_OPTIONS.encode).toBe(true);
  });
  it('shows the WebP note only when the profile allows WebP and the probe said no', () => {
    const base = stripState();
    const note = (webp: boolean, id: string) => deriveStripModel({ ...base, resize: { status: 'ok', webp }, destination: { id } as never }).advanced.encode.note;
    expect(note(false, 'web-ar')).toBe(WEBP_NOTE);
    expect(note(true, 'web-ar')).toBeNull();
    expect(note(false, 'amazon')).toBeNull();
  });
});
