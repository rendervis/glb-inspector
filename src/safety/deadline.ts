import { limitValue } from './limits';

/** `?analysisDeadlineMs=` may only SHORTEN the analysis deadline (used by the browser timeout check). */
export function resolveAnalysisDeadlineMs(search: string, base: number = limitValue('analysisDeadlineMs')): number {
  const raw = new URLSearchParams(search).get('analysisDeadlineMs');
  if (raw === null || !/^\d+$/.test(raw)) return base;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return base;
  return Math.min(base, n);
}