import { describe, expect, it } from 'vitest';
import { buildInspectorContext } from '../inspectionContext';
import { autoMatchNothingText } from './editDetail';
import { pivotWhereText } from './pivotPanel';

describe('the editor preview resolves the selection against its own scene', () => {
  it('in Edit mode the context state and source are the working preview, not the Original', () => {
    const original = { status: 'ready', fileName: 'a.glb', fileSize: 10, scene: 'orig-scene', model: { index: 'orig-index' }, buffer: new ArrayBuffer(1) } as never;
    const working = { fileName: 'a.glb (edit preview)', fileSize: 12, scene: 'work-scene', model: { index: 'work-index' }, buffer: new ArrayBuffer(2) } as never;
    const sources = new Map<ArrayBuffer, string>([[(original as { buffer: ArrayBuffer }).buffer, 'orig-source'], [(working as { buffer: ArrayBuffer }).buffer, 'work-source']]);
    const c = buildInspectorContext({ state: original, analysis: { status: 'idle' } as never, variant: 'optimized', optimized: working, copy: null, preview: { numbers: null }, sourceOf: (b) => sources.get(b) as never });
    expect(c.shown).toBe('preview');
    expect((c.state as unknown as { model: { index: string } }).model.index).toBe('work-index');
    expect(c.source).toBe('work-source');
  });
});

describe('Auto-match says why nothing changed', () => {
  const base = { reference: { densityPxM: 1024, source: 'parts' as const }, changed: [], skipped: [{ mesh: 6, name: 'tilt_mechanism', reason: 'This part has no base-colour texture, so there is no texture scale to match.' }] };
  it('names the selected part and its reason', () => {
    expect(autoMatchNothingText(base, 6)).toBe('Auto-match left tilt_mechanism unchanged: This part has no base-colour texture, so there is no texture scale to match.');
  });
  it('a selected part already at the reference', () => {
    expect(autoMatchNothingText({ ...base, skipped: [] }, 3)).toMatch(/already at the reference texel density \(1,024 px\/m\)/);
  });
  it('the whole model: how many parts were left out and why', () => {
    expect(autoMatchNothingText(base, null)).toMatch(/^Auto-match changed nothing: 1 part was left out \(This part has no base-colour texture/);
  });
});

describe('where the pivot is now', () => {
  it('at the floor centre', () => {
    expect(pivotWhereText({ min: [-0.3, 0, -0.3], max: [0.3, 0.8, 0.3] } as never)).toBe('Pivot now: level with the lowest point, centred in X and Z. The axes in the viewer mark it.');
  });
  it('below the model and off centre', () => {
    expect(pivotWhereText({ min: [0, 0.2, -0.3], max: [0.6, 1, 0.3] } as never)).toBe('Pivot now: 0.200 m below the lowest point, 0.300 m -X from the centre. The axes in the viewer mark it.');
  });
  it('unknown bounds', () => { expect(pivotWhereText(null)).toBeNull(); });
});