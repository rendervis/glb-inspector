import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AnalysisState } from '../inspection';
import { scanLine } from './headerScan';

describe('scanLine', () => {
  it('follows the analysis fraction while running, clamped to 0..1', () => {
    fc.assert(fc.property(fc.double({ min: -2, max: 3, noNaN: true }), (fraction) => {
      const s = scanLine({ status: 'running', stage: 'x', fraction });
      expect(s.active).toBe(true);
      expect(s.fraction).toBe(Math.min(1, Math.max(0, fraction)));
    }));
  });
  it('is off in every other state', () => {
    const states: AnalysisState[] = [
      { status: 'idle' }, { status: 'cancelled' }, { status: 'failed', message: 'x' }, { status: 'timed-out', deadlineMs: 1 },
      { status: 'done', measurements: { outcomes: {}, metrics: null, validator: null, limitations: [], durationMs: 0 } },
    ];
    for (const s of states) expect(scanLine(s)).toEqual({ active: false, fraction: 0 });
  });
  it('treats a non-finite fraction as zero', () => {
    expect(scanLine({ status: 'running', stage: 'x', fraction: Number.NaN }).fraction).toBe(0);
  });
});