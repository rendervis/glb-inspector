// Pure option model for the optimize strip: dropdown values, the preset lens over {dedup, prune}, the per-texture
// limits handed to the session, and a stable key used to detect a stale copy. No DOM, no session imports.
import type { TextureRow } from './textureUsage';
import { effectiveMaxDimensions } from './textureUsage';

export type CleanupPreset = 'prune' | 'prune+dedup' | 'none' | 'custom';
export type ResizePreset = 'keep' | 4096 | 2048 | 1024 | 512;

export interface StripOptions {
  dedup: boolean;
  prune: boolean;
  resize: ResizePreset;
  /** Advanced per-texture overrides, keyed by texture index. Absent means "use the preset". */
  overrides: ReadonlyMap<number, number>;
  /**
   * Optional "Fit to file-size budget" mode: `maxBytes` is the parsed Maximum file size (null while the field is empty or
   * invalid) and `floor` the lowest texture resolution the user accepts ('keep' = do not resize at all). Optional so older
   * callers keep working; absent means the mode is off.
   */
  budget?: { enabled: boolean; maxBytes: number | null; floor: ResizePreset };
}

/**
 * The state when the strip opens: automatic cleanup (remove unreferenced data AND store identical payloads once), every
 * texture size kept, the budget mode off. Nothing runs until the user asks. Materials and meshes are never merged.
 */
export const DEFAULT_STRIP_OPTIONS: StripOptions = Object.freeze({ dedup: true, prune: true, resize: 'keep', overrides: new Map<number, number>(), budget: { enabled: false, maxBytes: null, floor: 1024 as ResizePreset } });

export const cleanupPreset = (o: Pick<StripOptions, 'dedup' | 'prune'>): CleanupPreset =>
  o.prune && o.dedup ? 'prune+dedup' : o.prune ? 'prune' : o.dedup ? 'custom' : 'none';

export const applyCleanupPreset = (p: Exclude<CleanupPreset, 'custom'>): { dedup: boolean; prune: boolean } =>
  ({ dedup: p === 'prune+dedup', prune: p !== 'none' });

/** Max_Dimension per texture index: the override if present, else the preset limit unless it is 'keep'. Resizable rows only. */
export function perTextureMax(rows: readonly Pick<TextureRow, 'textureIndex' | 'resizable'>[], options: Pick<StripOptions, 'resize' | 'overrides'>): Map<number, number> {
  const out = new Map<number, number>();
  for (const row of rows) {
    if (!row.resizable) continue;
    const override = options.overrides.get(row.textureIndex);
    if (override !== undefined) out.set(row.textureIndex, override);
    else if (options.resize !== 'keep') out.set(row.textureIndex, options.resize);
  }
  return out;
}

/** Stable string for the options a copy was made with. A copy is stale when its key differs from the current one. */
export function optionsKey(o: StripOptions): string {
  const overrides = [...o.overrides].sort((a, b) => a[0] - b[0]);
  const budget = o.budget?.enabled ? { maxBytes: o.budget.maxBytes, floor: o.budget.floor } : null;
  return JSON.stringify({ dedup: o.dedup, prune: o.prune, resize: budget ? null : o.resize, overrides: budget ? [] : overrides, budget });
}

// ---- moved unchanged from src/ui/optimizePanel.ts ------------------------------------------------------------------------

const times = '\u00d7';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function parseMax(raw: string): { value: number | null; error: string | null } {
  const text = raw.trim();
  if (text === '') return { value: null, error: null };
  if (!/^\d+$/.test(text)) return { value: null, error: 'Enter a whole number of pixels, for example 1024.' };
  const n = Number(text);
  if (n < 1) return { value: null, error: 'The maximum must be at least 1 pixel.' };
  if (n > 16384) return { value: null, error: 'The maximum cannot be above 16384 pixels.' };
  return { value: n, error: null };
}

export interface PlanSummary {
  /** True when Create would really change something. */
  effective: boolean;
  /** Why Create is disabled (or null when it is enabled). */
  reason: string | null;
  /** What Create will do, in words. */
  steps: string[];
  /** Selected values that will not change anything (shown so the user knows why). */
  notes: string[];
}

export interface PlanInput {
  rows: readonly TextureRow[];
  /** The text typed in each Max_Dimension field (kept across renders). */
  inputs: ReadonlyMap<number, string>;
  errors: ReadonlyMap<number, string>;
  dedup: boolean;
  prune: boolean;
  resize: { status: 'checking' } | { status: 'ok' } | { status: 'unavailable'; reason: string };
}

/** What Create would do with the current choices. Create is enabled only when at least one change is effective. */
export function describePlan(model: PlanInput): PlanSummary {
  const steps: string[] = [];
  const notes: string[] = [];
  if (model.dedup) steps.push('merge exact duplicate data');
  if (model.prune) steps.push('remove data nothing uses');
  const wanted = new Map<number, number>();
  for (const row of model.rows) {
    const { value } = parseMax(model.inputs.get(row.textureIndex) ?? '');
    if (value === null) continue;
    if (model.resize.status !== 'ok' || !row.resizable) { notes.push(`${row.name} cannot be resized here.`); continue; }
    wanted.set(row.textureIndex, value);
  }
  const effective = effectiveMaxDimensions(model.rows, wanted);
  let resizes = 0;
  for (const [imageIndex, max] of effective) {
    const row = model.rows.find((r) => r.imageIndex === imageIndex)!;
    const longer = Math.max(row.width ?? 0, row.height ?? 0);
    if (max < longer) resizes++;
    else notes.push(`${row.name} is ${row.width} ${times} ${row.height}, already at or below ${max}; it would be left unchanged.`);
  }
  if (resizes > 0) steps.push(`lower the resolution of ${plural(resizes, 'image')}`);
  if (model.errors.size > 0) return { effective: false, reason: 'Correct the highlighted size first.', steps, notes };
  if (steps.length === 0) return { effective: false, reason: 'Choose at least one change: tick a cleanup option, or enter a largest side smaller than a texture\u2019s current size.', steps, notes };
  return { effective: true, reason: null, steps, notes };
}
