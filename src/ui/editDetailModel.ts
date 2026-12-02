// Plain data and wording of Edit mode (task 17.2): no DOM, no Three.js, no controller.
import type { ViewMode } from '../viewport/diagnosticViews';
import { anchorPlacement, anchorPoint, type Anchor } from '../optimize/placement';
import type { Bounds } from '../analysis/types';
import { IDENTITY_UV, lockedScale, repeatSizeOf, scaleForRepeatSize, texelDensityOf, isFiniteTransform, type BakedReason, type UvTransform } from '../optimize/uvEdit';
import { tagsMatch, type PreviewTag } from '../optimize/previewTag';

export const EDIT_PREVIEW_LABEL = 'Edit preview, not verified';
export const EDIT_DOWNLOAD_WHY = 'Leave Edit mode (Apply or Discard) before downloading.';
export const EDIT_NEEDS_3D = 'Edit mode needs the 3D preview.';
export const EDIT_ABOVE_LIMIT = 'Above the shape-change limit: Apply keeps it because you chose it, and the copy is verified against this measured change';
export const EDIT_MIN_RATIO = 0.05;
/** The viewer label: the copy on screen is the unverified Edit preview while Edit mode is open. */
export const viewerLabelText = (showingCopy: boolean, editOpen: boolean): string => (showingCopy ? (editOpen ? EDIT_PREVIEW_LABEL : 'Showing: Optimized copy') : 'Showing: Original');

export type EditTarget = 'model' | 'mesh';

/** Everything the panel shows, as plain data. */
export interface EditViewState {
  phase: 'off' | 'starting' | 'active';
  /** The target the slider controls now (a part target falls back to the model when the selection no longer maps to a part). */
  target: EditTarget;
  /** Share of the triangles kept for the current target, 0.05 to 1. */
  ratio: number;
  /** The selected part's name when it can be edited, else null. */
  partName: string | null;
  /** Why "Selected part" is disabled, or null when it is enabled. */
  partWhy: string | null;
  trianglesBefore: number | null;
  trianglesAfter: number | null;
  /** Largest measured shape change of the edited parts, in mm; null before the first measurement. */
  deviationMm: number | null;
  limitMm: number;
  /** A request is waiting or running. */
  waiting: boolean;
  error: string | null;
  /** Set while the target is a part: that part's own triangle numbers (trianglesBefore/After then are the whole file's). */
  part?: { name: string; before: number; after: number; cannotReduce: boolean };
}

export const cannotReduceText = (triangles: number): string => `This part has ${count(triangles)} triangles; it cannot be reduced further within the limit.`;

export const OFF_VIEW: EditViewState = { phase: 'off', target: 'model', ratio: 1, partName: null, partWhy: null, trianglesBefore: null, trianglesAfter: null, deviationMm: null, limitMm: 1, waiting: false, error: null };

const count = (n: number) => n.toLocaleString('en-US');
export const aboveLimit = (v: Pick<EditViewState, 'deviationMm' | 'limitMm'>): boolean => v.deviationMm !== null && v.deviationMm > v.limitMm;
export const mmText = (v: number): string => (Math.round(v * 100) / 100).toFixed(2);
export function readoutText(v: EditViewState): string {
  const a = v.trianglesBefore === null ? '\u2026' : count(v.trianglesBefore);
  const b = v.trianglesAfter === null ? '\u2026' : count(v.trianglesAfter);
  const dev = `Largest shape change ${v.deviationMm === null ? '0.00' : mmText(v.deviationMm)} mm (limit ${mmText(v.limitMm)} mm)`;
  if (v.part) {
    const lead = v.part.cannotReduce ? cannotReduceText(v.part.before) : `${v.part.name}: ${count(v.part.before)} \u2192 ${count(v.part.after)} triangles`;
    return `${lead} \u00b7 Whole file: ${a} \u2192 ${b} \u00b7 ${dev}`;
  }
  return `Triangles: ${a} \u2192 ${b} \u00b7 ${dev}`;
}

// ---- Editor session model (task 10.1): sections by view mode, pending edits per target, selection-driven target ----

/** Button labels: each names the operation it performs (Requirement 5.5). */
export const LABEL_REDUCE_TRIANGLES = 'Reduce triangles';
export const LABEL_ADJUST_UV = 'Adjust UV mapping';
export const LABEL_SET_PIVOT = 'Set pivot';
export const LABEL_MOVE_OBJECT = 'Move object';
export const LABEL_APPLY = 'Apply';
export const LABEL_DISCARD = 'Discard';
export const EDIT_NO_NORMAL_REPAIR = 'No normal repair exists in this version.';
export const TARGET_WHOLE_MODEL_NAME = 'Whole model';
export const TARGET_WHOLE_MODEL_NOTE = 'Nothing is selected, so the whole model is the target.';

export type EditorSection = 'geometry' | 'uv' | 'material-link' | 'inspect-only';

/** Requirements 5.1-5.4: a total function over the four view modes. */
export function editorSectionFor(mode: ViewMode): EditorSection {
  switch (mode) {
    case 'wireframe': return 'geometry';
    case 'uv': return 'uv';
    case 'material': return 'material-link';
    case 'normals': return 'inspect-only';
  }
}

/** Heading of each section; the inspect-only section has no editing control, so its text is a sentence. */
export const SECTION_LABEL: Readonly<Record<EditorSection, string>> = {
  geometry: LABEL_REDUCE_TRIANGLES,
  uv: LABEL_ADJUST_UV,
  'material-link': LABEL_ADJUST_UV,
  'inspect-only': EDIT_NO_NORMAL_REPAIR,
};

// ---- UV session state (task 12.6): pure, immutable; every function returns a new state ----

export const UV_BAKED_TEXT: Readonly<Record<Exclude<BakedReason, null>, string>> = {
  'packed-0-1': 'This UV set looks baked or packed into one atlas (all inside 0-1, no overlap). Editing it can break the texture.',
  'second-set-occlusion': 'This UV set is a second set used for occlusion or lightmap. Editing it can break the baked texture.',
};
export const UV_NOT_FINITE_TEXT = 'That value is not a usable number, so the previous mapping was kept.';
export const UV_ZERO_SCALE_TEXT = 'A scale of 0 would collapse the mapping, so the previous mapping was kept.';
export const UV_REPEAT_TEXT = 'The repeat size must be a number above 0 metres, so the previous mapping was kept.';

type Axis = 'u' | 'v';
export interface UvEditState {
  /** The mapping being edited; unapplied until Apply. */
  transform: UvTransform;
  /** The mapping at the start of the session: Reset returns here. */
  start: UvTransform;
  /** Lock proportions, on by default. */
  lock: boolean;
  /** Metres of surface per UV unit at the start mapping, per axis; null when it could not be measured. */
  worldPerUv: { u: number; v: number } | null;
  /** Base-colour texels per metre at the start mapping, per axis; null when unknown. */
  baseDensity: { u: number; v: number } | null;
  baked: BakedReason;
  /** The user chose "Edit anyway" for a baked or atlas set. */
  editAnyway: boolean;
  /** Fixed reason the edit is refused (other UV set, existing KHR_texture_transform, accessor kind), or null. */
  blockReason: string | null;
  /** Why the last input was refused, or null. */
  error: string | null;
  /** The Auto-match result shown in the panel. Preview state only, never a version (Requirement 14.5). */
  match: UvMatchState | null;
  /** The whole model is the target: the manual controls are off (they work per part), Auto-match works on every tiled part. */
  wholeModel?: boolean;
  /** "Match to a part" is waiting for the user to click the part to match to (in the viewer or the object list). */
  picking?: boolean;
  /** Parts Auto-match can match to (textured, measurable), with their texel density. */
  matchChoices?: ReadonlyArray<{ mesh: number; name: string; densityPxM: number }>;
  /** Why Auto-match cannot change this part (no base-colour texture, size unknown, refused), shown next to the button; null = it can. */
  autoSkip?: string | null;
}

/** Result of Auto-match texture scale over the tiled parts that share a texture (Requirements 14.2, 14.3, 14.8). */
export interface AutoMatchResult {
  /** `mode` is set by "Match to a part": 'texel' matched texel density (px/m), 'uv' matched the UV scale (same checker size). */
  reference: { densityPxM: number; source: 'default' | 'parts'; sourcePart?: string; sourceParts?: string[]; mode?: 'texel' | 'uv' };
  /** `referenceDensityPxM` is the density this part was matched to (it differs between texture groups). */
  changed: { mesh: number; name: string; scaleU: number; scaleV: number; repeatSize: { u: number; v: number }; referenceDensityPxM?: number }[];
  skipped: { mesh: number; name: string; reason: string }[];
}
export interface UvMatchState {
  result: AutoMatchResult;
  /** True once the user changed the mapping by hand after the match; the manual value stays (Requirement 14.12). */
  manualOverride: boolean;
}

export interface UvEditFacts { worldPerUv?: { u: number; v: number } | null; baseDensity?: { u: number; v: number } | null; baked?: BakedReason; blockReason?: string | null; start?: UvTransform }
export function createUvEditState(facts: UvEditFacts = {}): UvEditState {
  const start = facts.start ?? IDENTITY_UV;
  return { transform: start, start, lock: true, worldPerUv: facts.worldPerUv ?? null, baseDensity: facts.baseDensity ?? null, baked: facts.baked ?? null, editAnyway: false, blockReason: facts.blockReason ?? null, error: null, match: null };
}

/** Why no UV edit can be made now, or null. A baked set blocks until "Edit anyway". */
export function uvBlockReason(s: UvEditState): string | null {
  if (s.blockReason) return s.blockReason;
  return s.baked && !s.editAnyway ? UV_BAKED_TEXT[s.baked] : null;
}

const refuse = (s: UvEditState, error: string): UvEditState => ({ ...s, error });
const accept = (s: UvEditState, transform: UvTransform): UvEditState => (isFiniteTransform(transform) ? { ...s, transform, error: null, match: s.match ? { ...s.match, manualOverride: true } : null } : refuse(s, UV_NOT_FINITE_TEXT));

export function uvSetScale(s: UvEditState, axis: Axis, value: number): UvEditState {
  if (uvBlockReason(s)) return s;
  if (!Number.isFinite(value)) return refuse(s, UV_NOT_FINITE_TEXT);
  if (value === 0) return refuse(s, UV_ZERO_SCALE_TEXT);
  return accept(s, lockedScale(s.transform, axis, value, s.lock));
}
export function uvSetRotation(s: UvEditState, deg: number): UvEditState {
  if (uvBlockReason(s)) return s;
  return Number.isFinite(deg) ? accept(s, { ...s.transform, rotationDeg: deg }) : refuse(s, UV_NOT_FINITE_TEXT);
}
export function uvSetOffset(s: UvEditState, axis: Axis, value: number): UvEditState {
  if (uvBlockReason(s)) return s;
  if (!Number.isFinite(value)) return refuse(s, UV_NOT_FINITE_TEXT);
  return accept(s, axis === 'u' ? { ...s.transform, offsetU: value } : { ...s.transform, offsetV: value });
}
export const uvSetLock = (s: UvEditState, lock: boolean): UvEditState => ({ ...s, lock });
/** Requirement 7.4: the entered repeat size (metres) sets the scale of that axis; with the lock on the other axis keeps the ratio. */
export function uvSetRepeatSize(s: UvEditState, axis: Axis, metres: number): UvEditState {
  if (uvBlockReason(s)) return s;
  if (!s.worldPerUv) return refuse(s, UV_REPEAT_TEXT);
  const want = { ...repeatSizeOf(relativeTo(s.start, s.transform), s.worldPerUv) };
  want[axis] = metres;
  const sc = scaleForRepeatSize(want, s.worldPerUv);
  if (!sc) return refuse(s, UV_REPEAT_TEXT);
  const signed = (m: number, prev: number) => (prev < 0 ? -m : m);
  const value = axis === 'u' ? signed(sc.scaleU * Math.abs(s.start.scaleU), s.transform.scaleU) : signed(sc.scaleV * Math.abs(s.start.scaleV), s.transform.scaleV);
  return accept(s, lockedScale(s.transform, axis, value, s.lock));
}
/** Holds a match result and, when this part is among the changed ones and editable, puts its matched scale in the pending mapping. */
export function uvApplyMatch(s: UvEditState, result: AutoMatchResult, mesh: number): UvEditState {
  const mine = result.changed.find((c) => c.mesh === mesh);
  const next: UvEditState = { ...s, match: { result, manualOverride: false }, error: null };
  if (!mine || uvBlockReason(s)) return next;
  const transform = { ...s.transform, scaleU: mine.scaleU, scaleV: mine.scaleV };
  return isFiniteTransform(transform) ? { ...next, transform } : next;
}
export const uvClearMatch = (s: UvEditState): UvEditState => ({ ...s, match: null });
export const uvSetEditAnyway = (s: UvEditState, on: boolean): UvEditState => ({ ...s, editAnyway: on });
/** Back to the mapping the session started with (the identity edit, so nothing is pending). */
export const uvReset = (s: UvEditState): UvEditState => ({ ...s, transform: s.start, error: null, match: null });

export interface UvReadouts {
  repeatMetres: { u: number; v: number } | null;
  texelDensity: { u: number; v: number } | null;
}
/** The live numbers of Requirement 7.3, from the current transform. */
export function uvReadouts(s: UvEditState): UvReadouts {
  const rel = relativeTo(s.start, s.transform);
  return {
    repeatMetres: s.worldPerUv ? repeatSizeOf(rel, s.worldPerUv) : null,
    texelDensity: s.baseDensity ? texelDensityOf(rel, s.baseDensity) : null,
  };
}
const nz = (x: number) => (x === 0 ? 1 : x);
/** The transform's scale relative to the start mapping (the measured values belong to the start mapping). */
const relativeTo = (start: UvTransform, t: UvTransform): UvTransform => ({ ...t, scaleU: t.scaleU / nz(start.scaleU), scaleV: t.scaleV / nz(start.scaleV) });

export type Move3 = [number, number, number];
export interface PendingEdits { geometryRatio?: number; uv?: UvEditState; anchor?: Anchor; move?: Move3 }
/** 'model' or 'mesh:<index>' (the same key a PreviewTag carries). */
export type EditTargetKey = string;

const sameUv = (a: UvTransform, b: UvTransform = IDENTITY_UV): boolean => (Object.keys(IDENTITY_UV) as Array<keyof UvTransform>).every((k) => a[k] === b[k]);

/** True when the entry changes nothing: a full-detail ratio, an identity UV, Keep original and a zero move do not count. */
export function isEmptyPending(p: PendingEdits | undefined): boolean {
  if (!p) return true;
  const geometry = p.geometryRatio !== undefined && p.geometryRatio < 1;
  const uv = p.uv !== undefined && uvBlockReason(p.uv) === null && !sameUv(p.uv.transform, p.uv.start);
  const anchor = p.anchor !== undefined && p.anchor.kind !== 'keep';
  const move = p.move !== undefined && p.move.some((v) => v !== 0);
  return !(geometry || uv || anchor || move);
}

/** What the selection stands for, as the wiring reports it. */
export type SelectionInfo =
  | { kind: 'none' }
  | { kind: 'part'; mesh: number; label: string }
  | { kind: 'not-editable'; label: string; reason: string };

export interface ResolvedTarget {
  key: EditTargetKey;
  /** The name the panel shows. */
  name: string;
  /** Why the selection was not taken as the target, or null. */
  reason: string | null;
  /** True while the user may confirm "whole model" for a non-editable selection. */
  canConfirmWhole: boolean;
}

export const WHOLE_MODEL_TARGET: ResolvedTarget = { key: 'model', name: TARGET_WHOLE_MODEL_NAME, reason: null, canConfirmWhole: false };
export const meshKey = (mesh: number): EditTargetKey => `mesh:${mesh}`;

/**
 * Requirements 6.1-6.3. A part selection sets the target at once; no selection means the whole model; a selection that
 * cannot be edited keeps the previous target and gives the reason, and becomes the whole model only when confirmed.
 */
export function resolveTarget(previous: ResolvedTarget, selection: SelectionInfo, confirmWhole = false): ResolvedTarget {
  switch (selection.kind) {
    case 'none': return WHOLE_MODEL_TARGET;
    case 'part': return { key: meshKey(selection.mesh), name: selection.label, reason: null, canConfirmWhole: false };
    case 'not-editable':
      return confirmWhole
        ? { ...WHOLE_MODEL_TARGET }
        : { key: previous.key, name: previous.name, reason: selection.reason, canConfirmWhole: true };
  }
}

export interface EditSession {
  id: string;
  byTarget: Map<EditTargetKey, PendingEdits>;
  target: ResolvedTarget;
  /** Request counter. It also moves on when the target changes, so an earlier request can never match again. */
  generation: number;
}

export function createEditSession(id: string): EditSession {
  return { id, byTarget: new Map(), target: WHOLE_MODEL_TARGET, generation: 0 };
}

/** Number of targets with a change that is not applied yet. */
export function pendingCount(session: EditSession): number {
  let n = 0;
  for (const p of session.byTarget.values()) if (!isEmptyPending(p)) n++;
  return n;
}

export const pendingText = (n: number): string => (n === 0 ? 'No unapplied changes' : n === 1 ? '1 part has unapplied changes' : `${n} parts have unapplied changes`);

/** Records changes for one target; an entry that ends up empty is removed. Other targets are not touched. */
export function setPending(session: EditSession, key: EditTargetKey, patch: Partial<PendingEdits>): void {
  const next: PendingEdits = { ...session.byTarget.get(key), ...patch };
  for (const k of Object.keys(next) as Array<keyof PendingEdits>) if (next[k] === undefined) delete next[k];
  if (isEmptyPending(next)) session.byTarget.delete(key);
  else session.byTarget.set(key, next);
}

/** A view-mode switch changes the section shown and nothing else (Requirement 5.6). */
export function switchViewMode(_session: EditSession, mode: ViewMode): EditorSection {
  return editorSectionFor(mode);
}

/** Applies the selection (or the confirm click). A different target ends the running preview request: its tag no longer matches. */
export function retarget(session: EditSession, selection: SelectionInfo, confirmWhole = false): ResolvedTarget {
  const next = resolveTarget(session.target, selection, confirmWhole);
  if (next.key !== session.target.key) session.generation++;
  session.target = next;
  return next;
}

/** The tag a preview request for the current target carries. Each call is a new request number. */
export function issuePreviewTag(session: EditSession): PreviewTag {
  session.generation++;
  return currentPreviewTag(session);
}
export const currentPreviewTag = (session: EditSession): PreviewTag => ({ sessionId: session.id, targetKey: session.target.key, generation: session.generation });

/** A reply may change something only while its tag is the session's current one. */
export const mayApplyPreview = (session: EditSession, tag: PreviewTag | null | undefined): boolean => tagsMatch(tag, currentPreviewTag(session));

// ---- Pivot session state (task 14.4): pure, immutable. The pivot is a whole-model setting (it moves the root transforms), so it lives on the session, not per target. ----

export const PIVOT_NOT_FINITE_TEXT = 'That value is not a usable number, so the previous value was kept.';
export const PIVOT_NO_BOUNDS_TEXT = 'The size of this model could not be measured exactly, so it cannot be moved or given a new pivot.';
export const PIVOT_SCOPE_TEXT = 'The pivot and the move apply to the whole model, not to one part.';

export type AnchorKind = Anchor['kind'];
export type Axis3 = 0 | 1 | 2;

export interface PivotState {
  anchor: Anchor;
  /** Custom X/Y/Z in metres from the bounds' minimum corner; kept while another anchor is chosen. */
  custom: Move3;
  /** Move object X/Y/Z in metres, separate from the anchor. */
  move: Move3;
  /** The `placementRefusal` reason (animated root, skin joints outside the roots, no default scene), or null. */
  refusal: string | null;
  error: string | null;
}

export function createPivotState(facts: { refusal?: string | null } = {}): PivotState {
  return { anchor: { kind: 'keep' }, custom: [0, 0, 0], move: [0, 0, 0], refusal: facts.refusal ?? null, error: null };
}

/** Why both pivot controls are disabled, or null. Missing or approximate bounds also disable them. */
export function pivotBlockReason(s: PivotState, bounds: Bounds | null): string | null {
  if (s.refusal) return s.refusal;
  return !bounds || bounds.approximate ? PIVOT_NO_BOUNDS_TEXT : null;
}

const withVal = (v: Move3, axis: Axis3, value: number): Move3 => { const o: Move3 = [...v]; o[axis] = value; return o; };

export function pivotSetAnchor(s: PivotState, kind: AnchorKind): PivotState {
  if (s.refusal) return s;
  const anchor: Anchor = kind === 'custom' ? { kind, offset: [...s.custom] } : { kind };
  return { ...s, anchor, error: null };
}

export function pivotSetCustom(s: PivotState, axis: Axis3, value: number): PivotState {
  if (s.refusal) return s;
  if (!Number.isFinite(value)) return { ...s, error: PIVOT_NOT_FINITE_TEXT };
  const custom = withVal(s.custom, axis, value);
  return { ...s, custom, anchor: s.anchor.kind === 'custom' ? { kind: 'custom', offset: [...custom] } : s.anchor, error: null };
}

export function pivotSetMove(s: PivotState, axis: Axis3, value: number): PivotState {
  if (s.refusal) return s;
  if (!Number.isFinite(value)) return { ...s, error: PIVOT_NOT_FINITE_TEXT };
  return { ...s, move: withVal(s.move, axis, value), error: null };
}

/** Back to Keep original with no move (nothing pending). */
export const pivotReset = (s: PivotState): PivotState => ({ ...createPivotState({ refusal: s.refusal }) });

/** The pending anchor and move of the session, in the shape of PendingEdits. */
export const pivotPending = (s: PivotState): Pick<PendingEdits, 'anchor' | 'move'> => ({ anchor: s.anchor, move: s.move });

export interface PivotPreview {
  /** What anchorPlacement gives for the chosen unit factor; null when nothing changes or the placement is blocked. */
  placement: { factor: number; offset: Move3 } | null;
  /** Where the anchor point of the original ends up (the Move values); null for Keep original. */
  anchorAfter: Move3 | null;
  /** Position change in metres shown before Apply: `offset` for Keep, `move - anchorPoint` for an anchor. */
  change: Move3 | null;
}

export function pivotPreview(s: PivotState, bounds: Bounds | null, unitFactor: number | null = null): PivotPreview {
  if (pivotBlockReason(s, bounds) || !bounds) return { placement: null, anchorAfter: null, change: null };
  const placement = anchorPlacement(bounds, s.anchor, s.move, unitFactor);
  const a = anchorPoint(bounds, s.anchor);
  if (!a) return { placement, anchorAfter: null, change: placement ? [...placement.offset] : [0, 0, 0] };
  const f = placement?.factor ?? 1;
  const anchorAfter: Move3 | null = placement ? [f * a[0] + placement.offset[0], f * a[1] + placement.offset[1], f * a[2] + placement.offset[2]] : null;
  return { placement, anchorAfter, change: [s.move[0] - a[0], s.move[1] - a[1], s.move[2] - a[2]] };
}
