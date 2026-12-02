// Pure view model for the "Reduce file size" strip: what each control shows and whether it is enabled. No DOM, no session
// or controller imports. This is the single place where Download, the Original/Optimized toggle and the focus target are
// decided. Estimates are display only; every number in the result comes from the verification of the copy.
import type { Bounds } from '../analysis/types';
import type { PreviewVariant } from '../controller';
import type { EstimateResult, EstimateRowId } from '../optimize/estimate';
import type { BudgetOutcome, OptimizeResult, OptimizeState } from '../optimize/session';
import { describeImageOutcome, explainResult, preservationProof, resultHeadline, type ProofItem, type SizeBreakdown } from '../optimize/reduce';
import { describePlacement, floorSuggestion, needsPlacement, unitCandidates, type Anchor } from '../optimize/placement';
import { describeSimplification } from '../optimize/simplifyReport';
import { describeUvEdits } from '../optimize/uvReport';
import type { UvTransform } from '../optimize/uvEdit';
import { planRun, type CompressionChoice, type RunPlan } from '../optimize/runPlan';
import { clampFloor, cleanupPreset, floorOptions, optionsKey, type CleanupPreset, type ResizePreset, type StripOptions } from '../optimize/stripOptions';
import type { TextureRow } from '../optimize/textureUsage';
import { destinationLabel, profileOfDestination } from '../profiles/destination';
import type { Budgets, Destination } from '../settings';
import type { ComparisonRowId } from '../optimize/compare';
import type { VerifyResult } from '../optimize/verify';
import type { Verdict } from '../profiles/evaluate';
import { resultLabelFor } from '../profiles/verdictResult';
import { formatBytes } from '../sizeCheck';
import type { ViewMode } from '../viewport/diagnosticViews';
import { EDIT_DOWNLOAD_WHY, EDIT_NEEDS_3D, EDIT_NO_NORMAL_REPAIR, editorSectionFor, SECTION_LABEL, type EditViewState } from './editDetailModel';

export type ColumnSource = 'estimate' | 'measured';
export type FocusTarget = 'preview' | 'cancel' | 'status' | 'resize-select' | 'placement-units';
export type FocusEvent = 'start' | 'finish' | 'cancel' | 'discard' | 'resize-options' | 'placement-options';

export interface StripActions {
  preview: { enabled: boolean; why: string | null };
  /** The optimization button's label: Create optimized copy while the Original is shown, Optimize while the copy is shown (R17.2, R17.5). */
  previewLabel: string;
  cancel: { visible: boolean };
  download: { enabled: boolean; why: string | null };
  variantToggle: { enabled: boolean; value: PreviewVariant; optimizedEnabled: boolean };
  discard: { enabled: boolean };
  /** "Edit detail": opens Edit mode; `active` while Edit mode is open. */
  edit: { enabled: boolean; why: string | null; active: boolean; /** Names the operation of the current view mode. */ label: string };
}

export interface StripResult {
  /** "Original: Needs corrections \u2192 Copy: Meets the checked requirements" for the active profile; null for Custom or when not measured. */
  verdictLine?: string | null;
  /** "830.0 KiB ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ 457.9 KiB Ãƒâ€šÃ‚Â· 44.8% smaller" (measured), or the explicit not-smaller form. */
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
  /** "Lowest allowed texture resolution": the floor of the size ladder. Disabled while running or when resizing is unavailable. */
  floor: {
    /** The value shown: the stored floor, clamped to what Budgets allows. */
    value: ResizePreset;
    /** Only the options at most the Budgets largest texture side, plus 'keep' last. */
    options: readonly ResizePreset[];
    disabled: boolean;
    unavailableReason: string | null;
    /** One visible sentence when the stored value was lowered because of Budgets; null otherwise. */
    note: string | null;
  };
  /** The file-size target from Budgets, the read-only texture limit line, and (only when it applies) the cap line. */
  target: { text: string; limitText: string; capText: string | null };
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
  /** Requirement 7.5: shown while a compression is chosen (and allowed): what a viewer needs, and which profile allows it. */
  compressionNote: string | null;
  advanced: { open: boolean; /** Parts with an Edit mode level of detail ("Edited detail: N parts"). */ editedParts: number; /** Largest shape change simplification may make (mm). */ maxDeviationMm: number; dedup: boolean; prune: boolean; /** "Compress geometry": the choices the active profile allows (empty = the control is not shown) and the chosen one. */ compression: { value: CompressionChoice; choices: ReadonlyArray<{ value: CompressionChoice; label: string }> }; /** Store textures in a smaller format, and the note shown when WebP is allowed by the profile but not available here. */ encode: { checked: boolean; note: string | null }; textures: readonly TextureRow[]; inputs: ReadonlyMap<number, string>; errors: ReadonlyMap<number, string>; /** Per texture, what the last run did to its image (empty before a run or when the options changed). */ results: ReadonlyMap<number, string> };
  progress: { fraction: number; text: string } | null;
  /** Placement and unit fix (Advanced). hidden when nothing applies to the opened model. */
  placement: PlacementModel;
  /** Outside Advanced: one line when the destination's placement rule fails for the original and a control can fix it. */
  placementLine: string | null;
  /** R17.4: shown next to the button while the Original is shown and a copy exists. */
  replaceNote: string | null;
  /** Shown next to "Optimize" when Budgets would redo values set by hand in the editor. */
  overrideNote: string | null;
  /** "Undo last change" is offered. */
  canUndo: boolean;
  /** The neutral Floor suggestion (never applied by itself); null unless the destination's floor rule fails and the anchor is not Wall or Ceiling. */
  floorHint: string | null;
  focus: FocusTarget | null;
}

export type PlacementModel =
  | { kind: 'hidden' }
  | { kind: 'text'; text: string }
  | { kind: 'controls'; anchor: Anchor; move: [number, number, number]; units: { value: string; choices: ReadonlyArray<{ value: string; label: string }> } | null };

/** What the strip needs to know about the placement of the opened model (null before the analysis is done). */
export interface PlacementState {
  /** Measured bounds of the original; null when missing. */
  bounds: Bounds | null;
  /** placementRefusal of the original JSON. */
  refusal: string | null;
  /** The destination's placement rules that fail for the original. */
  fails: { floor: boolean; scale: boolean };
  /** The destination's verdict for the original; when present it decides the Floor suggestion (task 14.8 supplies it). Otherwise fails.floor stands in for it. */
  verdict?: Pick<Verdict, 'results'> | null;
}

/** Everything the strip needs, as plain data. The controller gathers it; this module only reads it. */
export interface StripState {
  /** The Pivot view of the view-mode bar is selected: the editor entry reads "Adjust pivot" and opens on Pivot. */
  pivotView?: boolean;
  /** One level of Undo is available (the copy before the last verified change). */
  canUndo?: boolean;
  /** While the copy is shown: what "Optimize" (Budgets) would redo of the values set by hand in the editor; null = nothing. */
  overrideNote?: string | null;
  availability: { ok: true } | { ok: false; reason: string };
  resize: { status: 'checking' } | { status: 'ok'; webp?: boolean } | { status: 'unavailable'; reason: string };
  options: StripOptions;
  /** The live Budgets and the destination: the target and the caps of every attempt come from them. */
  budgets: Budgets;
  destination: Destination;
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
  /** Set by the wiring when it already lowered the stored floor because of Budgets: the value it had before (for the note). */
  floorLoweredFrom?: ResizePreset;
  /**
   * True when a 3D view is actually drawing (WebGL started and its context is not lost). A verified copy is attached to the
   * controller either way; only this says whether it is really on screen. Optional for callers that always render.
   */
  rendering?: boolean;
  /** Breakdown of the open (original) file. */
  breakdown?: SizeBreakdown | null;
  /** Breakdown of the copy that was kept, for the explanation. */
  copyBreakdown?: SizeBreakdown | null;
  /** Unreferenced data the analysis found in the original. */
  ghost?: string | null;
  /** The active non-Custom profile's verdict for the original and for the copy (null when the copy could not be read). */
  verdicts?: { original: Verdict; copy: Verdict | null } | null;
  originalHasVariants?: boolean;
  placementState?: PlacementState | null;
  /** The UV mapping chosen per part (glTF mesh) for the current run; "What was done" names its values. */
  uvTransforms?: ReadonlyMap<number, UvTransform>;
  /** What the shown copy already contains from earlier runs (relative to the Original): parts with a baked UV change and the placement. */
  carried?: { uvMeshes: readonly number[]; placement: { factor: number; offset: readonly number[] } | null };
  /** Edit mode (task 17.2). Absent = closed. */
  edit?: EditViewState;
  /** The current view mode: it names the entry button. */
  viewMode?: ViewMode;
}

/** The editor entry button: its label names the operation of the view mode; Normals has none (inspection only). */
export const EDIT_INSPECTION_ONLY = 'Inspection only: no normal repair exists';
function editEntry(s: StripState, available: boolean, running: boolean, editing: boolean): StripModel['actions']['edit'] {
  const mode = s.viewMode ?? 'material';
  const section = s.pivotView ? 'geometry' : editorSectionFor(mode); // the Pivot view is editable whatever the render mode
  const label = s.pivotView ? 'Adjust pivot' : section === 'inspect-only' ? EDIT_INSPECTION_ONLY : SECTION_LABEL[section];
  const why = !available ? (s.availability.ok ? null : s.availability.reason) : running ? 'An optimization is already running.' : s.rendering === false ? EDIT_NEEDS_3D : section === 'inspect-only' ? EDIT_NO_NORMAL_REPAIR : null;
  return { enabled: available && !running && !editing && s.rendering !== false && section !== 'inspect-only', why, active: editing, label };
}

export const PLACEMENT_UNMEASURED = 'Placement cannot be fixed here because the model\'s bounds could not be measured exactly.';
export const FLOOR_HINT_TEXT = 'The model\'s lowest point is not at Y = 0. The Floor anchor puts its bottom centre at the origin.';
const f2 = (v: number): string => (Math.round(v * 100) / 100).toFixed(2);
export function unitChoiceLabel(label: string, size: readonly number[]): string {
  const base = label.replace(/ \(\u00d7[^)]*\)$/, '');
  return `${base}${base.includes(':') ? ' \u2192 ' : ': '}${size.map(f2).join(' \u00d7 ')} m`;
}

/** The Floor suggestion: text only when the destination's floor rule fails and the chosen anchor is not Wall or Ceiling. */
function floorHintOf(p: PlacementState, anchor: Anchor): string | null {
  const verdict = p.verdict !== undefined ? p.verdict : p.fails.floor ? { results: [{ ruleId: 'resting-on-floor', status: 'fail' }] } as unknown as Pick<Verdict, 'results'> : null;
  return floorSuggestion(verdict, anchor) ? FLOOR_HINT_TEXT : null;
}

/** Shown only when it applies; never preselected (the select follows the options, which start empty). */
export function placementModel(s: Pick<StripState, 'placementState' | 'options'>): { model: PlacementModel; line: string | null; floorHint: string | null } {
  const p = s.placementState;
  if (!p) return { model: { kind: 'hidden' }, line: null, floorHint: null };
  if (!p.bounds || p.bounds.approximate) return { model: { kind: 'text', text: PLACEMENT_UNMEASURED }, line: null, floorHint: null };
  const candidates = unitCandidates(p.bounds);
  if (p.refusal) return { model: needsPlacement(p.bounds).floor || needsPlacement(p.bounds).centre || candidates.length > 0 ? { kind: 'text', text: p.refusal } : { kind: 'hidden' }, line: null, floorHint: null };
  const choice = s.options.placement;
  const floorHint = floorHintOf(p, choice?.anchor ?? { kind: 'keep' });
  if (candidates.length === 0) return { model: { kind: 'hidden' }, line: null, floorHint };
  const units = { value: choice?.unitFactor == null ? 'none' : String(choice.unitFactor), choices: [{ value: 'none', label: 'No change' }, ...candidates.map((c) => ({ value: String(c.factor), label: unitChoiceLabel(c.label, c.size) }))] };
  const line = p.fails.scale ? 'This model is not in metres \u2014 see Fix units in Advanced.' : null;
  return { model: { kind: 'controls', anchor: choice?.anchor ?? { kind: 'keep' }, move: choice?.move ?? [0, 0, 0], units }, line, floorHint };
}

export const ESTIMATE_LABEL = 'Estimated after optimization';
export const ESTIMATE_NOTE = '~ Estimate: texture bytes are assumed to shrink in proportion to pixel area, which real PNG and JPEG files often do not. The real result is measured when you create the optimized copy.';
export const NO_PREVIEW_READY = 'Copy ready \u2014 verified. The 3D preview is not available in this browser, so the copy is not shown; you can still download it.';
export const NOT_SMALLER_READY = 'Copy verified, but it is not smaller than the original. See "What was done" for what ran and why it saved nothing.';
/** D1: a verified copy the user asked a position or UV change of, which is not smaller. Said plainly, and it can be downloaded. */
export const notSmallerPositionOnly = (original: number, copy: number, placement: boolean, uv: boolean): string =>
  `The copy is not smaller (${formatBytes(original)} \u2192 ${formatBytes(copy)}) because it only changes ${placement && uv ? 'position and UV mapping' : placement ? 'position' : 'UV mapping'}; it was verified and can be downloaded.`;
export const CREATE_LABEL = 'Create optimized copy';
export const OPTIMIZE_LABEL = 'Optimize';
export const REPLACE_NOTE = 'Replaces the current optimized copy.';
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
const FORMAT: Record<EstimateRowId, (n: number) => string> = { triangles: count, textures: count, largestTexture: (n) => (n > 0 ? `${count(n)} px` : '—'), textureBytes: formatBytes, fileBytes: formatBytes };
const MEASURED_ID: Record<EstimateRowId, ComparisonRowId> = { triangles: 'triangles', textures: 'textures', largestTexture: 'largestTexture', textureBytes: 'textureBytes', fileBytes: 'bytes' };

function resultOf(state: OptimizeState<VerifyResult>): OptimizeResult<VerifyResult> | null {
  return state.status === 'done' ? state.result : state.status === 'refused' || state.status === 'unchanged' || state.status === 'failed' || state.status === 'cancelled' || state.status === 'timed-out' ? state.kept ?? null : null;
}

/** A copy that passed every gate and is open in the preview. */
function isVerified(v: VerifyResult | undefined): boolean {
  return v !== undefined && v.gate.allowed && v.outputValid && v.previewAttached;
}

/** The plain inputs of one run plan. The model and the wiring both build the plan from these, so Create does what the strip says. */
export interface PlanContext {
  budgets: Budgets;
  destination: Destination;
  rows: readonly TextureRow[];
  options: StripOptions;
  fileBytes: number | null;
  /** Rendered triangles of the original; null until the analysis is done. */
  triangles: number | null;
  resizeAvailable: boolean;
}

/** The attempts a run would make: always planned from the live Budgets and the destination's profile. */
export function planForStrip(c: PlanContext): RunPlan {
  return planRun({
    budgets: c.budgets, profile: profileOfDestination(c.destination), rows: c.rows, originalBytes: c.fileBytes ?? 0, renderedTriangles: c.triangles,
    cleanup: { dedup: c.options.dedup, prune: c.options.prune }, floor: c.options.floor, overrides: c.options.overrides, resizeAvailable: c.resizeAvailable,
    // Re-encoding runs in the same canvas worker as resizing: without it there is nothing to encode with.
    encode: c.options.encode && c.resizeAvailable,
    compression: c.options.compression,
    ...(c.options.placement ? { placement: c.options.placement } : {}),
    simplify: { maxDeviationMm: c.options.maxDeviationMm ?? 1, perMesh: c.options.perMesh ?? new Map() }, uvEdit: (c.options.uv?.size ?? 0) > 0,
  });
}

function planOf(s: StripState): RunPlan {
  const original = (id: EstimateRowId) => s.estimate.rows.find((r) => r.id === id)?.original ?? null;
  return planForStrip({ budgets: s.budgets, destination: s.destination, rows: s.rows, options: s.options, fileBytes: original('fileBytes'), triangles: original('triangles'), resizeAvailable: s.resize.status === 'ok' });
}

const KEPT = 'Parts, materials, variants, names and animations are kept.';
/** What cleanup does for the switches that are on (the text must never claim more than the options enable). */
export function cleanupDescription(o: { dedup: boolean; prune: boolean }): string {
  if (o.prune && o.dedup) return `Cleanup runs automatically: ghost data (data nothing refers to) is removed and identical data is stored once. ${KEPT}`;
  if (o.prune) return `Ghost data (data nothing refers to) is removed. Identical data is not shared. ${KEPT}`;
  if (o.dedup) return `Identical data is stored once. Ghost data is kept. ${KEPT}`;
  return `Cleanup is off: nothing is removed or shared. Only a texture resolution the budgets allow can change the file. ${KEPT}`;
}

/** True only when the optimized copy is the model in the viewer AND a 3D view is really drawing it. */
export const copyOnScreen = (variant: PreviewVariant, hasCopy: boolean, rendering: boolean): boolean => variant === 'optimized' && hasCopy && rendering;

const largestSideOf = (rows: readonly TextureRow[]): number | null => {
  const sides = rows.filter((r) => r.resizable).map((r) => Math.max(r.width ?? 0, r.height ?? 0));
  return sides.length > 0 ? Math.max(...sides) : null;
};

/** "Target: 4.00 MiB from Budgets (Shopify)", plus a cap line when a texture is larger than the largest side the Budgets allow. */
export function targetLine(s: Pick<StripState, 'budgets' | 'destination' | 'rows'>): StripModel['target'] {
  const side = s.budgets.maxTextureDimension;
  const largest = largestSideOf(s.rows);
  return {
    text: `Target: ${formatBytes(Math.round(s.budgets.fileSizeMiB * 1024 * 1024))} from Budgets (${destinationLabel(s.destination)})`,
    limitText: `Textures: at most ${side} px (Budgets)`,
    capText: largest !== null && largest > side ? `Textures above ${side} px are lowered to ${side} px (Budgets).` : null,
  };
}

const floorWords = (v: ResizePreset): string => (v === 'keep' ? '"Do not resize textures"' : `${v} px`);
/** Requirement 2.5: the one sentence that says the stored lowest allowed resolution was lowered, and why. */
export function floorNote(to: ResizePreset, largestSide: number): string {
  return `Lowest allowed resolution lowered to ${floorWords(to)} because Budgets allows at most ${largestSide} px.`;
}

/** The compressions the active profile allows, as the choices of the Advanced control. Empty when it allows none. */
export function compressionChoices(destination: Destination): Array<{ value: CompressionChoice; label: string }> {
  const allowed = profileOfDestination(destination).allowedCompression;
  if (allowed.length === 0) return [];
  return [{ value: 'none', label: 'None' }, ...allowed.map((value) => ({ value: value as CompressionChoice, label: value === 'draco' ? 'Draco' : 'Meshopt' }))];
}
const COMPRESSION_EXTENSION: Record<'draco' | 'meshopt', string> = { draco: 'KHR_draco_mesh_compression', meshopt: 'EXT_meshopt_compression' };
/** Requirement 7.5. Null unless a compression the profile allows is chosen. */
export function compressionNote(s: Pick<StripState, 'options' | 'destination'>): string | null {
  const c = s.options.compression;
  if (c === 'none' || !profileOfDestination(s.destination).allowedCompression.includes(c)) return null;
  return `Compressed geometry needs a viewer that supports ${COMPRESSION_EXTENSION[c]}. The ${profileOfDestination(s.destination).label} profile allows it.`
}
export const WEBP_NOTE = 'WebP is not available in this browser; JPEG and PNG are used.';
function webpNote(s: Pick<StripState, 'resize' | 'destination' | 'options'>): string | null {
  return s.options.encode && s.resize.status === 'ok' && s.resize.webp === false && profileOfDestination(s.destination).allowedImageTypes.includes('image/webp') ? WEBP_NOTE : null;
}

/** What the last run did to each texture's image: the sizes when resized, the reason when kept. */
export function textureResults(state: OptimizeState<VerifyResult>, stale: boolean): ReadonlyMap<number, string> {
  const out = new Map<number, string>();
  if (stale) return out;
  const images = state.status === 'done' ? state.result.images : state.status === 'unchanged' ? state.images : [];
  for (const img of images) {
    const text = img.fromMime !== undefined ? describeImageOutcome(img) : img.status === 'resized' && img.fromSize && img.toSize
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
  if (s.edit && s.edit.phase !== 'off') return { text: 'Edit mode: the preview is not verified. Apply makes a verified copy, Discard keeps what you had.', tone: '', reasons: [] };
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
      if (original !== null && state.result.output.byteLength >= original && !s.downloadStarted) {
        const r = state.result.report;
        const onlyPosition = Boolean(r.placement) || (r.uvEdited?.length ?? 0) > 0;
        if (onlyPosition && (r.resizedImages?.length ?? 0) === 0 && !(r.simplified?.parts.length)) return { text: notSmallerPositionOnly(original, state.result.output.byteLength, Boolean(r.placement), (r.uvEdited?.length ?? 0) > 0), tone: '', reasons: [] };
        return { text: NOT_SMALLER_READY, tone: '', reasons: [] };
      }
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

/** UV lines for everything the shown copy holds: this run's edits plus parts edited in earlier runs (Requirement 17.9). */
function uvLinesFor(edited: ReadonlyArray<{ mesh: number; split: boolean }> | undefined, s: StripState): string[] {
  const own = edited ?? [];
  const extra = (s.carried?.uvMeshes ?? []).filter((m) => !own.some((e) => e.mesh === m));
  if (extra.length === 0) return describeUvEdits(own, s.uvTransforms);
  return describeUvEdits([...own, ...extra.map((mesh) => ({ mesh, split: false }))], undefined);
}

function resultFor(s: StripState, verified: boolean, stale: boolean): StripResult | null {
  if (stale) return null;
  const { state } = s;
  if (state.status === 'unchanged' && state.budget) {
    const b = state.budget;
    return {
      headline: `${formatBytes(b.originalBytes)} \u00b7 original kept`, smaller: false, target: targetText(b, null), proof: [],
      explain: explainResult({ applied: [], removed: null, images: state.images, budget: b, floor: s.options.floor, breakdown: s.breakdown ?? null, smaller: false, copyWritten: false, largestSide: largestSideOf(s.rows) }),
    };
  }
  if (state.status !== 'done' || !verified) return null;
  const r = state.result, v = r.verification;
  const original = v.comparison.rows.find((x) => x.id === 'bytes')?.original ?? null;
  const head = original === null ? { text: `${formatBytes(r.output.byteLength)} (original size not measured)`, smaller: false } : resultHeadline(original, r.output.byteLength);
  const val = v.measurements?.validator;
  const vs = s.verdicts;
  const verdictLine = vs ? `Original: ${resultLabelFor(vs.original.status, 0)} \u2192 Copy: ${vs.copy ? resultLabelFor(vs.copy.status, 0) : 'not checked'}` : null;
  return {
    headline: head.text, smaller: head.smaller, verdictLine,
    target: r.budget ? targetText(r.budget, r.output.byteLength) : null,
    proof: preservationProof({
      semantics: v.semantics, newErrorIds: v.newErrorIds, originalHasVariants: s.originalHasVariants ?? true,
      validatorComparable: Boolean(val && !val.truncated && val.errorOccurrences) && !v.gate.reasons.some((x) => /validator result is missing|cut short|locations of the validator/.test(x)),
    }),
    explain: explainResult({ applied: r.report.applied ?? [], removed: v.semantics.removed, images: r.images, budget: r.budget ?? null, floor: s.options.floor, breakdown: s.copyBreakdown ?? null, smaller: head.smaller, largestSide: largestSideOf(s.rows), placementLines: (r.report.placement ?? s.carried?.placement) ? describePlacement((r.report.placement ?? s.carried!.placement)!, v.measurements?.metrics?.bounds ?? null) : [], simplifyLines: [...describeSimplification(r.report.simplified), ...((r.report.oriented ?? []).length > 0 ? [`Turned ${(r.report.oriented ?? []).reduce((n, o) => n + o.flipped, 0).toLocaleString('en-US')} flipped faces on ${(r.report.oriented ?? []).length} part${(r.report.oriented ?? []).length === 1 ? '' : 's'} so they face the way their normals point (shape and shading unchanged).`] : [])], uvLines: uvLinesFor(r.report.uvEdited, s), compressionSkipped: r.report.compressionSkipped ?? null }),
  };
}

function floorModel(s: StripState, running: boolean, available: boolean): StripModel['floor'] {
  const side = s.budgets.maxTextureDimension;
  const clamp = clampFloor(s.options.floor, side);
  const note = clamp.changed || s.floorLoweredFrom !== undefined ? floorNote(clamp.floor, side) : null;
  return { value: clamp.floor, options: floorOptions(side), disabled: running || !available || s.resize.status !== 'ok', unavailableReason: s.resize.status === 'unavailable' ? s.resize.reason : null, note };
}

export function deriveStripModel(s: StripState): StripModel {
  const { state } = s;
  const running = state.status === 'running';
  const result = resultOf(state);
  const v = result?.verification;
  const verifiedCopy = isVerified(v);
  const stale = result !== null && s.copyKey !== null && s.copyKey !== optionsKey(s.options, { budgets: s.budgets, destination: s.destination });
  const measured = verifiedCopy && !stale;
  const available = s.availability.ok;
  const editing = s.edit !== undefined && s.edit.phase !== 'off';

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

  // Create is enabled when the planner returns at least one attempt; the reason it cannot is the planner's.
  const plan = available && !running ? planOf(s) : null;
  const previewWhy = !available ? (s.availability.ok ? null : s.availability.reason) : editing ? 'Apply or Discard Edit mode first.' : running ? 'An optimization is already running.' : s.errors.size > 0 ? 'Correct the highlighted size first.' : plan!.attempts.length > 0 ? null : plan!.reason ?? PLAN_WHY;
  const downloadOk = measured && !running && !editing && v !== undefined && v.gate.allowed && v.outputValid;
  const downloadWhy = downloadOk ? null : editing ? EDIT_DOWNLOAD_WHY : stale ? 'The options changed. Create the optimized copy again first.' : result && v && !isVerified(v) ? (v.gate.reasons[0] ?? v.problems[0] ?? 'The copy failed verification.') : 'Create the optimized copy first.';

  const step = (st: string) => ({ scanning: 'Checking the file', resizing: 'Resizing textures', transforming: 'Writing the copy', verifying: 'Checking the copy' } as Record<string, string>)[st];
  const progress = state.status === 'running'
    ? { fraction: state.fraction, text: `${state.attempt ? `Attempt ${state.attempt} of up to ${state.attemptsTotal}. ` : ''}Step ${state.completedSteps + 1} of at most ${state.totalSteps}: ${step(state.step)}. Textures done: ${state.imagesDone} of ${state.imagesTotal}.` }
    : null;

  return {
    title: 'Reduce file size',
    eyebrow: 'Rescue Lab',
    cleanup: { value: cleanupPreset(s.options), disabled: running || !available },
    cleanupText: cleanupDescription(s.options),
    floor: floorModel(s, running, available),
    target: targetLine(s),
    column: measured ? { label: 'Optimized', source: 'measured' } : { label: ESTIMATE_LABEL, source: 'estimate' },
    estimateNote: measured ? null : ESTIMATE_NOTE,
    rows,
    breakdown: fmtBreakdown(s.breakdown),
    ghost: s.ghost ?? null,
    result: resultFor(s, verifiedCopy, stale),
    status: statusOf(s, stale),
    actions: {
      preview: { enabled: previewWhy === null, why: previewWhy },
      previewLabel: s.variant === 'optimized' && result !== null ? OPTIMIZE_LABEL : CREATE_LABEL,
      cancel: { visible: running },
      download: { enabled: downloadOk, why: downloadWhy },
      variantToggle: { enabled: verifiedCopy, value: verifiedCopy ? s.variant : 'original', optimizedEnabled: verifiedCopy },
      discard: { enabled: result !== null && !running && !editing },
      edit: editEntry(s, available, running, editing),
    },
    originalPreserved: verifiedCopy,
    stale,
    compressionNote: compressionNote(s),
    advanced: { open: s.advancedOpen, editedParts: new Set([...(s.options.perMesh?.keys() ?? []), ...(s.options.uv?.keys() ?? [])]).size, maxDeviationMm: s.options.maxDeviationMm ?? 1, dedup: s.options.dedup, prune: s.options.prune, compression: { value: compressionChoices(s.destination).some((c) => c.value === s.options.compression) ? s.options.compression : 'none', choices: compressionChoices(s.destination) }, encode: { checked: s.options.encode, note: webpNote(s) }, textures: s.rows, inputs: s.inputs, errors: s.errors, results: textureResults(s.state, stale) },
    progress,
    placement: placementModel(s).model,
    placementLine: placementModel(s).line,
    replaceNote: s.variant === 'original' && result !== null ? REPLACE_NOTE : null,
    overrideNote: s.variant === 'optimized' && result !== null ? s.overrideNote ?? null : null,
    canUndo: s.canUndo === true,
    floorHint: placementModel(s).floorHint,
    focus: s.focus,
  };
}

/** The strip actions alone, for callers (wiring) that must re-check before acting. */
export function stripActions(s: StripState): StripActions {
  return deriveStripModel(s).actions;
}

/** Where focus goes after an event. The result is always a control that exists and is not disabled. */
export function focusAfter(event: FocusEvent, m: Pick<StripModel, 'actions'> & Partial<Pick<StripModel, 'floor' | 'placement'>>): FocusTarget {
  switch (event) {
    case 'start': return m.actions.cancel.visible ? 'cancel' : 'status';
    case 'finish': return 'status';
    case 'cancel':
    case 'discard': return m.actions.preview.enabled ? 'preview' : 'status';
    case 'placement-options': return m.placement?.kind === 'controls' && m.placement.units ? 'placement-units' : 'status';
    case 'resize-options': return m.floor && m.floor.disabled ? 'status' : 'resize-select';
  }
}