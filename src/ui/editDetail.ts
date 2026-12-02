// Edit mode ("Edit detail"): a slider that changes the level of detail of the whole model or of one part and shows the result
// on a WORKING PREVIEW in the optimized slot. The preview is a separate parse of a copy of the original bytes, so the original
// is never touched. The logic (createEditMode) takes everything it needs as dependencies; the panel is a pure DOM function.
import { BufferAttribute, type BufferGeometry, type Mesh, type Object3D } from 'three';
import type { Bounds } from '../analysis/types';
import { createAnchorPreview, type AnchorPreview } from '../optimize/anchorPreview';
import type { InspectorController, OptimizedPreview, PreviewVariant } from '../controller';
import type { ShownBytes } from '../optimize/copyRecord';
import type { ExtractResult } from '../optimize/simplifyExtract';
import type { Previewer, PreviewerCallbacks } from '../optimize/simplifyPreview';
import { tagsMatch, targetKeyOf } from '../optimize/previewTag';
import type { SimplifyLoad, SimplifyTarget } from '../optimize/simplifyProtocol';
import { el } from './dom';
import { VIEW_MODES, type ViewMode } from '../viewport/diagnosticViews';
import {
  EDIT_ABOVE_LIMIT, EDIT_MIN_RATIO, EDIT_NO_NORMAL_REPAIR, EDIT_PREVIEW_LABEL, LABEL_ADJUST_UV, LABEL_APPLY, LABEL_DISCARD, OFF_VIEW, SECTION_LABEL, TARGET_WHOLE_MODEL_NAME, TARGET_WHOLE_MODEL_NOTE, WHOLE_MODEL_TARGET,
  aboveLimit, createEditSession, createPivotState, isEmptyPending, pivotBlockReason, pivotPending, pivotPreview, type PivotState, currentPreviewTag, editorSectionFor, issuePreviewTag, meshKey, pendingCount, pendingText, readoutText, resolveTarget, retarget, setPending as setPendingEdit, type EditSession, type EditTarget, type EditViewState, type ResolvedTarget, type SelectionInfo, type UvEditState, type AutoMatchResult, createUvEditState, uvApplyMatch, uvBlockReason, uvSetEditAnyway } from './editDetailModel';

import { patchUvPanel, renderUvPanel, type UvPanelCallbacks } from './uvPanel';
import { patchPivotPanel, renderPivotPanel, type PivotPanelCallbacks, type PivotView } from './pivotPanel';
import { createUvPreview, type UvPreview } from '../optimize/uvPreview';
import { IDENTITY_UV, isIdentityTransform, matrixToColumnMajor, uvMatrix, type UvTransform } from '../optimize/uvEdit';
import type { UvEditOp } from '../optimize/transform/types';
import type { UvTargetFacts } from '../optimize/uvFacts';

export * from './editDetailModel';
export * from './uvPanel';
export * from './pivotPanel';

// ---- logic ------------------------------------------------------------------------------------------------------------------
export interface EditModeDeps {
  controller: Pick<InspectorController, 'getState' | 'shownSource' | 'getOptimized' | 'getVariant' | 'setVariant' | 'attachOptimized' | 'clearOptimized' | 'subscribePreview'>;
  makePreviewer(callbacks: PreviewerCallbacks): Previewer;
  /** Reads the geometry from the PLAIN bytes of the shown version (the Original or the copy). */
  extract(buffer: ArrayBuffer): ExtractResult;
  /** The part (glTF mesh index) the current selection maps to, or null. */
  selectedPart(): { mesh: number; label: string } | null;
  /** True when anything is selected, even something that maps to no part (default: a part is selected). */
  hasSelection?(): boolean;
  limitMm(): number;
  /** The control that opened Edit mode (the entry button); the Edit tab returns focus to it on close. */
  opener?(): HTMLElement | null;
  /** Share of the ORIGINAL triangles the shown version already keeps, per mesh (empty when the Original is shown). The slider works
   *  relative to the shown version; Apply turns its ratio into an Original-relative target with this (shown share x slider ratio). */
  applied(): ReadonlyMap<number, number>;
  /** Apply: the merged ratios and the merged UV edits. Edit mode is already left when this is called. */
  commit(ratios: Map<number, number>, uv?: UvCommit, pivot?: PivotCommit | null): void;
  /** The pivot group (whole model); absent = the editor offers no pivot controls. */
  pivot?: {
    /** The measured bounds of the original (null = not measured). */
    bounds(source?: ShownBytes): Bounds | null;
    /** The placementRefusal reason, or null. */
    refusal(source?: ShownBytes): string | null;
    /** The node indices of the default scene's roots, or null when the file has none. */
    roots(source?: ShownBytes): number[] | null;
    /** The Fix units factor chosen in the strip, or null. */
    unitFactor(): number | null;
    /** Shows or hides the origin marker in the viewer. */
    marker?(on: boolean): void;
    /** Frames the model and the origin together, keeping the viewing direction. */
    reframe?(): void;
    /** The live preview (default: the real one). */
    anchorPreview?: AnchorPreview;
  };
  /** UV editing (Requirement 7); absent = the editor offers no UV controls. */
  uv?: {
    /** The measured facts of a part, from the plain file; `start` is the mapping an earlier Apply put on it. Null = unavailable. */
    facts(mesh: number, start: UvTransform | undefined, source?: ShownBytes): UvTargetFacts | null;
    /** UV mappings already applied by an earlier Apply (kept when this session does not touch those parts). */
    applied(): ReadonlyMap<number, UvTransform>;
    /** The textured parts Auto-match can match to. */
    matchChoices?(): ReadonlyArray<{ mesh: number; name: string; densityPxM: number }>;
    /** One preview per UV set (default: the real three.js one). */
    makePreview?(set: number): UvPreview;
  };
  /** Auto-match texture scale: `mesh` = the selected part (only it changes, matched to the other parts), null = the whole model (every
   *  tiled part gets the same texel density). The matched scales per changed part, or null when nothing can be matched. Absent = no Auto-match. */
  uvAutoMatch?(mesh: number | null, reference?: number | null, targetDensityPxM?: number | null): AutoMatchResult | null;
  /** "Match to a part": the edited part takes the scale of `reference`. */
  uvMatchToPart?(mesh: number, reference: number): AutoMatchResult | null;
  /** structure: the panel must be rebuilt; readout: only the numbers changed (never rebuild while the slider is dragged). */
  changed(kind: 'structure' | 'readout'): void;
  toast(text: string): void;
}

/** The anchor and move Apply hands to the run (only when one of them is set). */
export type PivotCommit = Pick<PivotState, 'anchor' | 'move'>;

/** What Apply hands to the run: the mapping per part and the baked operations (original indices, column-major matrices). */
export interface UvCommit { transforms: Map<number, UvTransform>; ops: UvEditOp[] }

/** Gives the geometry's index a version above any the renderer has cached, so the solid AND the wireframe draw the new triangles. */
let indexVersion = 1_000_000;
function bumpIndex(g: BufferGeometry): void { const i = g.getIndex(); if (i) (i as unknown as { version: number }).version = ++indexVersion; }

export const UV_AUTO_MATCH_NONE = 'Auto-match found no part to change, so nothing was changed.';

/** Why Auto-match changed nothing, in words: the selected part's own reason, or what kept every part out. */
export function autoMatchNothingText(r: AutoMatchResult, mesh: number | null): string {
  const d = Math.round(r.reference.densityPxM).toLocaleString('en-US');
  if (mesh !== null) {
    const own = r.skipped.find((s) => s.mesh === mesh);
    if (own) return `Auto-match left ${own.name} unchanged: ${own.reason}`;
    if (r.reference.source === 'default') return 'Auto-match has nothing to match this part to: no other part has a base-colour texture with a measurable size. Set the scale under Advanced.';
    return `This part is already at the reference texel density (${d} px/m), so nothing was changed.`;
  }
  const reasons = [...new Set(r.skipped.map((s) => s.reason))];
  if (r.skipped.length > 0 && reasons.length > 0) return `Auto-match changed nothing: ${r.skipped.length} part${r.skipped.length === 1 ? ' was' : 's were'} left out (${reasons.slice(0, 2).join(' ')}) and every other part is already at ${d} px/m.`;
  return `Every tiled part is already at the same texel density (${d} px/m), so nothing was changed.`;
}
export const UV_NEEDS_PART = 'Select one part in the object tree or in the viewer to adjust its UV mapping by hand. UV mapping is set per part, because each part has its own texture size and surface area. "Auto-match texture scale" works without a selection: it gives every tiled part the same texel density.';

export interface EditMode {
  view(): EditViewState;
  /** The view mode changed: entering the UV checker starts the UV preview of the target part. */
  setMode(mode: ViewMode): void;
  /** The UV state the panel shows for the current target (a blocked state asks for a part when the whole model is the target), or null without UV support. */
  uvView(): UvEditState | null;
  /** Changes the UV state of the target part (a blocked state ignores it), updates its preview and the pending count. */
  uvEdit(change: (state: UvEditState) => UvEditState): void;
  /** One click on Auto-match: previews the matched scales on every changed part at once; nothing is saved before Apply (Requirements 14.1, 14.3, 14.5). */
  uvAutoMatch(reference?: number | null, targetDensityPxM?: number | null): void;
  /** Starts or cancels picking the part to match to. */
  uvPick(on: boolean): void;
  uvPicking(): boolean;
  /** The user picked `reference` (null = nothing, cancels): the edited part is matched to it and previewed. */
  uvPickDone(reference: number | null): void;
  /** The pivot state the dock shows (whole model), or null without pivot support or when closed. */
  pivotView(): PivotView | null;
  /** Changes the pivot state, moves the preview roots, shows or hides the origin marker and updates the pending count. */
  pivotEdit(change: (state: PivotState) => PivotState): void;
  /** The pivot group is open: the origin marker shows where the pivot is now, also with nothing pending. */
  pivotShow(open: boolean): void;
  /** The Fix units factor changed: the preview follows it. */
  pivotRefresh(): void;
  isOpen(): boolean;
  /** The control that opened Edit mode (from EditModeDeps.opener), or null. */
  opener(): HTMLElement | null;
  enter(): Promise<void>;
  setTarget(target: EditTarget): void;
  /** The selection changed: the target follows it (a part, the whole model for no selection, or the old target plus a reason). */
  selectionChanged(confirmWhole?: boolean): void;
  /** What the selection stands for now, given what can be edited. */
  selectionInfo(): SelectionInfo;
  /** The version the open session started from (null when closed): the Original or the copy, with its plain bytes. */
  source(): ShownBytes | null;
  /** The session of the open Edit mode (null when closed): its id, per-target pending edits and tag counter. */
  session(): EditSession | null;
  /** Number of targets with unapplied changes. */
  pending(): number;
  setRatio(ratio: number): void;
  apply(): void;
  /** Leave and drop this session's changes; the previous verified copy (if any) is shown again. */
  discard(): Promise<void>;
  /** Leave without touching the controller (the model it belonged to is gone). */
  reset(): void;
  /** The last Apply produced a verified copy: its edits are not needed again. */
  forgetLast(): void;
  /** The last Apply produced no verified copy: the editor opens again with the same edits pending (true when it did). */
  restoreLast(): Promise<boolean>;
}

export function createEditMode(deps: EditModeDeps): EditMode {
  const { controller } = deps;
  let phase: EditViewState['phase'] = 'off';
  let epoch = 0;
  let internal = false; // our own attach / clear calls
  let previewer: Previewer | null = null;
  let working: OptimizedPreview | null = null;
  let previous: { buffer: ArrayBuffer; fileName: string; variant: PreviewVariant } | null = null;
  let load: SimplifyLoad | null = null;
  let source: ShownBytes | null = null; // the shown version this session started from
  let primTriangles = new Map<string, number>(); // `${mesh}:${prim}` -> triangles now
  let primOriginal = new Map<string, number>();
  let eligible = new Map<number, number[]>(); // mesh -> simplifiable primitives
  let skippedReason = new Map<number, string>();
  let drawCount = new Map<number, number>();
  let fixed = 0;
  let before: number | null = null;
  let edited = new Map<number, number>(); // meshes touched in this session -> ratio
  let wholeRatio = 1;
  let targetPref: EditTarget = 'model';
  let devMm = new Map<number, number>();
  let requested: SimplifyTarget = { kind: 'model' };
  let waiting = false;
  const answered = new Set<number>(); // meshes whose current ratio has a preview result
  let error: string | null = null;
  let originals = new Map<BufferGeometry, BufferAttribute | null>();
  let sessionCounter = 0;
  let session: EditSession = createEditSession('edit-0');
  let targetMesh: number | null = null; // the part the target stays on while the selection cannot be edited
  // UV editing: the full state and the live preview per part (glTF mesh). Both live only as long as the session.
  const uvFactsCache = new Map<number, UvTargetFacts | null>();
  const uvStates = new Map<number, UvEditState>();
  const uvPreviews = new Map<number, UvPreview[]>();
  let uvBlockedWhole: UvEditState = { ...createUvEditState({ blockReason: UV_NEEDS_PART }), wholeModel: true };
  let uvMode = false;
  /** What the last Apply sent (geometry ratios, UV states, pivot): brought back by restoreLast() when that run gives no verified copy. */
  let lastApplied: { edited: Map<number, number>; wholeRatio: number; uv: Map<number, UvEditState>; pivot: PivotState | null } | null = null;
  /** "Match to a part" is waiting for the user's click. */
  let picking = false;
  /** The pivot group is open in the panel: the origin marker stays visible. */
  let pivotPeek = false;
  // Pivot: the whole-model state and the live preview of the default scene's root objects. Both live only as long as the session.
  let pivotState: PivotState | null = null;
  const anchorPreview = deps.pivot?.anchorPreview ?? createAnchorPreview();

  const key = (mesh: number, prim: number) => `${mesh}:${prim}`;
  const part = () => {
    const sel = deps.selectedPart();
    if (!sel) return { name: null, why: 'Select a part in the object tree or in the viewer to change it alone.', mesh: null as number | null };
    if (!eligible.has(sel.mesh)) return { name: null, why: `${sel.label} cannot be simplified: ${skippedReason.get(sel.mesh) ?? 'it has no triangles to reduce'}.`, mesh: null };
    return { name: sel.label, why: null, mesh: sel.mesh };
  };
  const effective = (): { target: EditTarget; mesh: number | null } => {
    if (targetPref !== 'mesh') return { target: 'model', mesh: null };
    const m = part().mesh ?? targetMesh;
    return m !== null && eligible.has(m) ? { target: 'mesh', mesh: m } : { target: 'model', mesh: null };
  };
  const NO_PART: SelectionInfo = { kind: 'none' };
  const selectionInfo = (): SelectionInfo => {
    const sel = deps.selectedPart();
    if (!(deps.hasSelection ? deps.hasSelection() : sel !== null)) return NO_PART;
    if (!sel) return { kind: 'not-editable', label: 'The selection', reason: 'The selection has no triangles to reduce.' };
    if (!eligible.has(sel.mesh)) return { kind: 'not-editable', label: sel.label, reason: part().why ?? 'It cannot be simplified.' };
    return { kind: 'part', mesh: sel.mesh, label: sel.label };
  };
  /** Applies a selection to the session's target; a new target ends the running request. */
  function syncTarget(info: SelectionInfo, confirmWhole = false): void {
    const before = session.target.key;
    const t = retarget(session, info, confirmWhole);
    if (t.key === 'model') targetPref = 'model';
    else { targetPref = 'mesh'; targetMesh = Number(t.key.slice(5)); }
    if (t.key !== before) { previewer?.cancel(); waiting = false; resumePending(); }
  }
  /**
   * Every edited part whose last ratio never got its preview (a request was cancelled by a selection change) asks for it again,
   * whichever part is the target now: the geometry on screen, and so the whole file's number, must follow every edit made.
   * A whole-model edit that no part has changed since goes out as one request; otherwise the parts follow one after the other
   * (the target's own first), the next one when the previous result arrives.
   */
  function resumePending(): void {
    if (!previewer || !load) return;
    const unanswered = [...edited].filter(([m, r]) => r < 1 && eligible.has(m) && !answered.has(m)).map(([m]) => m);
    if (unanswered.length === 0) return;
    waiting = true;
    if (wholeRatio < 1 && [...eligible.keys()].every((m) => (edited.get(m) ?? 1) === wholeRatio)) {
      requested = { kind: 'model' };
      previewer.request(requested, wholeRatio, session.id);
      return;
    }
    const mesh = targetPref === 'mesh' && targetMesh !== null && unanswered.includes(targetMesh) ? targetMesh : unanswered[0]!;
    requested = { kind: 'mesh', mesh };
    previewer.request(requested, edited.get(mesh)!, session.id);
  }
  /** The session's target key always names what the slider changes now. */
  function alignSession(e: { target: EditTarget; mesh: number | null }): void {
    const key = e.target === 'model' ? 'model' : meshKey(e.mesh!);
    if (session.target.key === key) return;
    session.target = { key, name: e.target === 'model' ? 'Whole model' : part().name ?? key, reason: null, canConfirmWhole: false };
    session.generation++;
  }
  const total = (): number => { let n = fixed; for (const [mesh, prims] of eligible) for (const p of prims) n += (primTriangles.get(key(mesh, p)) ?? 0) * (drawCount.get(mesh) ?? 1); return n; };
  const deviation = (): number => { let m = 0; for (const [mesh] of edited) m = Math.max(m, devMm.get(mesh) ?? 0); return m; };

  function view(): EditViewState {
    if (phase === 'off') return { ...OFF_VIEW, limitMm: deps.limitMm() };
    const e = effective();
    const p = part();
    const ratio = e.target === 'mesh' ? edited.get(e.mesh!) ?? 1 : wholeRatio;
    const v: EditViewState = { phase, target: e.target, ratio, partName: p.name, partWhy: p.why, trianglesBefore: before, trianglesAfter: load ? total() : null, deviationMm: load ? deviation() : null, limitMm: deps.limitMm(), waiting, error };
    if (e.target === 'mesh' && load) {
      const prims = eligible.get(e.mesh!) ?? [];
      const was = prims.reduce((n, pr) => n + (primOriginal.get(key(e.mesh!, pr)) ?? 0), 0);
      const now = prims.reduce((n, pr) => n + (primTriangles.get(key(e.mesh!, pr)) ?? 0), 0);
      v.part = { name: p.name ?? session.target.name, before: was, after: now, cannotReduce: ratio < 1 && !waiting && error === null && answered.has(e.mesh!) && now >= was };
    }
    return v;
  }

  // ---- UV editing -------------------------------------------------------------------------------------------------------
  const uvMeshOfTarget = (): number | null => (session.target.key.startsWith('mesh:') ? Number(session.target.key.slice(5)) : null);
  const uvFactsOf = (mesh: number): UvTargetFacts | null => {
    if (!deps.uv) return null;
    if (!uvFactsCache.has(mesh)) uvFactsCache.set(mesh, deps.uv.facts(mesh, source?.kind === 'copy' ? undefined : deps.uv.applied().get(mesh), source ?? undefined));
    return uvFactsCache.get(mesh) ?? null;
  };
  function uvStateOf(mesh: number): UvEditState | null {
    const known = uvStates.get(mesh);
    if (known) return known;
    const f = uvFactsOf(mesh);
    if (!f) return null;
    const base = createUvEditState({ worldPerUv: f.worldPerUv, baseDensity: f.baseDensity, baked: f.baked, blockReason: f.blockReason, start: source?.kind === 'copy' ? IDENTITY_UV : f.start });
    const skip = f.skip && f.skip.kind !== 'baked' ? f.skip.reason : null; // a baked mapping is lifted by Edit anyway
    const made: UvEditState = { ...base, matchChoices: deps.uv?.matchChoices?.() ?? [], autoSkip: skip };
    uvStates.set(mesh, made);
    return made;
  }
  /** Starts (once per part) the live preview of the part's UV sets on the working preview. Touches no document. */
  function uvBegin(mesh: number): void {
    const f = uvFactsOf(mesh);
    if (!f || f.blockReason || uvPreviews.has(mesh) || !deps.uv) return;
    const prims = controller.getOptimized()?.model.index.primitives ?? [];
    const made: UvPreview[] = [];
    for (const set of new Set(f.prims.map((p) => p.uvSet))) {
      const wanted = new Set(f.prims.filter((p) => p.uvSet === set).map((p) => p.prim));
      const preview = deps.uv.makePreview ? deps.uv.makePreview(set) : createUvPreview({ attribute: set === 0 ? 'uv' : `uv${set}` });
      preview.begin(prims.filter((p) => p.mesh === mesh && wanted.has(p.primitive)).map((p) => p.object));
      made.push(preview);
    }
    uvPreviews.set(mesh, made);
  }
  function uvRestoreAll(): void {
    for (const list of uvPreviews.values()) for (const p of list) p.restore();
    uvPreviews.clear();
  }
  /** In the UV checker the target part gets its state and its live preview. */
  function uvBeginForTarget(): void { const mesh = uvMeshOfTarget(); if (uvMode && mesh !== null && uvStateOf(mesh)) uvBegin(mesh); }
  /** The merged UV mappings Apply would run: earlier ones, changed by this session's states. */
  function uvMerged(): Map<number, UvTransform> {
    const merged = new Map(deps.uv?.applied() ?? []);
    for (const [mesh, st] of uvStates) {
      if (uvBlockReason(st) !== null) continue;
      if (isIdentityTransform(st.transform)) merged.delete(mesh); else merged.set(mesh, st.transform);
    }
    return merged;
  }

  // ---- the working preview's geometry --------------------------------------------------------------------------------------
  function geometriesOf(mesh: number, prim: number): BufferGeometry[] {
    const set = new Set<BufferGeometry>();
    for (const p of controller.getOptimized()?.model.index.primitives ?? []) {
      if (p.mesh !== mesh || p.primitive !== prim) continue;
      const g = (p.object as Mesh).geometry as BufferGeometry | undefined;
      if (g) set.add(g);
    }
    return [...set];
  }
  /** indices null = the original index again. */
  function setPrimitive(mesh: number, prim: number, indices: Uint32Array | null): void {
    for (const g of geometriesOf(mesh, prim)) {
      if (!originals.has(g)) originals.set(g, g.getIndex());
      g.setIndex(indices ? new BufferAttribute(indices, 1) : originals.get(g) ?? null);
      bumpIndex(g);
      g.computeBoundingSphere();
    }
    primTriangles.set(key(mesh, prim), indices ? indices.length / 3 : primOriginal.get(key(mesh, prim)) ?? 0);
  }
  function restoreOriginals(): void {
    for (const [g, index] of originals) { g.setIndex(index); bumpIndex(g); g.computeBoundingSphere(); }
    originals = new Map();
    primTriangles = new Map(primOriginal);
  }
  function restoreScope(meshes: Iterable<number>): void {
    for (const mesh of meshes) { for (const prim of eligible.get(mesh) ?? []) setPrimitive(mesh, prim, null); devMm.set(mesh, 0); }
  }

  function onResult(r: Parameters<PreviewerCallbacks['onResult']>[0]): void {
    if (phase !== 'active') return;
    // A reply is applied only while its tag is the session's current one, and only to the tagged target's meshes.
    // The tag names the request's own part (or the whole model), which is not always the selected target (resumePending).
    if (r.tag && !(r.tag.targetKey === targetKeyOf(requested) && tagsMatch(r.tag, { ...currentPreviewTag(session), targetKey: r.tag.targetKey }))) return;
    const tagged = r.tag ? (r.tag.targetKey === 'model' ? ('model' as const) : Number(r.tag.targetKey.slice(5))) : null;
    const scope = tagged === 'model' ? [...eligible.keys()] : tagged !== null ? [tagged] : requested.kind === 'model' ? [...eligible.keys()] : [requested.mesh];
    const byMesh = new Map(r.meshes.map((m) => [m.mesh, m]));
    for (const mesh of scope) {
      const got = byMesh.get(mesh);
      for (const prim of eligible.get(mesh) ?? []) {
        const indices = got?.primitives.find((p) => p.prim === prim)?.indices;
        setPrimitive(mesh, prim, indices ?? null);
      }
      devMm.set(mesh, got ? r.deviationM.max * 1000 : 0);
      answered.add(mesh);
    }
    waiting = false;
    error = null;
    resumePending(); // parts of an earlier edit still waiting for their preview
    deps.changed('readout');
  }

  /** The pivot preview follows the state: roots placed, marker shown while an anchor or a move is pending. */
  function pivotApplyPreview(): void {
    const p = deps.pivot;
    if (!p || !pivotState) return;
    const preview = pivotPreview(pivotState, p.bounds(source ?? undefined), p.unitFactor());
    if (anchorPreview.active()) anchorPreview.update(preview.placement ?? { factor: 1, offset: [0, 0, 0] });
    setPendingEdit(session, 'model', pivotPending(pivotState));
    const pending = !isEmptyPending(pivotPending(pivotState)) && !pivotBlockReason(pivotState, p.bounds(source ?? undefined));
    p.marker?.(pending || (pivotPeek && !pivotBlockReason(pivotState, p.bounds(source ?? undefined))));
    if (pending) p.reframe?.();
  }
  function pivotBegin(): void {
    const p = deps.pivot;
    if (!p) return;
    pivotState = createPivotState({ refusal: p.refusal(source ?? undefined) });
    const nodes = working?.model.index.nodeObjects;
    const ids = p.roots(source ?? undefined);
    const roots = nodes && ids ? ids.map((i) => nodes.get(i)) : [];
    if (roots.length > 0 && roots.every((r): r is Object3D => !!r)) anchorPreview.begin(roots);
  }
  function pivotEnd(): void {
    anchorPreview.restore();
    deps.pivot?.marker?.(false);
    pivotPeek = false;
    pivotState = null;
  }

  function teardown(): void {
    epoch++;
    pivotEnd();
    previewer?.dispose();
    previewer = null;
    restoreOriginals();
    phase = 'off';
    working = null;
    load = null;
    source = null;
    edited = new Map();
    answered.clear();
    devMm = new Map();
    wholeRatio = 1;
    targetPref = 'model';
    targetMesh = null;
    session = createEditSession(`edit-${sessionCounter}-closed`);
    uvRestoreAll();
    picking = false;
    uvStates.clear();
    uvBlockedWhole = { ...createUvEditState({ blockReason: UV_NEEDS_PART }), wholeModel: true };
    uvFactsCache.clear();
    uvMode = false;
    waiting = false;
    error = null;
  }

  async function restorePrevious(prev: typeof previous): Promise<void> {
    internal = true;
    try {
      if (prev) {
        await controller.attachOptimized(prev.buffer, prev.fileName);
        controller.setVariant(prev.variant);
      } else controller.clearOptimized();
    } catch {
      // The model it belonged to is gone or the parse failed: nothing is on screen from the copy.
      controller.clearOptimized();
    } finally { internal = false; }
    deps.changed('structure');
  }

  controller.subscribePreview((_variant, optimized) => {
    // Something other than Edit mode replaced or removed the working preview: Edit mode has nothing left to edit.
    if (phase === 'active' && !internal && optimized !== working) { teardown(); previous = null; deps.changed('structure'); }
  });

  const api: EditMode = {
    view,
    setMode(mode) {
      uvMode = mode === 'uv';
      if (phase === 'active') uvBeginForTarget();
    },
    uvView() {
      if (!deps.uv || phase !== 'active') return null;
      const mesh = uvMeshOfTarget();
      if (mesh !== null) { const st = uvStateOf(mesh); return st && picking ? { ...st, picking } : st; }
      if (!uvBlockedWhole.matchChoices) uvBlockedWhole = { ...uvBlockedWhole, matchChoices: deps.uv.matchChoices?.() ?? [] };
      return uvBlockedWhole;
    },
    uvEdit(change) {
      if (phase !== 'active') return;
      const mesh = uvMeshOfTarget();
      const before = mesh === null ? null : uvStateOf(mesh);
      if (mesh === null || !before) return;
      const next = change(before);
      uvStates.set(mesh, next);
      if (!uvBlockReason(next)) { uvBegin(mesh); for (const p of uvPreviews.get(mesh) ?? []) p.update(next.transform); }
      setPendingEdit(session, session.target.key, { uv: next });
      deps.changed('readout');
    },
    uvPick(on) { picking = on && phase === 'active' && uvMeshOfTarget() !== null; deps.changed('readout'); },
    uvPicking: () => picking,
    uvPickDone(reference) {
      picking = false;
      const mesh = uvMeshOfTarget();
      if (phase !== 'active' || mesh === null || reference === null) { deps.changed('readout'); return; }
      const result = deps.uvMatchToPart?.(mesh, reference) ?? null;
      const st = uvStateOf(mesh);
      if (!result || !st || result.changed.length === 0) { deps.toast(result?.skipped[0]?.reason ?? UV_AUTO_MATCH_NONE); deps.changed('readout'); return; }
      const ready = st.baked !== null && !st.editAnyway ? uvSetEditAnyway(st, true) : st; // picking a part is an explicit choice
      const next = uvApplyMatch(ready, result, mesh);
      uvStates.set(mesh, next);
      uvBegin(mesh);
      for (const p of uvPreviews.get(mesh) ?? []) p.update(next.transform);
      setPendingEdit(session, session.target.key, { uv: next });
      deps.changed('readout');
    },
    uvAutoMatch(reference = null, targetDensityPxM = null) {
      if (phase !== 'active' || !deps.uv) return;
      // The selection is the scope: a selected part changes alone; with the whole model as the target every tiled part changes.
      const mesh = uvMeshOfTarget();
      const result = deps.uvAutoMatch?.(mesh, reference, targetDensityPxM) ?? null;
      if (!result || result.changed.length === 0) { deps.toast(result ? autoMatchNothingText(result, mesh) : UV_AUTO_MATCH_NONE); return; }
      if (mesh === null) uvBlockedWhole = { ...uvBlockedWhole, match: { result, manualOverride: false } };
      const hold = mesh === null ? null : uvStateOf(mesh);
      for (const c of result.changed) {
        const st = uvStateOf(c.mesh);
        if (!st || uvBlockReason(st)) continue; // baked or blocked parts are never changed
        const next = uvApplyMatch(st, result, c.mesh);
        uvStates.set(c.mesh, next);
        uvBegin(c.mesh);
        for (const p of uvPreviews.get(c.mesh) ?? []) p.update(next.transform);
        setPendingEdit(session, `mesh:${c.mesh}`, { uv: next });
      }
      // The target part also holds the result (reference and skipped list) when it is not one of the changed parts.
      if (mesh !== null && hold && !result.changed.some((c) => c.mesh === mesh)) {
        const next = uvApplyMatch(hold, result, mesh);
        uvStates.set(mesh, next);
        setPendingEdit(session, session.target.key, { uv: next });
      }
      deps.changed('readout');
    },
    pivotView() {
      const p = deps.pivot;
      if (!p || !pivotState || phase !== 'active') return null;
      return { state: pivotState, bounds: p.bounds(source ?? undefined), unitFactor: p.unitFactor() };
    },
    pivotEdit(change) {
      if (phase !== 'active' || !pivotState) return;
      pivotState = change(pivotState);
      pivotApplyPreview();
      deps.changed('readout');
    },
    pivotRefresh() { if (phase === 'active') pivotApplyPreview(); },
    pivotShow(open) { pivotPeek = open; if (phase === 'active') { pivotApplyPreview(); if (open) deps.pivot?.reframe?.(); } },
    isOpen: () => phase !== 'off',
    opener: () => deps.opener?.() ?? null,
    async enter() {
      if (phase !== 'off') return;
      const s = controller.getState();
      if (s.status !== 'ready') return;
      const shown = controller.shownSource();
      if (!shown) return;
      const extracted = deps.extract(shown.bytes);
      if (!extracted.ok) { deps.toast(extracted.reason); return; }
      const mine = ++epoch;
      session = createEditSession(`edit-${++sessionCounter}`);
      targetMesh = null;
      source = { kind: shown.kind, bytes: shown.bytes };
      phase = 'starting';
      deps.changed('structure');
      const old = controller.getOptimized();
      const prevCopy = old ? { buffer: old.buffer, fileName: old.fileName, variant: controller.getVariant() } : null;
      previous = prevCopy;
      internal = true;
      try {
        // The original's plain bytes are parsed again: the working preview never shares anything with the opened model.
        working = await controller.attachOptimized(shown.bytes, `${s.fileName} (edit preview)`);
        controller.setVariant('optimized');
      } catch (e) {
        internal = false;
        // The parse failed before the slot was touched, so a previous copy is still on screen.
        if (epoch === mine) { phase = 'off'; working = null; source = null; previous = null; deps.toast(`Edit mode could not start: ${e instanceof Error ? e.message : 'the preview could not be created.'}`); deps.changed('structure'); }
        return;
      }
      internal = false;
      if (epoch !== mine) { await restorePrevious(prevCopy); return; }
      load = extracted.load;
      eligible = new Map(); skippedReason = new Map(); drawCount = new Map(); primOriginal = new Map();
      fixed = load.fixedTriangles;
      for (const m of load.meshes) {
        drawCount.set(m.mesh, m.drawCount);
        const prims: number[] = [];
        for (const p of m.primitives) {
          if (p.skipped) { skippedReason.set(m.mesh, p.skipped); continue; }
          prims.push(p.prim);
          primOriginal.set(key(m.mesh, p.prim), p.indices.length / 3);
        }
        if (prims.length > 0) eligible.set(m.mesh, prims);
      }
      primTriangles = new Map(primOriginal);
      before = total();
      previewer = deps.makePreviewer({
        onResult,
        issueTag: (target) => ({ ...issuePreviewTag(session), targetKey: targetKeyOf(target) }),
        onRefused: (reason) => { deps.toast(reason); void api.discard(); },
        onError: (message) => { waiting = false; error = `The preview could not be updated: ${message} The last good preview is kept.`; deps.changed('readout'); },
      });
      previewer.load(load);
      phase = 'active';
      syncTarget(selectionInfo());
      uvBeginForTarget();
      pivotBegin();
      deps.changed('structure');
    },
    selectionChanged(confirmWhole = false) {
      if (phase !== 'active') return;
      syncTarget(selectionInfo(), confirmWhole);
      uvBeginForTarget();
      deps.changed('structure');
    },
    selectionInfo,
    source: () => (phase === 'off' ? null : source),
    session: () => (phase === 'off' ? null : session),
    pending: () => pendingCount(session),
    setTarget(target) {
      if (phase !== 'active') return;
      previewer?.cancel();
      waiting = false;
      if (target === 'model') syncTarget({ kind: 'not-editable', label: 'Whole model', reason: '' }, true);
      else { const p = part(); if (p.mesh !== null) syncTarget({ kind: 'part', mesh: p.mesh, label: p.name ?? '' }); }
      if (!waiting) resumePending();
      deps.changed('structure');
    },
    setRatio(raw) {
      if (phase !== 'active' || !previewer) return;
      const ratio = Math.min(1, Math.max(EDIT_MIN_RATIO, raw));
      const e = effective();
      alignSession(e);
      setPendingEdit(session, session.target.key, { geometryRatio: ratio });
      for (const m of e.target === 'model' ? eligible.keys() : [e.mesh!]) answered.delete(m);
      if (e.target === 'model') { wholeRatio = ratio; for (const mesh of eligible.keys()) edited.set(mesh, ratio); requested = { kind: 'model' }; }
      else { edited.set(e.mesh!, ratio); requested = { kind: 'mesh', mesh: e.mesh! }; }
      if (ratio >= 1) {
        previewer.cancel(); // nothing to measure: the original geometry is simply shown again
        waiting = false;
        restoreScope(e.target === 'model' ? eligible.keys() : [e.mesh!]);
      } else { waiting = true; previewer.request(requested, ratio, session.id); }
      error = null;
      deps.changed('readout');
    },
    apply() {
      if (phase !== 'active') return;
      // The slider ratio is relative to the SHOWN version (the preview measures the shown bytes). The run takes Original-relative
      // targets, so each edited ratio is composed with the share the shown version already keeps. Meshes left at 100 % keep that share.
      const merged = new Map(deps.applied());
      for (const [mesh, ratio] of edited) { if (ratio < 1) merged.set(mesh, (deps.applied().get(mesh) ?? 1) * ratio); }
      const mergedUv = uvMerged();
      const appliedUv = deps.uv?.applied() ?? new Map<number, UvTransform>();
      const sameUv = mergedUv.size === appliedUv.size && [...mergedUv].every(([m, t]) => { const a = appliedUv.get(m); return !!a && (Object.keys(IDENTITY_UV) as Array<keyof UvTransform>).every((k) => a[k] === t[k]); });
      const pivotNow = pivotState && !isEmptyPending(pivotPending(pivotState)) ? { anchor: pivotState.anchor, move: pivotState.move } : null;
      const same = !pivotNow && sameUv && merged.size === deps.applied().size && [...merged].every(([m, r]) => deps.applied().get(m) === r);
      if (same) { void api.discard(); deps.toast('Nothing changed, so there is nothing to apply.'); return; }
      lastApplied = { edited: new Map(edited), wholeRatio, uv: new Map(uvStates), pivot: pivotState };
      const ops: UvEditOp[] = [];
      for (const [mesh, t] of mergedUv) for (const p of uvFactsOf(mesh)?.prims ?? []) ops.push({ mesh, primitive: p.prim, uvSet: p.uvSet, matrix: matrixToColumnMajor(uvMatrix(t)) });
      teardown();
      previous = null;
      internal = true;
      controller.clearOptimized(); // the working preview is not a result: Create makes the real, verified copy
      internal = false;
      deps.changed('structure');
      const uvArg = deps.uv ? { transforms: mergedUv, ops } : undefined;
      if (pivotNow) deps.commit(merged, uvArg, pivotNow); else if (uvArg) deps.commit(merged, uvArg); else deps.commit(merged);
    },
    async discard() {
      if (phase === 'off') return;
      const prev = previous;
      teardown();
      previous = null;
      deps.changed('structure');
      await restorePrevious(prev);
    },
    reset() { if (phase === 'off') return; teardown(); previous = null; },
    forgetLast() { lastApplied = null; },
    async restoreLast() {
      const snap = lastApplied;
      lastApplied = null;
      if (!snap || phase !== 'off') return false;
      await api.enter();
      if ((phase as string) !== 'active') return false; // enter() changes the phase
      // geometry: the ratios come back and their previews are requested again; UV and pivot: the same states, previewed at once
      edited = new Map([...snap.edited].filter(([m]) => eligible.has(m)));
      wholeRatio = snap.wholeRatio;
      for (const [mesh, ratio] of edited) setPendingEdit(session, `mesh:${mesh}`, { geometryRatio: ratio });
      for (const [mesh, st] of snap.uv) {
        if (!uvFactsOf(mesh)) continue;
        uvStates.set(mesh, st);
        if (!uvBlockReason(st)) { uvBegin(mesh); for (const p of uvPreviews.get(mesh) ?? []) p.update(st.transform); }
        setPendingEdit(session, `mesh:${mesh}`, { uv: st });
      }
      if (snap.pivot && pivotState) { pivotState = snap.pivot; pivotApplyPreview(); }
      resumePending();
      deps.changed('structure');
      return true;
    },
  };
  return api;
}

// ---- panel (rendered into the Edit tab, #panel-edit) -----------------------------------------------------------------------------------
export interface EditPanelCallbacks extends UvPanelCallbacks, PivotPanelCallbacks {
  onEditTarget?(target: EditTarget): void;
  /** Called on every slider move with a ratio from 0.05 to 1. */
  onEditRatio?(ratio: number): void;
  onEditApply?(): void;
  onEditDiscard?(): void;
  /** Material view: switch to the UV checker view (the session stays open). */
  onAdjustUv?(): void;
  /** The selection cannot be edited: the user confirms that the whole model is the target. */
  onConfirmWhole?(): void;
  /** The tool row: Reduce triangles, UV mapping or Pivot. */
  onEditTool?(tool: EditTool): void;
}

/** What the panel shows besides the geometry state. */
export interface EditorPanelState {
  view: EditViewState;
  mode: ViewMode;
  /** The target shown in the header. */
  target: ResolvedTarget;
  /** Number of targets with unapplied changes. */
  pending: number;
  /** The UV session of the target; shown in the UV checker view. */
  uv?: UvEditState | null;
  /** The pivot session (whole model); absent = the pivot group is left empty. */
  pivot?: PivotView | null;
  /** The pivot group is expanded (it is collapsed by default). */
  pivotOpen?: boolean;
  /** 'pivot': the Pivot tool is shown instead of the view mode's section. */
  tool?: 'pivot' | null;
}
export type EditTool = 'triangles' | 'uv' | 'pivot';

/**
 * The editor panel: header, the section of the current view mode, the pivot placeholder, the pending count and a footer with
 * Apply and Discard. Classes: editor-panel, editor-panel__header, editor-panel__body, editor-panel__footer.
 */
export function renderEditorPanel(s: EditorPanelState, cb: EditPanelCallbacks): HTMLElement {
  const v = s.view;
  const section = editorSectionFor(s.mode);
  const header = el('div', { class: 'editor-panel__header' },
    el('h2', { class: 'editor-panel__title', id: 'editor-target' }, s.target.name),
    el('span', { class: 'editor-panel__badge', id: 'editor-shown' }, EDIT_PREVIEW_LABEL),
    el('p', { class: 'editor-panel__summary', id: 'editor-summary', role: 'status' }));
  const notes = el('div', { class: 'editor-panel__notes' },
    s.target.key === 'model' && !s.target.reason ? el('p', { class: 'opt-note', id: 'editor-target-note' }, TARGET_WHOLE_MODEL_NOTE) : null,
    s.target.reason ? el('p', { class: 'opt-note', id: 'editor-target-why', role: 'status' }, s.target.reason) : null);
  if (s.target.reason && s.target.canConfirmWhole) {
    const confirm = el('button', { type: 'button', class: 'btn', id: 'editor-confirm-whole' }, `Use ${TARGET_WHOLE_MODEL_NAME.toLowerCase()} instead`);
    confirm.addEventListener('click', () => cb.onConfirmWhole?.());
    notes.append(confirm);
  }

  const body = el('div', { class: 'editor-panel__body' });
  const pivotTool = s.tool === 'pivot';
  const toolButton = (id: EditTool, label: string, on: boolean) => {
    const b = el('button', { type: 'button', class: `btn${on ? ' btn--primary' : ''}`, id: `edit-tool-${id}`, 'aria-pressed': on ? 'true' : 'false' }, label);
    b.addEventListener('click', () => cb.onEditTool?.(id));
    return b;
  };
  void toolButton; // the section follows the view-mode bar above the viewer (Material / Wireframe / Normals / UV checker / Pivot)
  if (pivotTool) {
    body.append(el('h3', { class: 'editor-panel__section', id: 'editor-section', 'data-section': 'pivot' }, 'Pivot and placement'));
    body.append(s.pivot ? renderPivotPanel(s.pivot, cb, true) : el('p', { class: 'opt-note', id: 'editor-pivot' }, 'This model gives no pivot controls (it needs measured bounds and a default scene).'));
  }
  const heading = el('h3', { class: 'editor-panel__section', id: 'editor-section', 'data-section': section }, section === 'inspect-only' ? 'Normals' : SECTION_LABEL[section]);
  if (!pivotTool) body.append(heading);
  const hint = s.mode === 'material' || pivotTool ? '' : VIEW_MODES.find((m) => m.id === s.mode)?.hint ?? '';
  if (hint) body.append(el('p', { class: 'opt-note editor-panel__hint', id: 'editor-mode-hint' }, hint));
  if (pivotTool) { /* the Pivot tool above replaces the view mode's section */ }
  else if (section === 'geometry') body.append(...geometryControls(v, cb));
  else if (section === 'uv') body.append(s.uv ? renderUvPanel(s.uv, cb) : el('div', { id: 'editor-uv', class: 'editor-uv' }));
  else if (section === 'material-link') {
    const go = el('button', { type: 'button', class: 'btn', id: 'edit-adjust-uv' }, LABEL_ADJUST_UV);
    go.addEventListener('click', () => cb.onAdjustUv?.());
    body.append(el('p', { class: 'opt-note', id: 'editor-material-note' }, 'The real texture is shown in the viewer. To change how it is mapped, open the UV checker view.'), go);
  } else body.append(el('p', { class: 'opt-note', id: 'editor-normals-note' }, EDIT_NO_NORMAL_REPAIR));
  body.append(el('p', { class: 'opt-note', id: 'editor-pending', role: 'status', 'aria-live': 'polite' }, pendingText(s.pending)));
  body.append(el('p', { class: 'opt-note opt-status--error', id: 'edit-error', role: 'alert' }));

  const apply = el('button', { type: 'button', class: 'btn btn--primary', id: 'edit-apply' }, LABEL_APPLY);
  apply.addEventListener('click', () => cb.onEditApply?.());
  const discard = el('button', { type: 'button', class: 'btn', id: 'edit-discard' }, LABEL_DISCARD);
  discard.addEventListener('click', () => cb.onEditDiscard?.());
  const footer = el('div', { class: 'editor-panel__footer' }, apply, discard);

  body.append(notes);
  const panel = el('section', { class: 'editor-panel', id: 'edit-panel', 'aria-label': 'Editor' }, header, body, footer);
  patchEditPanel(panel, v);
  return panel;
}

function geometryControls(v: EditViewState, cb: EditPanelCallbacks): HTMLElement[] {
  const radio = (id: string, value: EditTarget, label: string, off: string | null) => {
    const input = el('input', { type: 'radio', name: 'edit-target', id, value, ...(off ? { disabled: true, title: off } : {}) });
    input.checked = v.target === value;
    input.addEventListener('change', () => { if (input.checked) cb.onEditTarget?.(value); });
    return el('label', { for: id, ...(off ? { title: off } : {}) }, input, label);
  };
  const targets = el('div', { class: 'opt-variants edit__targets', role: 'radiogroup', 'aria-label': 'What to change' },
    radio('edit-target-model', 'model', TARGET_WHOLE_MODEL_NAME, null),
    radio('edit-target-mesh', 'mesh', v.partName ? `Selected part: ${v.partName}` : 'Selected part', v.partWhy));
  const slider = el('input', { type: 'range', id: 'edit-ratio', min: 5, max: 100, step: 1, value: Math.round(v.ratio * 100), 'aria-label': 'Level of detail: share of triangles kept', 'aria-describedby': 'edit-readout', 'aria-busy': v.waiting ? 'true' : 'false' });
  const out = el('output', { id: 'edit-ratio-out', for: 'edit-ratio' }, `${Math.round(v.ratio * 100)} %`);
  slider.addEventListener('input', () => { out.textContent = `${slider.value} %`; cb.onEditRatio?.(Number(slider.value) / 100); });
  return [
    el('div', { class: 'edit__slider' }, slider, out),
    el('p', { class: 'opt-note', id: 'edit-readout', role: 'status', 'aria-live': 'polite' }),
    el('p', { class: 'opt-note opt-status--error', id: 'edit-warn' }),
    targets,
    el('p', { class: 'opt-note' }, 'The preview is not verified. Apply makes a verified copy with these levels; Discard changes nothing. The original file is never changed.'),
  ];
}

/** Legacy entry point (the strip still imports it until task 10.6): the geometry panel for the whole-model target. */
export function renderEditPanel(v: EditViewState, cb: EditPanelCallbacks): HTMLElement {
  return renderEditorPanel({ view: v, mode: 'wireframe', target: v.target === 'mesh' && v.partName ? { ...WHOLE_MODEL_TARGET, key: 'mesh', name: v.partName } : WHOLE_MODEL_TARGET, pending: 0 }, cb);
}

const nf = (n: number): string => n.toLocaleString('en-US');
/** One line for the dock header, next to the shown-version badge (the edit preview, made from the original file): the object and its triangles before and after. */
export function headerSummaryText(name: string, v: EditViewState): string {
  const counts = v.part ? [v.part.before, v.part.after] : v.trianglesBefore !== null && v.trianglesAfter !== null ? [v.trianglesBefore, v.trianglesAfter] : null;
  const who = name || 'Whole model';
  return `${who}${counts ? `: ${nf(counts[0]!)} \u2192 ${nf(counts[1]!)} triangles` : ''}`;
}

/** Updates only the numbers, the warning and the slider position, so a drag in progress is never interrupted. */
export function patchEditPanel(root: ParentNode, v: EditViewState, uv?: UvEditState | null): void {
  const q = <T extends HTMLElement>(id: string) => (root instanceof Document || root instanceof Element ? root.querySelector<T>(`#${id}`) : null);
  const readout = q('edit-readout');
  if (readout) { readout.textContent = readoutText(v); readout.setAttribute('aria-busy', v.waiting ? 'true' : 'false'); }
  // The numbers shown are the last finished preview while a newer one is computed: the slider says so (assistive tech and checks).
  const busy = q('edit-ratio'); if (busy) busy.setAttribute('aria-busy', v.waiting ? 'true' : 'false');
  const sum = q('editor-summary');
  if (sum) { sum.textContent = headerSummaryText(q('editor-target')?.textContent ?? '', v); sum.title = sum.textContent; }
  const warn = q('edit-warn');
  if (warn) { warn.textContent = aboveLimit(v) ? EDIT_ABOVE_LIMIT : ''; warn.hidden = !aboveLimit(v); }
  const err = q('edit-error');
  if (err) { err.textContent = v.error ?? ''; err.hidden = v.error === null; }
  const out = q('edit-ratio-out');
  if (out) out.textContent = `${Math.round(v.ratio * 100)} %`;
  const slider = q<HTMLInputElement>('edit-ratio');
  if (slider && document.activeElement !== slider && slider.value !== String(Math.round(v.ratio * 100))) slider.value = String(Math.round(v.ratio * 100));
  const uvRoot = uv ? root.querySelector<HTMLElement>('#editor-uv') : null;
  if (uv && uvRoot && uvRoot.querySelector('#uv-scale-u')) patchUvPanel(uvRoot, uv);
}

// ---- the dock: open / close and re-render ------------------------------------------------------------------------------------
export interface EditorDock {
  open(view: EditViewState): void;
  close(): void;
  isOpen(): boolean;
  /** The element that holds the editor; hand it to `InspectorView.setEditTab(true, dock.content, dock.opener())`. */
  content(): HTMLElement;
  /** The control that opened the editor (null when closed or unknown). */
  opener(): HTMLElement | null;
  /** Full re-render (structure changed, view mode or target changed). */
  render(view: EditViewState): void;
  /** Numbers only; a slider drag is never interrupted. */
  patch(view: EditViewState): void;
  setViewMode(mode: ViewMode, view: EditViewState): void;
  /** Shows the Pivot tool ('pivot') or the view mode's section (null). */
  setTool(tool: 'pivot' | null, view: EditViewState): void;
  tool(): 'pivot' | null;
  /** Applies the selection; a non-editable one keeps the previous target and shows the reason. */
  setTarget(selection: SelectionInfo, view: EditViewState, confirmWhole?: boolean): ResolvedTarget;
  setPending(count: number, view: EditViewState): void;
  /** The count changed: remembered for every later render and written into the shown text, without a re-render. */
  notePending(count: number): void;
  /** The UV session changed: the controls are patched in place (no re-render, so focus and caret stay). */
  setUv(uv: UvEditState | null, view: EditViewState): void;
  /** The pivot session changed: the pivot group is patched in place (no re-render, so focus and caret stay). */
  setPivot(pivot: PivotView | null, view: EditViewState): void;
  mode(): ViewMode;
}

/**
 * Renders the editor into a host element that the caller mounts in the inspector's Edit tab (`#panel-edit`), through
 * `content()`. The host is created here unless `hostEl` is given. The opener (the control to refocus when the tab closes) is
 * `openerFn()` when given, else the focused element at open; read it with `opener()`. Open or closed, the host is never hidden
 * here: the Edit tab shows and hides it, and the session does not depend on which tab is selected.
 */
export function createEditorDock(cb: EditPanelCallbacks, hostEl?: HTMLElement | null, openerFn?: (() => HTMLElement | null) | null): EditorDock {
  const host = hostEl ?? el('div', { class: 'editor-dock-host', id: 'editor-host' });
  const dock = (): HTMLElement => host;
  let open = false;
  let mode: ViewMode = 'wireframe';
  let target: ResolvedTarget | null = null; // null until a selection was reported: the header then follows the view state
  let pending = 0;
  let uvState: UvEditState | null = null;
  let pivotState: PivotView | null = null;
  let tool: 'pivot' | null = null;
  const shownTarget = (v: EditViewState): ResolvedTarget =>
    target ?? (v.target === 'mesh' && v.partName ? { key: 'mesh', name: v.partName, reason: null, canConfirmWhole: false } : WHOLE_MODEL_TARGET);
  const render = (v: EditViewState): void => {
    const root = dock();
    if (!open || !root) return;
    const had = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).id : '';
    const pivotOpen = root.querySelector<HTMLDetailsElement>('#pivot-details')?.open ?? false;
    root.replaceChildren(renderEditorPanel({ view: v, mode, target: shownTarget(v), pending, uv: uvState, pivot: pivotState, pivotOpen, tool }, cb));
    if (had) root.querySelector<HTMLElement>(`#${had}`)?.focus();
  };
  let opener: HTMLElement | null = null;
  let keys: ((e: KeyboardEvent) => void) | null = null;
  return {
    open(v) {
      open = true;
      const root = dock();
      const a = document.activeElement;
      opener = openerFn?.() ?? (a instanceof HTMLElement && a !== document.body && !root.contains(a) ? a : null);
      render(v);
      // Keyboard users land in the panel: the first control (the target choice, or the section's button), else Apply.
      root?.querySelector<HTMLElement>('input:not(:disabled), #edit-adjust-uv, #editor-confirm-whole, #edit-apply')?.focus();
      if (root && !keys) {
        // Escape never discards (only the Discard button does) and must not clear the selection behind the panel.
        keys = (e) => { if (e.key === 'Escape') e.stopPropagation(); };
        root.addEventListener('keydown', keys);
      }
    },
    close() {
      open = false;
      target = null;
      pending = 0;
      uvState = null;
      pivotState = null;
      tool = null;
      const root = dock();
      root.replaceChildren();
      if (keys) root.removeEventListener('keydown', keys);
      keys = null;
      opener = null; // focus goes back through InspectorView.setEditTab(false), which holds its own copy
    },
    isOpen: () => open,
    content: () => host,
    opener: () => opener,
    render,
    patch(v) { const root = dock(); if (open && root) patchEditPanel(root, v, uvState); },
    setViewMode(m, v) { tool = null; mode = m; render(v); },
    setTool(t, v) { tool = t; render(v); },
    tool: () => tool,
    setTarget(selection, v, confirmWhole = false) {
      target = resolveTarget(shownTarget(v), selection, confirmWhole);
      render(v);
      return target;
    },
    setPending(n, v) { pending = n; render(v); },
    notePending(n) { pending = n; const t = dock()?.querySelector('#editor-pending'); if (open && t) t.textContent = pendingText(n); },
    setUv(uv, v) {
      const had = uvState !== null;
      uvState = uv;
      const root = dock();
      if (!open || !root) return;
      if (mode === 'uv' && uv && root.querySelector('#uv-scale-u')) patchEditPanel(root, v, uv);
      else if (mode === 'uv' || had !== (uv !== null)) render(v);
    },
    setPivot(pivot, v) {
      const had = pivotState !== null;
      pivotState = pivot;
      const root = dock();
      if (!open || !root) return;
      const live = root.querySelector<HTMLElement>('#editor-pivot');
      if (pivot && live && live.querySelector('#pivot-anchor')) patchPivotPanel(live, pivot);
      else if (had !== (pivot !== null)) render(v);
    },
    mode: () => mode,
  };
}
