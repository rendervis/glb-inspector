// Pure planner of a Create run: turns the budgets, the destination profile and the strip choices into the ordered attempts
// the session tries. It only DESCRIBES settings; every attempt starts from the original file. No DOM, no workers.
//
// Precedence of limits: the budget's largest texture side and the Advanced per-texture overrides are explicit choices and
// always win over the "lowest allowed resolution" floor. The floor only limits the extra size-ladder steps.
import type { Profile } from '../profiles/types';
import type { Budgets } from '../settings';
import { MAX_RESIZE_ATTEMPTS, RESIZE_STEPS } from './reduce';
import { placementChosen, type PlacementChoice } from './placement';
import type { BudgetCandidate } from './session';
import { clampFloor, type ResizePreset } from './stripOptions';
import type { TextureRow } from './textureUsage';

const MiB = 1024 * 1024;

export type CompressionChoice = 'none' | 'draco' | 'meshopt';

export interface StepSet {
  cleanup: boolean;
  encode: boolean;
  placement: boolean;
  simplify: boolean;
  compression: CompressionChoice;
}

export interface RunInputs {
  budgets: Budgets;
  profile: Profile;
  rows: readonly TextureRow[];
  originalBytes: number;
  /** Rendered triangles of the original; null = unknown. Unknown never schedules simplification. */
  renderedTriangles: number | null;
  cleanup: { dedup: boolean; prune: boolean };
  floor: ResizePreset;
  /** Advanced per-texture caps (an explicit user choice). */
  overrides: ReadonlyMap<number, number>;
  /** False when resizing cannot run in this browser: no caps and no ladder. */
  resizeAvailable: boolean;
  encode?: boolean;
  compression?: CompressionChoice;
  placement?: PlacementChoice;
  simplify?: { maxDeviationMm: number; perMesh: ReadonlyMap<number, number> };
  /** True when baked UV edits are part of the run: they are a reason to run even when nothing else changes. */
  uvEdit?: boolean;
}

export interface Attempt extends BudgetCandidate {
  perTexture: Map<number, number>;
  steps: StepSet;
}

export interface RunPlan {
  targetBytes: number;
  originalMeetsAll: boolean;
  attempts: Attempt[];
  floor: ResizePreset;
  reasons: string[];
  /** Why no attempt was planned (null when there is at least one). Plain words, safe to show next to a disabled Create. */
  reason: string | null;
}

const sideOf = (r: TextureRow): number | null => (r.width !== null && r.height !== null ? Math.max(r.width, r.height) : null);

export function planRun(inputs: RunInputs): RunPlan {
  const { budgets, profile, rows } = inputs;
  // Defensive: a floor above the Budgets largest side is contradictory and never plans a ladder step.
  const floor = clampFloor(inputs.floor, budgets.maxTextureDimension).floor;
  const reasons: string[] = [];
  const targetBytes = Math.round(budgets.fileSizeMiB * MiB);
  const cleanupOn = inputs.cleanup.dedup || inputs.cleanup.prune;
  const ratios = (inputs.simplify?.perMesh.size ?? 0) > 0;
  const resizable = rows.filter((r) => r.resizable && sideOf(r) !== null);

  // Per-texture cap from the budgets and overrides, only where it would make the texture smaller.
  const baseCaps = new Map<number, number>();
  const wanted = (r: TextureRow): number => Math.min(budgets.maxTextureDimension, inputs.overrides.get(r.textureIndex) ?? Infinity);
  for (const r of resizable) {
    const side = sideOf(r)!;
    const cap = wanted(r);
    if (cap < side) baseCaps.set(r.textureIndex, cap);
  }

  const trianglesOver = inputs.renderedTriangles !== null && inputs.renderedTriangles > budgets.maxTriangles;
  const originalMeetsAll = inputs.originalBytes <= targetBytes && !trianglesOver && baseCaps.size === 0 && !ratios;
  if (inputs.renderedTriangles === null) reasons.push('The triangle count is unknown, so no simplification is planned.');

  const useCaps = inputs.resizeAvailable && !originalMeetsAll;
  if (!inputs.resizeAvailable) reasons.push('Resizing is not available in this browser, so no texture is resized.');
  if (originalMeetsAll) reasons.push('The original already meets every budget: no texture is resized and no geometry is simplified.');

  const steps: StepSet = {
    cleanup: cleanupOn,
    encode: inputs.encode === true,
    placement: !!inputs.placement && placementChosen(inputs.placement),
    simplify: !originalMeetsAll && (trianglesOver || ratios),
    // Only a compression the profile allows AND the user chose.
    compression: inputs.compression && inputs.compression !== 'none' && profile.allowedCompression.includes(inputs.compression) ? inputs.compression : 'none',
  };

  const encodeName = profile.allowedImageTypes.includes('image/webp') ? 'JPEG/WebP' : 'JPEG';
  const label = (s: StepSet, textures: string | null): string => {
    const parts: string[] = [];
    if (s.cleanup) parts.push('Cleanup');
    if (s.encode) parts.push(encodeName);
    if (s.placement) parts.push('placement fix');
    if (s.simplify) parts.push('simplified geometry');
    if (inputs.uvEdit) parts.push('UV mapping');
    if (s.compression !== 'none') parts.push(s.compression === 'draco' ? 'Draco' : 'Meshopt');
    if (textures) parts.push(textures);
    if (parts.length === 1 && s.cleanup && !textures) return 'Cleanup only (texture resolution kept)';
    const text = parts.join(' + ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  };

  const attempts: Attempt[] = [];
  const caps = useCaps ? baseCaps : new Map<number, number>();
  const anyStep = inputs.uvEdit === true || steps.cleanup || steps.encode || steps.placement || steps.simplify || steps.compression !== 'none';
  if (caps.size > 0 || anyStep) {
    const maxSide = caps.size > 0 ? Math.max(...caps.values()) : null;
    const text = maxSide !== null ? `textures capped at ${maxSide} px (Budgets)` : null;
    attempts.push({ label: label(steps, text), maxSide, perTexture: new Map(caps), steps: { ...steps } });
  }

  // Size ladder: preset steps strictly below the largest remaining texture side, never below the floor.
  if (inputs.resizeAvailable && !originalMeetsAll) {
    if (floor === 'keep') reasons.push('Resizing below the budget was not allowed (lowest allowed resolution: keep), so no size ladder is planned.');
    else {
      const effective = (r: TextureRow): number => Math.min(sideOf(r)!, baseCaps.get(r.textureIndex) ?? Infinity);
      const largest = resizable.reduce((m, r) => Math.max(m, effective(r)), 0);
      let added = 0;
      for (const step of RESIZE_STEPS) {
        if (step < floor || step >= largest) continue;
        const perTexture = new Map<number, number>();
        for (const r of resizable) {
          const cap = Math.min(step, baseCaps.get(r.textureIndex) ?? Infinity);
          if (cap < sideOf(r)!) perTexture.set(r.textureIndex, cap);
        }
        if (perTexture.size === 0) continue;
        attempts.push({ label: label(steps, `textures at most ${step} px`), maxSide: step, perTexture, steps: { ...steps } });
        if (++added >= MAX_RESIZE_ATTEMPTS) break;
      }
    }
  }

  let reason: string | null = null;
  if (attempts.length === 0) {
    reasons.push('Nothing to do: cleanup is off and the budgets ask for no change.');
    const tail = 'Switch a cleanup option on in Advanced, or allow a lower texture resolution.';
    reason = originalMeetsAll ? 'The original already meets every budget and cleanup is off, so there is nothing to change. Switch a cleanup option on in Advanced.'
      : !inputs.resizeAvailable ? 'Cleanup is off and resizing is not available in this browser, so there is nothing to change. Switch a cleanup option on in Advanced.'
        : floor === 'keep' ? `Cleanup is off and resizing is not allowed, so there is nothing to change. ${tail}`
          : `Cleanup is off and no texture is larger than the lowest allowed resolution (${floor} px), so there is nothing to change. ${tail}`;
  }
  return { targetBytes, originalMeetsAll, attempts, floor, reasons, reason };
}
