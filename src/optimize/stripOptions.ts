// Pure option model for the optimize strip: dropdown values, the preset lens over {dedup, prune}, the per-texture
// limits handed to the session, and a stable key used to detect a stale copy. No DOM, no session imports.
import type { Budgets, Destination } from '../settings';
import type { PlacementChoice } from './placement';
import type { UvTransform } from './uvEdit';
import type { CompressionChoice } from './runPlan';
import type { TextureRow } from './textureUsage';
import { effectiveMaxDimensions } from './textureUsage';

export type CleanupPreset = 'prune' | 'prune+dedup' | 'none' | 'custom';
export type ResizePreset = 'keep' | 4096 | 2048 | 1024 | 512;

export interface StripOptions {
  dedup: boolean;
  prune: boolean;
  /**
   * The lowest texture resolution the user accepts for the size ladder ('keep' = do not resize below the budget). The
   * default comes from the active destination profile (`floorDefault`). Budgets' largest texture side is applied separately.
   */
  floor: ResizePreset;
  /** Advanced: store textures in a smaller format (JPEG, or WebP where the profile allows it) when the result stays within tolerance. */
  encode: boolean;
  /** Advanced: \Compress geometry\. Only a value the active profile allows has any effect (the planner ignores the rest). */
  compression: CompressionChoice;
  /** Advanced: the largest shape change simplification may make, in millimetres (0.1 to 10, default 1). Absent = 1. */
  maxDeviationMm?: number;
  /** Edit mode: mesh index -> share of the triangles to keep (0.05 to below 1), made on top of the original geometry. Absent = none. */
  perMesh?: ReadonlyMap<number, number>;
  /** Edit mode: mesh index -> the UV mapping baked into that part (UV checker). Absent = none. */
  uv?: ReadonlyMap<number, UvTransform>;
  /** Placement and unit fix (task 14.3 adds the controls). Absent = none. */
  placement?: PlacementChoice;
  /** Advanced per-texture overrides, keyed by texture index. Absent means "use the budget". */
  overrides: ReadonlyMap<number, number>;
}
/**
 * The state when the strip opens: automatic cleanup (remove unreferenced data AND store identical payloads once) and the
 * lowest allowed resolution of a profile-less Custom destination. The wiring replaces `floor` with the active profile's
 * `floorDefault`. Nothing runs until the user asks. Materials and meshes are never merged.
 */
export const DEFAULT_STRIP_OPTIONS: StripOptions = Object.freeze({ dedup: true, prune: true, floor: 1024 as ResizePreset, encode: true, compression: 'none' as CompressionChoice, maxDeviationMm: 1, overrides: new Map<number, number>() });

const FLOOR_LADDER: readonly (4096 | 2048 | 1024 | 512)[] = [4096, 2048, 1024, 512];

/** Lowest-allowed-resolution choices: only values not above the Budgets largest side, plus 'keep' (do not resize) last. */
export function floorOptions(largestSide: number): ResizePreset[] {
  return [...FLOOR_LADDER.filter((v) => v <= largestSide), 'keep'];
}

/** A stored floor above the Budgets largest side becomes the largest allowed value ('keep' if none fits); `changed` says so. */
export function clampFloor(stored: ResizePreset, largestSide: number): { floor: ResizePreset; changed: boolean } {
  if (stored === 'keep' || stored <= largestSide) return { floor: stored, changed: false };
  return { floor: floorOptions(largestSide)[0]!, changed: true };
}

export const cleanupPreset = (o: Pick<StripOptions, 'dedup' | 'prune'>): CleanupPreset =>
  o.prune && o.dedup ? 'prune+dedup' : o.prune ? 'prune' : o.dedup ? 'custom' : 'none';

export const applyCleanupPreset = (p: Exclude<CleanupPreset, 'custom'>): { dedup: boolean; prune: boolean } =>
  ({ dedup: p === 'prune+dedup', prune: p !== 'none' });

/** Max_Dimension per texture index: the override if present, else the preset limit unless it is 'keep'. Resizable rows only. */
export function perTextureMax(rows: readonly Pick<TextureRow, 'textureIndex' | 'resizable'>[], options: Pick<StripOptions, 'overrides'> & { resize?: ResizePreset }): Map<number, number> {
  const out = new Map<number, number>();
  for (const row of rows) {
    if (!row.resizable) continue;
    const override = options.overrides.get(row.textureIndex);
    if (override !== undefined) out.set(row.textureIndex, override);
    else if (options.resize !== undefined && options.resize !== 'keep') out.set(row.textureIndex, options.resize);
  }
  return out;
}

/** What besides the strip choices changes the result of a run: the live budgets and the destination. */
export interface KeyContext { budgets: Budgets; destination: Destination }

/**
 * Stable string for everything that changes a copy: cleanup, floor, overrides, the live budgets and the destination. A copy
 * is stale when its key differs from the current one (a copy made with other budgets is stale).
 */
export function optionsKey(o: StripOptions, ctx: KeyContext): string {
  const overrides = [...o.overrides].sort((a, b) => a[0] - b[0]);
  const perMesh = [...(o.perMesh ?? [])].sort((a, b) => a[0] - b[0]);
  const uv = [...(o.uv ?? [])].sort((a, b) => a[0] - b[0]);
  const { fileSizeMiB, maxTriangles, maxMaterials, maxTextureDimension } = ctx.budgets;
  return JSON.stringify({ dedup: o.dedup, prune: o.prune, floor: o.floor, encode: o.encode, compression: o.compression, maxDeviationMm: o.maxDeviationMm ?? 1, placement: o.placement, ...(perMesh.length > 0 ? { perMesh } : {}), ...(uv.length > 0 ? { uv } : {}), overrides, budgets: { fileSizeMiB, maxTriangles, maxMaterials, maxTextureDimension }, destination: ctx.destination.id === 'custom' ? `custom:${ctx.destination.basedOn ?? ''}` : ctx.destination.id });
}// ---- moved unchanged from src/ui/optimizePanel.ts ------------------------------------------------------------------------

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
  resize: { status: 'checking' } | { status: 'ok'; webp?: boolean } | { status: 'unavailable'; reason: string };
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
