// Pure view model for the "Reduce file size" strip: what each control shows and whether it is enabled. No DOM, no session
// or controller imports. This is the single place where Download, the Original/Optimized toggle and the focus target are
// decided. Estimates are display only; every number in the result comes from the verification of the copy.
import type { PreviewVariant } from '../controller';
import type { EstimateResult, EstimateRowId } from '../optimize/estimate';
import type { BudgetOutcome, OptimizeResult, OptimizeState } from '../optimize/session';
import { explainResult, planBudgetCandidates, preservationProof, resultHeadline, type ProofItem, type SizeBreakdown } from '../optimize/reduce';
import { cleanupPreset, optionsKey, perTextureMax, type CleanupPreset, type ResizePreset, type StripOptions } from '../optimize/stripOptions';
import type { TextureRow } from '../optimize/textureUsage';
import { effectiveMaxDimensions } from '../optimize/textureUsage';
import type { ComparisonRowId } from '../optimize/compare';
import type { VerifyResult } from '../optimize/verify';
import { formatBytes } from '../sizeCheck';

export type ColumnSource = 'estimate' | 'measured';
export type FocusTarget = 'preview' | 'cancel' | 'status' | 'resize-select';
export type FocusEvent = 'start' | 'finish' | 'cancel' | 'discard' | 'resize-options';

export interface StripActions {
  preview: { enabled: boolean; why: string | null };
  cancel: { visible: boolean };
  download: { enabled: boolean; why: string | null };
  variantToggle: { enabled: boolean; value: PreviewVariant; optimizedEnabled: boolean };
  discard: { enabled: boolean };
}

export interface StripResult {
  /** "830.0 KiB → 457.9 KiB · 44.8% smaller" (measured), or the explicit not-smaller form. */
  headline: string;
  smaller: boolean;
  /** Budget mode: whether the target was met, in words. */
  target: { text: string; met: boolean } | null;
  proof: ProofItem[];
  explain: string[];
}

export interface StripModel {
  title: 'Reduce file size';
  eyebrow: 'Rescue Lab';
  cleanup: { value: CleanupPreset; disabled: boolean };
  /** What cleanup will really do, for the options that are on (it changes when the Advanced switches change). */
  cleanupText: string;
  resize: { value: ResizePreset; disabled: boolean; unavailableReason: string | null };
  budget: { enabled: boolean; raw: string; error: string | null; floor: ResizePreset; disabled: boolean };
  column: { label: typeof ESTIMATE_LABEL | 'Optimized'; source: ColumnSource };
  /** Shown while the column holds estimates: how they are made and that the real result is measured by the run. */
  estimateNote: string | null;
  rows: Array<{ id: EstimateRowId; label: string; original: string; optimized: string; estimate: boolean; change: string }>;
  /** What the open file is made of (before a run). */
  breakdown: { total: string; images: string; other: string; complete: boolean; note: string | null } | null;
  /** Unreferenced data found by the analysis, in words ("Ghost data"). */
  ghost: string | null;
  /** The measured result, once a verified copy (or a budget run that kept the original) exists. */
  result: StripResult | null;
  status: { text: string; tone: '' | 'ok' | 'error'; reasons: string[] };
  actions: StripActions;
  originalPreserved: boolean;
  stale: boolean;
  advanced: { open: boolean; dedup: boolean; prune: boolean; textures: readonly TextureRow[]; inputs: ReadonlyMap<number, string>; errors: ReadonlyMap<number, string>; /** Per texture, what the last run did to its image (empty before a run or when the options changed). */ results: ReadonlyMap<number, string> };
  progress: { fraction: number; text: string } | null;
  focus: FocusTarget | null;
}

/** Everything the strip needs, as plain data. The controller gathers it; this module only reads it. */
export interface StripState {
  availability: { ok: true } | { ok: false; reason: string };
  resize: { status: 'checking' } | { status: 'ok' } | { status: 'unavailable'; reason: string };
  options: StripOptions;
  rows: readonly TextureRow[];
  state: OptimizeState<VerifyResult>;
  variant: PreviewVariant;
  /** `optionsKey` of the options the current copy was made with, or null when there is none. */
  copyKey: string | null;
  downloadStarted: boolean;
  estimate: EstimateResult;
  advancedOpen: boolean;
  inputs: ReadonlyMap<number, string>;
  errors: ReadonlyMap<number, string>;
  focus: FocusTarget | null;
  /**
   * True when a 3D view is actually drawing (WebGL started and its context is not lost). A verified copy is attached to the
   * controller either way; only this says whether it is really on screen. Optional for callers that always render.
   */
  rendering?: boolean;
  /** The budget field as typed, and its parse error. */
  budgetRaw?: string;
  budgetError?: string | null;
  /** Breakdown of the open (original) file. */
  breakdown?: SizeBreakdown | null;
  /** Breakdown of the copy that was kept, for the explanation. */
  copyBreakdown?: SizeBreakdown | null;
  /** Unreferenced data the analysis found in the original. */
  ghost?: string | null;
  originalHasVariants?: boolean;
}

export const ESTIMATE_LABEL = 'Estimated after optimization';
export const ESTIMATE_NOTE = '~ Estimate: texture bytes are assumed to shrink in proportion to pixel area, which real PNG and JPEG files often do not. The real result is measured when you create the optimized copy.';
export const NO_PREVIEW_READY = 'Copy ready \u2014 verified. The 3D preview is not available in this browser, so the copy is not shown; you can still download it.';
export const NOT_SMALLER_READY = 'Copy verified, but it is not smaller than the original. See "What was done" for what ran and why it saved nothing.';
export const CREATE_LABEL = 'Create optimized copy';
export const DOWNLOAD_LABEL = 'Download optimized GLB';

/** Signed percentage change, one decimal at most. Empty when it cannot be stated. */
export function changeText(original: number | null, optimized: number | null): string {
  if (original === null || optimized === null) return '';
  if (original === optimized) return '(no change)';
  if (original === 0) return '';
  const sign = optimized < original ? '-' : '+';
  const magnitude = Math.round((Math.abs(optimized - original) / original) * 1000) / 10;
  return magnitude === 0 ? `${sign}<0.1%` : `${sign}${magnitude}%`;
}

const count = (n: number) => n.toLocaleString('en-US');
const FORMAT: Record<EstimateRowId, (n: number) => string> = { triangles: count, textures: count, textureBytes: formatBytes, fileBytes: formatBytes };
const MEASURED_ID: Record<EstimateRowId, ComparisonRowId> = { triangles: 'triangles', textures: 'textures', textureBytes: 'textureBytes', fileBytes: 'bytes' };

function resultOf(state: OptimizeState<VerifyResult>): OptimizeResult<VerifyResult> | null {
  return state.status === 'done' ? state.result : state.status === 'refused' || state.status === 'unchanged' ? state.kept : null;
}

/** A copy that passed every gate and is open in the preview. */
function isVerified(v: VerifyResult | undefined): boolean {
  return v !== undefined && v.gate.allowed && v.outputValid && v.previewAttached;
}

const budgetOn = (s: StripState) => s.options.budget?.enabled === true;

/** The attempts the budget mode would make for these textures and this lowest allowed resolution (cleanup first, then resize steps). */
function budgetCandidates(s: StripState) {
  return planBudgetCandidates(s.rows, s.resize.status === 'ok' ? s.options.budget!.floor : 'keep');
}

/** Why a budget run has nothing it could change (cleanup off and no authorised resize step). */
function budgetBlockedReason(s: StripState): string {
  const b = s.options.budget!;
  const tail = 'Switch a cleanup option on in Advanced, or allow a lower texture resolution.';
  if (s.resize.status !== 'ok') return `Cleanup is off and resizing is not available in this browser, so there is nothing to change. Switch a cleanup option on in Advanced.`;
  if (b.floor === 'keep') return `Cleanup is off and resizing is not allowed, so there is nothing to change. ${tail}`;
  return `Cleanup is off and no texture is larger than the lowest allowed resolution (${b.floor} px), so there is nothing to change. ${tail}`;
}

const KEPT = 'Parts, materials, variants, names and animations are kept.';
/** What cleanup does for the switches that are on (the text must never claim more than the options enable). */
export function cleanupDescription(o: { dedup: boolean; prune: boolean }, budget: boolean): string {
  if (o.prune && o.dedup) return `Cleanup runs automatically: ghost data (data nothing refers to) is removed and identical data is stored once. ${KEPT}`;
  if (o.prune) return `Ghost data (data nothing refers to) is removed. Identical data is not shared. ${KEPT}`;
  if (o.dedup) return `Identical data is stored once. Ghost data is kept. ${KEPT}`;
  return `Cleanup is off: nothing is removed or shared. ${budget ? 'Only a texture resolution the budget allows can change the file.' : 'Only a texture resolution you allow can change the file.'} ${KEPT}`;
}

/** True only when the optimized copy is the model in the viewer AND a 3D view is really drawing it. */
export const copyOnScreen = (variant: PreviewVariant, hasCopy: boolean, rendering: boolean): boolean => variant === 'optimized' && hasCopy && rendering;

const largestSideOf = (rows: readonly TextureRow[]): number | null => {
  const sides = rows.filter((r) => r.resizable).map((r) => Math.max(r.width ?? 0, r.height ?? 0));
  return sides.length > 0 ? Math.max(...sides) : null;
};

/** True when at least one selected change would really alter the file. */
function planEffective(s: StripState): boolean {
  // Budget mode decides from ITS plan (cleanup, or an authorised resize step); the hidden normal-mode resize choice is irrelevant.
  if (budgetOn(s)) return s.options.dedup || s.options.prune || budgetCandidates(s).length > 1;
  if (s.errors.size > 0) return false;
  if (s.options.dedup || s.options.prune) return true;
  if (s.resize.status !== 'ok') return false;
  const effective = effectiveMaxDimensions(s.rows, perTextureMax(s.rows, s.options));
  for (const [imageIndex, max] of effective) {
    const row = s.rows.find((r) => r.imageIndex === imageIndex);
    if (row && max < Math.max(row.width ?? 0, row.height ?? 0)) return true;
  }
  return false;
}

/** What the last run did to each texture's image: the sizes when resized, the reason when kept. */
export function textureResults(state: OptimizeState<VerifyResult>, stale: boolean): ReadonlyMap<number, string> {
  const out = new Map<number, string>();
  if (stale) return out;
  const images = state.status === 'done' ? state.result.images : state.status === 'unchanged' ? state.images : [];
  for (const img of images) {
    const text = img.status === 'resized' && img.fromSize && img.toSize
      ? `${img.fromSize[0]} \u00d7 ${img.fromSize[1]} to ${img.toSize[0]} \u00d7 ${img.toSize[1]}${img.fromBytes !== null && img.toBytes !== null ? `, ${formatBytes(img.fromBytes)} to ${formatBytes(img.toBytes)}` : ''}`
      : `Kept original: ${img.reason ?? 'left unchanged'}`;
    for (const t of img.textureIndices) out.set(t, text);
  }
  return out;
}

const PLAN_WHY = 'Choose a cleanup option or a smaller texture size to create a copy.';

function statusOf(s: StripState, stale: boolean): StripModel['status'] {
  const { state } = s;
  const result = resultOf(state);
  const kept = result && state.status !== 'done' ? ' The previous copy is kept.' : '';
  if (!s.availability.ok) return { text: s.availability.reason, tone: '', reasons: [] };
  switch (state.status) {
    case 'refused': return { text: `${state.reason}${kept}`, tone: 'error', reasons: state.items.map((i) => `${i.name} (${i.where}): ${i.reason}`) };
    case 'failed': return { text: `The optimization stopped: ${state.message} Nothing was kept; the original is unchanged.`, tone: 'error', reasons: [] };
    case 'timed-out': return { text: `The optimization took longer than ${Math.round(state.deadlineMs / 100) / 10} s in total and was stopped. Nothing was kept.`, tone: 'error', reasons: [] };
    case 'cancelled': return { text: 'Cancelled. Nothing was kept; the original is unchanged.', tone: '', reasons: [] };
    case 'unchanged': return { text: state.budget && state.budget.met && state.budget.chosen === null ? 'Original already meets the target' : 'No changes made', tone: '', reasons: [...(state.reasons ?? []), ...state.images.map((i) => `Image ${i.imageIndex} (${i.textureIndices.map((t) => `texture ${t}`).join(', ')}): ${i.reason ?? 'left unchanged'}`)] };
    case 'running': return { text: 'Working. The original file is not modified.', tone: '', reasons: [] };
    case 'done': {
      const v = state.result.verification;
      if (!isVerified(v)) {
        const reasons = v.gate.reasons.length > 0 ? v.gate.reasons : v.problems;
        return { text: `The copy failed verification and cannot be downloaded: ${reasons[0] ?? 'see the details.'}`, tone: 'error', reasons };
      }
      if (stale) return { text: 'The options changed. Create the optimized copy again to update it.', tone: '', reasons: [] };
      // A verified copy that is not smaller is never presented as a successful reduction.
      const original = state.result.verification.comparison.rows.find((r) => r.id === 'bytes')?.original ?? null;
      if (original !== null && state.result.output.byteLength >= original && !s.downloadStarted) return { text: NOT_SMALLER_READY, tone: '', reasons: [] };
      if (s.downloadStarted) return { text: 'Download started', tone: 'ok', reasons: [] };
      // Never claim a preview that is not on screen: without a working 3D view the copy is verified but not shown.
      if (s.rendering === false) return { text: NO_PREVIEW_READY, tone: 'ok', reasons: [] };
      return s.variant === 'optimized'
        ? { text: 'Copy ready \u2014 previewing optimized model', tone: 'ok', reasons: [] }
        : { text: 'Copy ready \u2014 showing the original. Choose Optimized to preview the copy.', tone: 'ok', reasons: [] };
    }
    default: return { text: 'Create an optimized copy to measure the real result. The original is never modified.', tone: '', reasons: [] };
  }
}

const fmtBreakdown = (b: SizeBreakdown | null | undefined): StripModel['breakdown'] => b ? {
  total: formatBytes(b.totalBytes), images: formatBytes(b.imageBytes), other: formatBytes(b.otherBytes), complete: b.complete,
  note: b.complete ? ([b.sharedImages ? `${b.sharedImages} image entr${b.sharedImages === 1 ? 'y points' : 'ies point'} at bytes another image already uses; those bytes are counted once.` : '', b.repeatedInJson ? `${b.repeatedInJson} identical image string${b.repeatedInJson === 1 ? ' is' : 's are'} stored separately in the JSON and each is counted; "Share exact duplicate data" stores them once.` : ''].filter(Boolean).join(' ') || null)
    : `The breakdown is incomplete: ${b.notes.slice(0, 2).join('; ')}. Embedded images are at least ${formatBytes(b.imageBytes)}.`,
} : null;

function targetText(b: BudgetOutcome, keptBytes: number | null): { text: string; met: boolean } | null {
  if (b.targetBytes === null) return null;
  const target = formatBytes(b.targetBytes);
  if (b.met) return { text: keptBytes === null ? `Original already meets the target (${target})` : `Target ${target} met`, met: true };
  return { text: keptBytes === null ? `Target ${target} not met. No verified copy was smaller, so the original is the best version.` : `Target ${target} not met. This is the smallest verified copy that was made.`, met: false };
}

function resultFor(s: StripState, verified: boolean, stale: boolean): StripResult | null {
  if (stale) return null;
  const { state } = s;
  if (state.status === 'unchanged' && state.budget) {
    const b = state.budget;
    return {
      headline: `${formatBytes(b.originalBytes)} \u00b7 original kept`, smaller: false, target: targetText(b, null), proof: [],
      explain: explainResult({ applied: [], removed: null, images: state.images, budget: b, floor: s.options.budget?.floor ?? null, breakdown: s.breakdown ?? null, smaller: false, largestSide: largestSideOf(s.rows) }),
    };
  }
  if (state.status !== 'done' || !verified) return null;
  const r = state.result, v = r.verification;
  const original = v.comparison.rows.find((x) => x.id === 'bytes')?.original ?? null;
  const head = original === null ? { text: `${formatBytes(r.output.byteLength)} (original size not measured)`, smaller: false } : resultHeadline(original, r.output.byteLength);
  const val = v.measurements?.validator;
  return {
    headline: head.text, smaller: head.smaller,
    target: r.budget ? targetText(r.budget, r.output.byteLength) : null,
    proof: preservationProof({
      semantics: v.semantics, newErrorIds: v.newErrorIds, originalHasVariants: s.originalHasVariants ?? true,
      validatorComparable: Boolean(val && !val.truncated && val.errorOccurrences) && !v.gate.reasons.some((x) => /validator result is missing|cut short|locations of the validator/.test(x)),
    }),
    explain: explainResult({ applied: r.report.applied ?? [], removed: v.semantics.removed, images: r.images, budget: r.budget ?? null, floor: budgetOn(s) ? s.options.budget!.floor : null, breakdown: s.copyBreakdown ?? null, smaller: head.smaller, largestSide: largestSideOf(s.rows) }),
  };
}

export function deriveStripModel(s: StripState): StripModel {
  const { state } = s;
  const running = state.status === 'running';
  const result = resultOf(state);
  const v = result?.verification;
  const verifiedCopy = isVerified(v);
  const stale = result !== null && s.copyKey !== null && s.copyKey !== optionsKey(s.options);
  const measured = verifiedCopy && !stale;
  const available = s.availability.ok;
  const budget = budgetOn(s);

  const rows: StripModel['rows'] = s.estimate.rows.map((e) => {
    if (measured && v) {
      const m = v.comparison.rows.find((r) => r.id === MEASURED_ID[e.id]);
      return { id: e.id, label: e.label, original: m?.shown.original ?? 'not measured', optimized: m?.shown.optimized ?? 'not measured', estimate: false, change: m ? changeText(m.original, m.optimized) : '' };
    }
    const fmt = FORMAT[e.id];
    // A value the options would change is a guess and carries a visible "~"; an unchanged value is not a guess.
    const guess = e.original !== null && e.optimized !== null && e.original !== e.optimized ? '~' : '';
    const change = changeText(e.original, e.optimized);
    return { id: e.id, label: e.label, original: e.original === null ? 'measuring\u2026' : fmt(e.original), optimized: e.optimized === null ? 'measuring\u2026' : `${guess}${fmt(e.optimized)}`, estimate: true, change: guess && change ? `${guess}${change}` : change };
  });

  const budgetError = budget ? (s.budgetError ?? (s.options.budget!.maxBytes === null ? 'Enter the maximum file size in MiB.' : null)) : null;
  const effective = planEffective(s);
  const previewWhy = !available ? (s.availability.ok ? null : s.availability.reason) : running ? 'An optimization is already running.' : budgetError ? budgetError : effective ? null : budget ? budgetBlockedReason(s) : s.errors.size > 0 ? 'Correct the highlighted size first.' : PLAN_WHY;
  const downloadOk = measured && !running && v !== undefined && v.gate.allowed && v.outputValid;
  const downloadWhy = downloadOk ? null : stale ? 'The options changed. Create the optimized copy again first.' : result && v && !isVerified(v) ? (v.gate.reasons[0] ?? v.problems[0] ?? 'The copy failed verification.') : 'Create the optimized copy first.';

  const step = (st: string) => ({ scanning: 'Checking the file', resizing: 'Resizing textures', transforming: 'Writing the copy', verifying: 'Checking the copy' } as Record<string, string>)[st];
  const progress = state.status === 'running'
    ? { fraction: state.fraction, text: `${state.attempt ? `Attempt ${state.attempt} of up to ${state.attemptsTotal}. ` : ''}Step ${state.completedSteps + 1} of at most ${state.totalSteps}: ${step(state.step)}. Textures done: ${state.imagesDone} of ${state.imagesTotal}.` }
    : null;

  return {
    title: 'Reduce file size',
    eyebrow: 'Rescue Lab',
    cleanup: { value: cleanupPreset(s.options), disabled: running || !available },
    cleanupText: cleanupDescription(s.options, budget),
    resize: { value: s.options.resize, disabled: running || !available || s.resize.status !== 'ok', unavailableReason: s.resize.status === 'unavailable' ? s.resize.reason : null },
    budget: { enabled: budget, raw: s.budgetRaw ?? '', error: budget ? s.budgetError ?? null : null, floor: s.options.budget?.floor ?? 1024, disabled: running || !available },
    column: measured ? { label: 'Optimized', source: 'measured' } : { label: ESTIMATE_LABEL, source: 'estimate' },
    estimateNote: measured ? null : ESTIMATE_NOTE,
    rows,
    breakdown: fmtBreakdown(s.breakdown),
    ghost: s.ghost ?? null,
    result: resultFor(s, verifiedCopy, stale),
    status: statusOf(s, stale),
    actions: {
      preview: { enabled: previewWhy === null, why: previewWhy },
      cancel: { visible: running },
      download: { enabled: downloadOk, why: downloadWhy },
      variantToggle: { enabled: verifiedCopy, value: s.variant, optimizedEnabled: verifiedCopy },
      discard: { enabled: result !== null && !running },
    },
    originalPreserved: verifiedCopy,
    stale,
    advanced: { open: s.advancedOpen, dedup: s.options.dedup, prune: s.options.prune, textures: s.rows, inputs: s.inputs, errors: s.errors, results: textureResults(s.state, stale) },
    progress,
    focus: s.focus,
  };
}

/** The strip actions alone, for callers (wiring) that must re-check before acting. */
export function stripActions(s: StripState): StripActions {
  return deriveStripModel(s).actions;
}

/** Where focus goes after an event. The result is always a control that exists and is not disabled. */
export function focusAfter(event: FocusEvent, m: Pick<StripModel, 'actions'> & Partial<Pick<StripModel, 'resize'>>): FocusTarget {
  switch (event) {
    case 'start': return m.actions.cancel.visible ? 'cancel' : 'status';
    case 'finish': return 'status';
    case 'cancel':
    case 'discard': return m.actions.preview.enabled ? 'preview' : 'status';
    case 'resize-options': return m.resize && m.resize.disabled ? 'status' : 'resize-select';
  }
}