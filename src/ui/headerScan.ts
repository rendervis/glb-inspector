import type { AnalysisState } from '../inspection';

/**
 * The header scan line is a progress indicator, nothing more: it is visible only while an analysis is running and its
 * position is that analysis's real progress. It never appears for idle, finished, cancelled or failed runs, and it says
 * nothing about what the analysis found.
 */
export function scanLine(analysis: AnalysisState): { active: boolean; fraction: number } {
  if (analysis.status !== 'running') return { active: false, fraction: 0 };
  const f = analysis.fraction;
  return { active: true, fraction: Number.isFinite(f) ? Math.min(1, Math.max(0, f)) : 0 };
}