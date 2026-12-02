// Connects the "Optimize a copy" strip to the controller, the analysis of the original, the optimize session and the
// download. All decisions live in the modules it calls; this file only gathers state and forwards events.
import { resolveBuffers, type Buffers } from './analysis/accessors';
import { imageBytes } from './analysis/images';
import { startWorkerAnalysis } from './analysis/workerRunner';
import { readSourceModel, type SourceModel } from './analysis/source';
import type { Measurements } from './analysis/types';
import type { AnalysisSession } from './analysisSession';
import type { InspectorController, PreviewVariant } from './controller';
import { replaceAfterVerified, runInputsFor, type CopyRecord, type RunIntent, type RunRequest, type ShownBytes, type SourceKind } from './optimize/copyRecord';
import { compareResults } from './optimize/compare';
import { optimizedFileName } from './optimize/fileName';
import { parseGlbContainer } from './glb';
import { digestBytes } from './optimize/digest';
import { largestMeshTriangles } from './optimize/budget';
import { anchorPlacement, defaultSceneRoots, placementChosen, placementRefusal, type PlacementChoice } from './optimize/placement';
import { estimateOptimized, type EstimateInput, type EstimateTexture } from './optimize/estimate';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest, WorkerPort } from './optimize/protocol';
import { compareInWorker, resizeCapabilityProblem, workerRunner } from './optimize/runner';
import { OptimizeSession, type OptimizeStartInput } from './optimize/session';
import { hasVariants, sizeBreakdown, sizeBreakdownOf, type SizeBreakdown } from './optimize/reduce';
import { applyCleanupPreset, clampFloor, DEFAULT_STRIP_OPTIONS, optionsKey, parseMax, type CleanupPreset, type ResizePreset, type StripOptions } from './optimize/stripOptions';
import { currentDestination, subscribeDestination } from './destinationState';
import { destinationLabel, profileOfDestination } from './profiles/destination';
import { destinationForInspection, type CurrentCopy, type PreviewNumbers } from './inspectionContext';
import { verdictForBuffer } from './profiles/verdictFor';
import type { Verdict } from './profiles/evaluate';
import { reportResultFor, type ReportCopy } from './report';
import type { Budgets } from './settings';
import { listTextureRows, type TextureRow } from './optimize/textureUsage';
import { createVerifier, type OriginalFacts, type VerifyResult } from './optimize/verify';
import { limitValue } from './safety/limits';
import { workerDecompressRunner } from './decompress/runner';
import { preflightContainer } from './safety/preflight';
import { byId } from './ui/dom';
import type { Target } from './analysis/types';
import { createPreviewer } from './optimize/simplifyPreview';
import { extractSimplifyLoad } from './optimize/simplifyExtract';
import type { SimplifyReply, SimplifyRequest, SimplifyRunner } from './optimize/simplifyProtocol';
import { simplifyWorkerRunner } from './optimize/simplifyRunner';
import { createEditMode, createEditorDock, pivotReset, pivotSetAnchor, pivotSetCustom, pivotSetMove, uvReset, uvSetEditAnyway, uvSetLock, uvSetOffset, uvSetRepeatSize, uvSetRotation, uvSetScale, viewerLabelText } from './ui/editDetail';
import type { UvEditOp } from './optimize/transform/types';
import type { UvTransform } from './optimize/uvEdit';
import { measureUvTarget } from './optimize/uvFacts';
import { autoMatchChoices, computeAutoMatch, computeMatchToPart } from './optimize/autoMatch';
import { pageIsStale, STALE_PAGE_TEXT } from './buildVersion';
import type { ViewMode } from './viewport/diagnosticViews';
import { renderOptimizeStrip, type OptimizeStripCallbacks } from './ui/optimizeStrip';
import { copyOnScreen, deriveStripModel, focusAfter, planForStrip, stripActions, type FocusEvent, type StripState } from './ui/optimizeStripModel';

/** What the inspector shows for the work-in-progress preview: its numbers (null while being measured) and that its issues are not checked. */
export interface PreviewForInspector { numbers: PreviewNumbers | null; issuesChecked: false }
const PREVIEW_NOTIFY_MS = 250;

interface Prepared { buffer: ArrayBuffer; rows: TextureRow[]; imageBytes(i: number): Uint8Array | null; estimates: OptimizeStartInput['estimates']; breakdown: SizeBreakdown; variants: boolean; json: unknown }

/** Unreferenced data the analysis of the original found, in words ("Ghost data"), or null. */
export function ghostFromMeasurements(m: Measurements | null): string | null {
  const usage = m?.outcomes['texture-usage'];
  if (!usage || !usage.ran) return null;
  const n = (id: string, key: string) => { const v: unknown = usage.findings.find((f) => f.id === id)?.evidence[key]; return Array.isArray(v) ? v.length : 0; };
  const materials = n('texture-usage:unused-materials', 'materials'), textures = n('texture-usage:unused-textures', 'textures');
  const parts = [materials ? `${materials} unused material${materials === 1 ? '' : 's'}` : '', textures ? `${textures} unused texture${textures === 1 ? '' : 's'}` : ''].filter(Boolean);
  return parts.length ? `${parts.join(' and ')}: data nothing in the file (no part and no variant) refers to. Cleanup removes it.` : null;
}

/**
 * The plain data the estimate needs. Texture facts come from the prepared rows (available as soon as the file is open),
 * triangles from the finished analysis, unused materials from the `texture-usage:unused-materials` finding, and duplicate
 * images from a digest of each image's bytes (only when `duplicates` is true, because hashing costs time).
 */
export function estimateInputFrom(input: {
  rows: readonly TextureRow[];
  imageBytes(imageIndex: number): Uint8Array | null;
  fileBytes: number;
  measurements: Measurements | null;
  duplicates: boolean;
}): EstimateInput {
  const firstByDigest = new Map<string, number>();
  const duplicateOf = new Map<number, number>();
  if (input.duplicates) {
    const seen = new Set<number>();
    for (const row of input.rows) {
      if (row.imageIndex === null || seen.has(row.imageIndex)) continue;
      seen.add(row.imageIndex);
      const bytes = input.imageBytes(row.imageIndex);
      if (!bytes) continue;
      const digest = digestBytes(bytes);
      const first = firstByDigest.get(digest);
      if (first === undefined) firstByDigest.set(digest, row.imageIndex);
      else duplicateOf.set(row.imageIndex, first);
    }
  }
  const textures: EstimateTexture[] = input.rows.map((row) => ({
    textureIndex: row.textureIndex,
    imageIndex: row.imageIndex,
    width: row.width,
    height: row.height,
    encodedBytes: row.byteLength,
    usedByMaterials: row.materials.map((m) => m.material),
    resizable: row.resizable,
    duplicateOf: row.imageIndex === null ? null : duplicateOf.get(row.imageIndex) ?? null,
  }));
  const usage = input.measurements?.outcomes['texture-usage'];
  const unusedFinding = usage && usage.ran ? usage.findings.find((f) => f.id === 'texture-usage:unused-materials') : undefined;
  const evidence: unknown = unusedFinding?.evidence.materials;
  const unusedMaterials = Array.isArray(evidence) ? evidence.filter((n): n is number => typeof n === 'number') : [];
  const tri = input.measurements?.metrics?.triangles;
  return { fileBytes: input.fileBytes, triangles: tri && tri.complete ? tri.rendered : null, textures, unusedMaterials };
}

export function setupOptimize(deps: { controller: InspectorController; analysis: AnalysisSession; /** The live Budgets: the target, the triangle limit and the largest texture side of every run. */ budgets: () => Budgets; toast(text: string): void; onVariantChange(): void; /** True when a 3D view is really drawing (WebGL up, context not lost). */ previewRendering?: () => boolean; /** The inspector: its Edit tab hosts the editor while Edit mode is open. */ inspector?: { setEditTab(open: boolean, content: () => HTMLElement, opener?: HTMLElement | null): void }; /** The current selection (shared with the object tree and the viewer): "Selected part" in Edit mode follows it. */ selection?: { get(): Target | null; set?(target: Target | null): void; subscribe(listener: (target: Target | null) => void): () => void }; /** Crosshair in the 3D view while the next click picks a part. */ pickCursor?: (on: boolean) => void; /** The Pivot view of the view-mode bar is selected. */ pivotMode?: () => boolean; /** The current view mode (it names the entry button and picks the editor section). */ viewMode?: () => ViewMode; /** Switches the viewer to a view mode (the editor's "Adjust UV mapping" button). */ showViewMode?: (mode: ViewMode) => void; /** The preview worker runner (the app's real one by default). */ simplifyRunner?: SimplifyRunner; /** Shows or hides the origin marker in the viewer (Edit mode, while an anchor or a move is pending). */ originMarker?: (on: boolean) => void; /** Frames the model and the world origin together (after an anchor or Move preview and after a placed copy is shown). */ reframe?: () => void }) {
  const { controller, analysis } = deps;
  const strip = byId('optimize-strip');
  const body = byId('strip-body');
  const variantLabel = byId('variant-label');
  strip.hidden = false;

  // A runner that counts live workers, so the browser checks can prove none is left behind.
  let liveWorkers = 0;
  let resizeJobs = 0; // requests that lower resolution: 'resize', plus 'encode' with a maxDimension below the image's longest declared side (debug hook: proves that nothing was resized when it should not be)
  let encodeJobs = 0; // all encode requests ever sent
  const counted = <Q, R>(make: () => WorkerPort<Q, R>): WorkerPort<Q, R> => {
    const port = make();
    liveWorkers++;
    let ended = false;
    return { ...port, terminate: () => { if (!ended) { ended = true; liveWorkers--; } port.terminate(); } };
  };
  const runner: OptimizeRunner = {
    resizeWorker: () => {
      const port = counted<ResizeRequest, ResizeReply>(() => workerRunner.resizeWorker());
      return { ...port, post: (m, transfer) => { if (m.type === 'resize') resizeJobs++; else if (m.type === 'encode') { encodeJobs++; const j = m.job; if (j.maxDimension !== null && j.maxDimension < Math.max(j.declared.width, j.declared.height)) resizeJobs++; } port.post(m, transfer); } };
    },
    transformWorker: () => counted<TransformRequest, TransformReply>(() => workerRunner.transformWorker()),
  };

  // The Edit mode preview worker, counted like the others so the browser checks can prove it is gone after Edit mode.
  const previewRunner = deps.simplifyRunner ?? simplifyWorkerRunner;
  const simplifyRunner: SimplifyRunner = { simplifyWorker: () => counted<SimplifyRequest, SimplifyReply>(() => previewRunner.simplifyWorker()) };

  // What the single Optimized_Copy contains (null = no copy, R17.12). Replaced only after a verified run, never by interaction alone.
  let copyRecord: CopyRecord<VerifyResult> | null = null;
  // The run in progress: its request (what it does on top of its source), the source facts the verifier compares with (null = the Original) and the version to show again if it fails.
  let runRequest: RunRequest | null = null;
  let runBaseline: OriginalFacts | null = null;
  let runVariant: PreviewVariant = 'original';
  // The version an open editor session started from (kept until Apply has handed it to the run: the editor closes first).
  let editSource: ShownBytes | null = null;
  // The editor's Apply puts its changes into `options` for the one run it starts; the strip's own placement is put back afterwards.
  let pendingEdit: { placement: PlacementChoice | undefined } | null = null;
  let lastRunUv: ReadonlyMap<number, UvTransform> | undefined;
  /** Puts the last verified copy back on screen after a run that did not replace it (R17.10). */
  function restoreCopy(): void {
    const record = copyRecord;
    if (!record) { controller.clearOptimized(); return; }
    if (controller.getOptimized()?.buffer === record.bytes) { if (controller.getVariant() !== runVariant) controller.setVariant(runVariant); return; }
    const name = controller.getState().status === 'ready' ? optimizedFileName((controller.getState() as { fileName: string }).fileName) : 'optimized.glb';
    void controller.attachOptimized(record.bytes, name).then(() => { controller.setVariant(runVariant); deps.onVariantChange(); render(); }, () => { deps.toast('The earlier optimized copy could not be shown again.'); });
  }
  /** The comparison of a run from the copy still reads Original -> new copy; the gate and the manifest stay relative to the run's source. */
  function verifyAgainstRunSource(base: ReturnType<typeof createVerifier>): ReturnType<typeof createVerifier> {
    return async (output, report, signal, expected, chosen) => {
      const v = await base(output, report, signal, expected, chosen);
      const s = controller.getState();
      if (!runBaseline || s.status !== 'ready') return v;
      const a = analysis.getState();
      return { ...v, comparison: compareResults({ byteLength: s.fileSize, measurements: a.status === 'done' ? a.measurements : null }, { byteLength: v.byteLength, measurements: v.measurements }, { resizedImages: report.resizedImages.length, semantics: v.semantics }) };
    };
  }

  const session = new OptimizeSession<VerifyResult>({
    runner,
    urls: { create: (blob) => URL.createObjectURL(blob), revoke: (url) => URL.revokeObjectURL(url) },
    release: () => { copyRecord = null; controller.clearOptimized(); },
    restore: () => restoreCopy(),
    exportAllowed: (v) => v.gate.allowed && v.outputValid,
    verify: verifyAgainstRunSource(createVerifier({
      controller,
      startAnalysis: startWorkerAnalysis,
      decompress: (bytes, signal) => workerDecompressRunner(bytes, { signal, deadlineMs: limitValue('decompressDeadlineMs') }),
      compare: (a, b, expected, signal) => compareInWorker(a, b, expected, signal, (d) => { liveWorkers += d; }),
      // The baseline of the verification is the run's source: the Original, or the copy the run started from (R12.2, R17.6).
      original: () => {
        if (runBaseline) return runBaseline;
        const s = controller.getState();
        const a = analysis.getState();
        return s.status === 'ready' ? { bytes: s.buffer, fileBytes: s.fileSize, fileName: s.fileName, measurements: a.status === 'done' ? a.measurements : null } : null;
      },
    })),
  });
  session.bind(controller);

  // The lowest allowed resolution starts from the active profile and follows it until the user picks one.
  let floorTouched = false;
  let options: StripOptions = { ...DEFAULT_STRIP_OPTIONS, floor: profileOfDestination(currentDestination()).floorDefault };
  const keyContext = () => ({ budgets: deps.budgets(), destination: currentDestination() });
  // The stored floor never stays above the Budgets largest texture side: it is lowered and persisted, and the strip says so.
  let floorLoweredFrom: ResizePreset | undefined;
  const syncFloor = () => {
    const clamp = clampFloor(options.floor, deps.budgets().maxTextureDimension);
    if (!clamp.changed) return;
    floorLoweredFrom = options.floor;
    options = { ...options, floor: clamp.floor };
    downloadStarted = false;
  };
  let advancedOpen = false;
  let inputs = new Map<number, string>();
  let errors = new Map<number, string>();
  let copyKey: string | null = null; // optionsKey of the options the current copy was made with
  let downloadStarted = false;
  let prepared: Prepared | null = null;
  let resize: StripState['resize'] = { status: 'checking' };
  let probed = false;
  let pendingFocus: FocusEvent | null = null;
  let cachedEstimate: { buffer: ArrayBuffer; measurements: Measurements | null; duplicates: boolean; input: EstimateInput } | null = null;
  let copyBreakdown: { output: Uint8Array; breakdown: SizeBreakdown | null } | null = null;
  const breakdownOfCopy = (): SizeBreakdown | null => {
    const r = session.currentResult();
    if (!r) return null;
    if (copyBreakdown?.output !== r.output) copyBreakdown = { output: r.output, breakdown: sizeBreakdownOf(r.output) };
    return copyBreakdown.breakdown;
  };

  let sourceOf: { json: unknown; model: ReturnType<typeof readSourceModel> } | null = null;
  /** The glTF mesh the current selection stands for (a node that draws a mesh, or a primitive), with the selection's label. */
  function selectedPart(): { mesh: number; label: string } | null {
    const t = deps.selection?.get() ?? null;
    const p = prepare();
    if (!t || !p) return null;
    if (t.kind === 'primitive') return { mesh: t.mesh, label: t.label };
    if (t.kind !== 'node') return null;
    const known = sourceOf;
    const cached = known && known.json === p.json ? known : { json: p.json, model: readSourceModel(p.json as Parameters<typeof readSourceModel>[0]) };
    sourceOf = cached;
    const mesh = cached.model.nodes[t.node]?.mesh ?? null;
    return mesh === null ? null : { mesh, label: t.label };
  }
  // The plain file read again for the UV facts (model and buffers), kept for as long as the same file is open.
  let uvCache: { buffer: ArrayBuffer; model: SourceModel; buffers: Buffers } | null = null;
  /** The selection to restore after "Match to a part" took the next click as the part to match to. */
  let pickReturn: ReturnType<NonNullable<typeof deps.selection>['get']> | null = null;
  /** One level of Undo: the copy (record and verified result) before the last verified change; record null = there was no copy. */
  type UndoEntry = { record: CopyRecord<VerifyResult> | null; result: ReturnType<typeof session.currentResult> };
  let undo: UndoEntry | null = null;
  let undoCandidate: UndoEntry | null = null;
  let undoing = false;
  function undoLast(): void {
    const u = undo;
    if (!u || session.running || edit.isOpen()) return;
    undo = null;
    if (!u.record || !u.result) { copyRecord = null; copyKey = null; downloadStarted = false; session.discard(); controller.clearOptimized(); render(); deps.onVariantChange(); deps.toast('Undone: the optimized copy was removed; the Original is shown.'); return; }
    undoing = true;
    copyRecord = u.record;
    session.restoreResult(u.result);
    undoing = false;
    const name = controller.getState().status === 'ready' ? optimizedFileName((controller.getState() as { fileName: string }).fileName) : 'optimized.glb';
    void controller.attachOptimized(u.record.bytes, name).then(() => { controller.setVariant('optimized'); deps.onVariantChange(); render(); deps.toast('Undone: the copy from before the last change is back.'); }, () => deps.toast('The earlier copy could not be shown again.'));
  }
  /** The run in progress was started by the editor's Apply. */
  let editorRun = false;
  /** An editor run ended: with a verified copy the edits are done; otherwise the editor opens again with them, and says why. */
  function endEditorRun(verified: boolean | null, why?: string | null): void {
    if (!editorRun) return;
    editorRun = false;
    if (verified) { edit.forgetLast(); return; }
    void edit.restoreLast().then((back) => { if (back) deps.toast(`Apply did not make a verified copy${why ? `: ${why}` : ''}. Your edits are kept in the editor: change them and Apply again, or Discard.`); });
  }
  /** The first concrete reason a copy failed: the part and the check that failed, else the gate's own reason. */
  function failureReason(v: VerifyResult | null | undefined): string | null {
    if (!v) return null;
    const bad = v.semantics?.checks.find((c) => c.status !== 'preserved');
    if (bad) return `${bad.title}: ${bad.details[0] ?? bad.status}`;
    return v.gate.reasons[0] ?? v.problems[0] ?? null;
  }
  let choicesCache: { model: SourceModel; list: Array<{ mesh: number; name: string; densityPxM: number }> } | null = null;
  function uvContext(source?: ShownBytes): { model: SourceModel; buffers: Buffers } | null {
    const f = source ? factsOf(source) : shownNow();
    if (!f) return null;
    if (uvCache?.buffer === f.bytes) return uvCache;
    const parsed = parseGlbContainer(f.bytes);
    if (!parsed.ok) return null;
    const { json, binChunk } = parsed.container;
    uvCache = { buffer: f.bytes, model: readSourceModel(json), buffers: resolveBuffers(json, binChunk ? new Uint8Array(f.bytes, binChunk.offset, binChunk.length) : null) };
    return uvCache;
  }
  // The working preview's own numbers for the inspector, and a throttled "they changed" notice (at most one per 250 ms,
  // first and last change always delivered; opening or leaving Edit mode is delivered at once).
  const previewListeners = new Set<() => void>();
  let previewKey = 'off';
  let previewSentAt = -Infinity;
  let previewTimer: number | null = null;
  function previewForInspector(): PreviewForInspector | null {
    if (!edit.isOpen()) return null;
    const v = edit.view();
    const counts = shownNow()?.measurements?.metrics?.counts;
    // Triangles are the whole file's rendered triangles after the current preview indices (the readout's "after" number).
    // Materials and textures are the original's counts: simplifying, UV edits and pivot moves never add or remove them.
    // Issues are not measured on a preview (the analysis only runs when the copy is created), hence `issuesChecked: false`.
    const numbers = v.trianglesAfter !== null && counts ? { triangles: v.trianglesAfter, materials: counts.materials, textures: counts.textures } : null;
    return { numbers, issuesChecked: false };
  }
  function notifyPreview(): void {
    const p = previewForInspector();
    const key = p ? (p.numbers ? `${p.numbers.triangles}/${p.numbers.materials}/${p.numbers.textures}` : 'measuring') : 'off';
    if (key === previewKey) return;
    const leaving = (key === 'off') !== (previewKey === 'off');
    previewKey = key;
    const fire = () => { previewTimer = null; previewSentAt = Date.now(); previewListeners.forEach((l) => l()); };
    if (previewTimer !== null) { if (leaving) { window.clearTimeout(previewTimer); fire(); } return; }
    const wait = PREVIEW_NOTIFY_MS - (Date.now() - previewSentAt);
    if (leaving || wait <= 0) fire(); else previewTimer = window.setTimeout(fire, wait);
  }
  function subscribePreviewNumbers(listener: () => void): () => void { previewListeners.add(listener); return () => { previewListeners.delete(listener); }; }
  let uvOps: UvEditOp[] = []; // the baked operations of options.uv (original indices), handed to every run
  let previewResults = 0; // debug only: how many preview results arrived (read through __optimizeDebug.previewResults)
  const edit = createEditMode({
    controller,
    makePreviewer: (callbacks) => createPreviewer(simplifyRunner, { ...callbacks, onResult: (r) => { previewResults++; callbacks.onResult(r); } }),
    extract: (buffer) => {
      const parsed = parseGlbContainer(buffer);
      if (!parsed.ok) return { ok: false, reason: 'Edit detail is not available: the file could not be read again.' };
      const { json, binChunk } = parsed.container;
      return extractSimplifyLoad(json as Parameters<typeof extractSimplifyLoad>[0], binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null);
    },
    selectedPart,
    hasSelection: () => (deps.selection?.get() ?? null) !== null,
    limitMm: () => options.maxDeviationMm ?? 1,
    // What the shown copy already contains (Original-relative ratios). An Original-sourced session starts from the plain Original: nothing that only the copy has.
    applied: () => (shownNow()?.kind === 'copy' && copyRecord ? copyRecord.appliedOps.meshRatios : new Map()),
    uv: {
      facts: (mesh, start, source) => {
        const ctx = uvContext(source);
        const p = prepare(source ? factsOf(source) : undefined);
        if (!ctx || !p) return null;
        const size = (texture: number) => { const row = p.rows.find((r) => r.textureIndex === texture); return row && row.width && row.height ? { w: row.width, h: row.height } : null; };
        return measureUvTarget({ model: ctx.model, buffers: ctx.buffers, mesh, textureSize: size, ...(start ? { start } : {}) });
      },
      // UV edits are always relative to the shown UVs (an editor session opens at identity), so nothing earlier is merged into a session.
      applied: () => new Map(),
      matchChoices: () => {
        const ctx = uvContext();
        const p = prepare();
        if (!ctx || !p) return [];
        if (choicesCache?.model === ctx.model) return choicesCache.list; // measured once per shown version
        const textureSize = (texture: number) => { const row = p.rows.find((r) => r.textureIndex === texture); return row && row.width && row.height ? { w: row.width, h: row.height } : null; };
        choicesCache = { model: ctx.model, list: autoMatchChoices({ model: ctx.model, buffers: ctx.buffers, textureSize }) };
        return choicesCache.list;
      },
    },
    // Auto-match runs on the Shown_Source facts (the version the editor started from) and only returns numbers; nothing is saved before Apply.
    uvMatchToPart: (mesh: number, reference: number) => {
      const ctx = uvContext();
      const p = prepare();
      if (!ctx || !p) return null;
      const textureSize = (texture: number) => { const row = p.rows.find((r) => r.textureIndex === texture); return row && row.width && row.height ? { w: row.width, h: row.height } : null; };
      return computeMatchToPart({ model: ctx.model, buffers: ctx.buffers, mesh, reference, textureSize });
    },
    uvAutoMatch: (mesh: number | null, reference?: number | null, targetDensityPxM?: number | null) => {
      const ctx = uvContext();
      const p = prepare();
      if (!ctx || !p) return null;
      const textureSize = (texture: number) => { const row = p.rows.find((r) => r.textureIndex === texture); return row && row.width && row.height ? { w: row.width, h: row.height } : null; };
      return computeAutoMatch({ model: ctx.model, buffers: ctx.buffers, mesh, textureSize, editAnyway: edit.uvView()?.editAnyway === true, reference: reference ?? null, targetDensityPxM: targetDensityPxM ?? null });
    },
    pivot: {
      bounds: (source) => (source ? factsOf(source) : shownNow())?.measurements?.metrics?.bounds ?? null,
      refusal: (source) => { const p = prepare(source ? factsOf(source) : undefined); return p ? placementRefusal(p.json) : null; },
      roots: (source) => { const p = prepare(source ? factsOf(source) : undefined); return p ? defaultSceneRoots(p.json) : null; },
      unitFactor: () => options.placement?.unitFactor ?? null,
      ...(deps.originMarker ? { marker: deps.originMarker } : {}),
      ...(deps.reframe ? { reframe: deps.reframe } : {}),
    },
    commit: (ratios, uv, pivot) => {
      uvOps = uv?.ops ?? [];
      pendingEdit = { placement: options.placement };
      const { uv: _old, ...rest } = options;
      // Anchor and Move fold into the one placement the run applies (Fix units, then anchor, then Move); a session that set neither keeps what was chosen before.
      const next = pivot ? withChoice(rest, { anchor: pivot.anchor, move: pivot.move, unitFactor: options.placement?.unitFactor ?? null }) : rest;
      setOptions({ ...next, perMesh: ratios, ...(uv && uv.transforms.size > 0 ? { uv: uv.transforms } : {}) });
      const source = editSource;
      editSource = null;
      editorRun = true;
      if (!startRun(source, { pivot: !!pivot }) && !session.running) endEditorRun(null, null); // refused before it started
    },
    changed: (kind) => { const live = edit.isOpen() ? edit.source() : null; if (live) editSource = live; if (kind === 'structure') { render(); syncEditTab(); } else { dock.notePending(edit.pending()); dock.patch(edit.view()); pushUv(); pushPivot(); } notifyPreview(); },
    toast: deps.toast,
    opener: () => document.getElementById('opt-edit-detail'),
  });
  let shownMode: ViewMode = deps.viewMode?.() ?? 'material';
  const modeNow = (): ViewMode => deps.viewMode?.() ?? shownMode;
  const dock = createEditorDock({
    onEditTarget: (target) => {
      if (target === 'model') dock.setTarget({ kind: 'not-editable', label: 'Whole model', reason: '' }, edit.view(), true);
      else dock.setTarget(edit.selectionInfo(), edit.view());
      edit.setTarget(target);
    },
    onEditRatio: (ratio) => edit.setRatio(ratio),
    onEditApply: () => edit.apply(),
    onEditDiscard: () => { void edit.discard(); },
    onAdjustUv: () => deps.showViewMode?.('uv'),
    onUvScale: (u, v, axis) => edit.uvEdit((st) => uvSetScale(st, axis ?? 'u', axis === 'v' ? v : u)),
    onUvRotation: (deg) => edit.uvEdit((st) => uvSetRotation(st, deg)),
    onUvOffset: (u, v, axis) => edit.uvEdit((st) => uvSetOffset(st, axis ?? 'u', axis === 'v' ? v : u)),
    onUvLock: (lock) => edit.uvEdit((st) => uvSetLock(st, lock)),
    onUvRepeat: (cmU, cmV, axis) => edit.uvEdit((st) => uvSetRepeatSize(st, axis ?? 'u', (axis === 'v' ? cmV : cmU) / 100)),
    onUvEditAnyway: () => edit.uvEdit((st) => uvSetEditAnyway(st, true)),
    onAutoMatch: (reference, target) => edit.uvAutoMatch(reference, target ?? null),
    onMatchPick: (on) => { pickReturn = on ? deps.selection?.get() ?? null : null; edit.uvPick(on); deps.pickCursor?.(edit.uvPicking()); pushUv(); },
    onUvReset: () => edit.uvEdit(uvReset),
    onPivotAnchor: (kind) => edit.pivotEdit((st) => pivotSetAnchor(st, kind)),
    onPivotCustom: (axis, value) => edit.pivotEdit((st) => pivotSetCustom(st, axis, value)),
    onPivotMove: (axis, value) => edit.pivotEdit((st) => pivotSetMove(st, axis, value)),
    onPivotReset: () => edit.pivotEdit(pivotReset),
    onPivotShow: (open) => edit.pivotShow(open),
    onEditTool: (t) => editTool(t),
    onConfirmWhole: () => { dock.setTarget(edit.selectionInfo(), edit.view(), true); edit.selectionChanged(true); },
  }, null, () => edit.opener());
  /** The Edit tab follows the edit session: open while Edit mode is, closed (and empty) otherwise. */
  function syncEditTab(): void {
    if (!edit.isOpen()) { if (dock.isOpen()) { const opener = dock.opener(); dock.close(); deps.inspector?.setEditTab(false, dock.content, opener); } return; }
    const view = edit.view();
    if (!dock.isOpen()) { deps.inspector?.setEditTab(true, dock.content, edit.opener()); dock.open(view); edit.setMode(modeNow()); dock.setViewMode(modeNow(), view); if (deps.pivotMode?.()) editTool('pivot'); }
    dock.setPending(edit.pending(), view);
    pushUv();
    pushPivot();
  }
  /** The UV state of the current target goes to the dock (patched in place while the UV panel is showing). */
  function pushUv(): void { if (dock.isOpen()) dock.setUv(edit.uvView(), edit.view()); }
  /** The pivot state goes to the dock (patched in place, so focus and caret stay). */
  function pushPivot(): void { if (dock.isOpen()) dock.setPivot(edit.pivotView(), edit.view()); }
  // The selection sets the target by itself: no radio click. Nothing selected means the whole model.
  deps.selection?.subscribe(() => {
    if (!edit.isOpen()) return;
    if (edit.uvPicking()) {
      // "Match to a part": this click names the part to match to. The editor keeps its target; the selection goes back to it.
      const picked = selectedPart();
      const back = pickReturn;
      pickReturn = null;
      edit.uvPickDone(picked?.mesh ?? null);
      deps.pickCursor?.(false);
      deps.selection?.set?.(back);
      pushUv();
      return;
    }
    dock.notePending(edit.pending()); // the re-render below must show the real count, not the one from the last structure change
    dock.setTarget(edit.selectionInfo(), edit.view());
    edit.selectionChanged();
    pushUv();
  });

  /** The version on screen (or the one the open editor session started from), with what a run needs to know about it. */
  interface ShownFacts { kind: SourceKind; bytes: ArrayBuffer; fileSize: number; measurements: Measurements | null }
  function factsOf(source: ShownBytes): ShownFacts {
    const s = controller.getState();
    const a = analysis.getState();
    if (source.kind === 'original') return { kind: 'original', bytes: source.bytes, fileSize: s.status === 'ready' && s.buffer === source.bytes ? s.fileSize : source.bytes.byteLength, measurements: a.status === 'done' ? a.measurements : null };
    return { kind: 'copy', bytes: source.bytes, fileSize: source.bytes.byteLength, measurements: copyRecord && copyRecord.bytes === source.bytes ? copyRecord.verification.measurements : null };
  }
  function shownNow(): ShownFacts | null {
    const s = controller.getState();
    if (s.status !== 'ready') return null;
    const live = edit.isOpen() ? edit.source() : null;
    const shown = live ?? controller.shownSource();
    return shown ? factsOf(shown) : null;
  }
  function prepare(src?: ShownFacts): Prepared | null {
    const f = src ?? shownNow();
    if (!f) return null;
    if (prepared?.buffer === f.bytes) return prepared;
    const parsed = parseGlbContainer(f.bytes);
    if (!parsed.ok) return null;
    const { json, binChunk } = parsed.container;
    const buffers = resolveBuffers(json, binChunk ? new Uint8Array(f.bytes, binChunk.offset, binChunk.length) : null);
    const images = readSourceModel(json).images;
    const bytesOf = (i: number) => (images[i] ? imageBytes(json, buffers, images[i]!) : null);
    const pre = preflightContainer(f.bytes, parsed.container);
    prepared = { buffer: f.bytes, rows: listTextureRows(json, bytesOf), imageBytes: bytesOf, estimates: { decodedTextureBytes: pre.estimates.decodedTextureBytes, vertices: pre.estimates.vertices, indices: pre.estimates.indices }, breakdown: sizeBreakdown(json, f.fileSize), variants: hasVariants(json), json };
    return prepared;
  }

  function availability(): StripState['availability'] {
    const s = controller.getState();
    if (s.status !== 'ready') return { ok: false, reason: s.status === 'loading' ? 'Loading the model\u2026' : 'Open a model first. Optimization works on a copy of the model that is open.' };
    const a = analysis.getState();
    if (a.status === 'done') return { ok: true };
    if (a.status === 'idle' || a.status === 'running') return { ok: false, reason: 'Waiting for the analysis of the original to finish, so the copy can be compared with measured numbers.' };
    return { ok: false, reason: 'The analysis of the original did not finish, so a copy cannot be compared with it. Run the analysis again first.' };
  }

  /** The estimate is recomputed on every render from cached plain data; only the input is cached. */
  function estimate(): StripState['estimate'] {
    const f = shownNow();
    const p = prepare();
    if (!f || !p) return estimateOptimized({ fileBytes: 0, triangles: null, textures: [], unusedMaterials: [] }, options);
    const measurements = f.measurements;
    if (!cachedEstimate || cachedEstimate.buffer !== f.bytes || cachedEstimate.measurements !== measurements || cachedEstimate.duplicates !== options.dedup) {
      cachedEstimate = { buffer: f.bytes, measurements, duplicates: options.dedup, input: estimateInputFrom({ rows: p.rows, imageBytes: p.imageBytes, fileBytes: f.fileSize, measurements, duplicates: options.dedup }) };
    }
    return estimateOptimized(cachedEstimate.input, options, planOf(cachedEstimate.input.fileBytes, cachedEstimate.input.triangles)?.attempts[0]?.perTexture);
  }

  /** The attempts a run would make now, from the live Budgets and the destination's profile (the same call Create uses). */
  function planOf(fileBytes: number | null, triangles: number | null) {
    syncFloor();
    const p = prepare();
    return p ? planForStrip({ ...keyContext(), rows: p.rows, options, fileBytes, triangles, resizeAvailable: resize.status === 'ok' }) : null;
  }

  let verdictCache: { key: unknown[]; value: NonNullable<StripState['verdicts']> | null } | null = null;
  /** Original and copy verdicts for the active non-Custom profile; the copy's comes from its own bytes and measurements. */
  function verdicts(): StripState['verdicts'] {
    const d = currentDestination();
    const s = controller.getState();
    const a = analysis.getState();
    const r = session.currentResult();
    if (!destinationForInspection(d) || s.status !== 'ready' || a.status !== 'done' || !r) return null;
    const budgets = deps.budgets();
    const key = [d.id, d.id === 'custom' ? d.basedOn : null, s.buffer, a.measurements, r.output, r.verification.measurements, budgets];
    if (verdictCache && verdictCache.key.length === key.length && verdictCache.key.every((k, i) => k === key[i])) return verdictCache.value;
    const profile = profileOfDestination(d);
    const original: Verdict | null = verdictForBuffer(profile, s.buffer, a.measurements, budgets, s.fileSize, s.originalBuffer ?? null);
    const copy = verdictForBuffer(profile, r.output, r.verification.measurements ?? null, budgets);
    verdictCache = { key, value: original ? { original, copy } : null };
    return verdictCache.value;
  }
  /** Placement facts of the opened model once the analysis is done: its bounds, whether moving is refused, and the failing placement rules of the destination. */
  function placementState(): StripState['placementState'] {
    const p = prepare();
    const a = analysis.getState();
    const f = shownNow();
    if (!p || !f || a.status !== 'done') return null;
    const d = currentDestination();
    const results = destinationForInspection(d) ? originalVerdict()?.results ?? [] : [];
    const failing = (...ids: string[]) => results.some((r) => r.status === 'fail' && ids.includes(r.ruleId));
    return { bounds: f.measurements?.metrics?.bounds ?? null, refusal: placementRefusal(p.json), verdict: destinationForInspection(d) ? originalVerdict() : null, fails: { floor: failing('resting-on-floor', 'origin-at-base'), scale: failing('real-world-scale') } };
  }
  let originalVerdictCache: { key: unknown[]; value: Verdict | null } | null = null;
  function originalVerdict(): Verdict | null {
    const d = currentDestination();
    const s = controller.getState();
    const a = analysis.getState();
    if (s.status !== 'ready' || a.status !== 'done') return null;
    const budgets = deps.budgets();
    const key = [d.id, d.id === 'custom' ? d.basedOn : null, s.buffer, a.measurements, budgets];
    if (originalVerdictCache && originalVerdictCache.key.every((k, i) => k === key[i])) return originalVerdictCache.value;
    originalVerdictCache = { key, value: verdictForBuffer(profileOfDestination(d), s.buffer, a.measurements, budgets, s.fileSize, s.originalBuffer ?? null) };
    return originalVerdictCache.value;
  }
  function stripState(): StripState {
    syncFloor();
    const p = prepare();
    const a = analysis.getState();
    return {
      availability: availability(), resize, options, rows: p?.rows ?? [], state: session.getState(), variant: controller.getVariant(), copyKey, downloadStarted, estimate: estimate(), advancedOpen, ...(floorLoweredFrom !== undefined ? { floorLoweredFrom } : {}), inputs, errors, focus: null, rendering: deps.previewRendering?.() ?? true, viewMode: modeNow(),
      ...(options.uv && options.uv.size > 0 ? { uvTransforms: options.uv } : lastRunUv && lastRunUv.size > 0 ? { uvTransforms: lastRunUv } : {}), ...(copyRecord ? { carried: { uvMeshes: [...copyRecord.appliedOps.uvMatrices.keys()], placement: copyRecord.appliedOps.placement } } : {}), ...keyContext(), breakdown: p?.breakdown ?? null, copyBreakdown: breakdownOfCopy(), ghost: ghostFromMeasurements(a.status === 'done' ? a.measurements : null), originalHasVariants: p?.variants ?? false, verdicts: verdicts(), placementState: placementState(),
      ...(edit.isOpen() ? { edit: edit.view() } : {}),
      overrideNote: overrideNote(),
      canUndo: undo !== null && !session.running && !edit.isOpen(),
      pivotView: deps.pivotMode?.() ?? false,
    };
  }

  /**
   * Shown next to "Optimize" while the copy is shown: what Budgets would redo of the values the user set by hand in the editor.
   * UV mappings are never touched by Budgets; reduced parts can be reduced again by the triangle limit; the strip's placement choice
   * replaces a pivot set in the editor. Null when nothing set by hand would change.
   */
  function overrideNote(): string | null {
    const manual = copyRecord?.appliedOps.manual;
    if (!manual || controller.getVariant() !== 'optimized' || edit.isOpen()) return null;
    const shown = controller.shownSource();
    if (!shown || shown.kind !== 'copy') return null;
    const f = factsOf(shown);
    const lines: string[] = [];
    if (manual.meshes.size > 0) {
      const tri = f.measurements?.metrics?.triangles;
      const plan = planOf(f.fileSize, tri && tri.complete ? tri.rendered : null);
      if (plan?.attempts.some((a) => a.steps.simplify)) {
        const model = uvContext(shown)?.model;
        const names = [...manual.meshes].map((m) => { const node = model?.nodesByMesh.get(m)?.[0]; return (node === undefined ? null : model?.nodes[node]?.name) ?? model?.meshes[m]?.name ?? `part ${m}`; });
        lines.push(`The triangle limit in Budgets (${keyContext().budgets.maxTriangles.toLocaleString('en-US')}) will reduce triangles again, also on parts you reduced by hand (${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''}).`);
      }
    }
    if (manual.pivot && options.placement) {
      const moved = anchorPlacement(f.measurements?.metrics?.bounds ?? null, options.placement.anchor, options.placement.move, options.placement.unitFactor);
      if (moved && !(Math.abs(moved.factor - 1) <= 1e-6 && moved.offset.every((v) => Math.abs(v) <= 1e-6))) lines.push('The placement chosen in the strip will replace the pivot you set in the editor.');
    }
    return lines.length > 0 ? `Optimize applies Budgets to this copy. ${lines.join(' ')}` : null;
  }

  function render(): void {
    const state = stripState();
    let model = deriveStripModel(state);
    if (pendingFocus) {
      model = { ...model, focus: focusAfter(pendingFocus, model) };
      pendingFocus = null;
    }
    renderOptimizeStrip(body, model, callbacks);
    // The viewport label says which model is on screen, so the two can never be confused.
    const optimized = controller.getOptimized();
    // Without a working 3D view nothing is on screen, so no label says which model is shown.
    const drawing = deps.previewRendering?.() ?? true;
    variantLabel.hidden = !optimized || !drawing;
    const showingCopy = copyOnScreen(controller.getVariant(), optimized !== null, drawing);
    variantLabel.className = `variant-label${showingCopy ? ' variant-label--optimized' : ''}`;
    variantLabel.textContent = viewerLabelText(showingCopy, edit.isOpen());
  }

  async function probeResize(): Promise<void> {
    if (probed) return;
    probed = true;
    const problem = resizeCapabilityProblem();
    if (problem) { resize = { status: 'unavailable', reason: problem }; render(); return; }
    const port = runner.resizeWorker();
    const answer = await new Promise<ResizeReply | null>((resolve) => {
      const timer = window.setTimeout(() => resolve(null), 8000);
      port.onReply((r) => { window.clearTimeout(timer); resolve(r); });
      port.onFail(() => { window.clearTimeout(timer); resolve(null); });
      port.post({ type: 'probe' });
    });
    port.terminate();
    resize = answer && answer.type === 'probe-result' ? (answer.ok ? { status: 'ok', webp: answer.webp } : { status: 'unavailable', reason: answer.reason }) : { status: 'unavailable', reason: 'The browser did not answer the image-resizing self-test.' };
    render();
  }

  const withChoice = (o: StripOptions, choice: PlacementChoice): StripOptions => {
    const { placement: _old, ...rest } = o;
    return placementChosen(choice) ? { ...rest, placement: choice } : rest;
  };
  const setOptions = (next: StripOptions) => { options = next; downloadStarted = false; render(); };

  /** The bytes of a Uint8Array as an ArrayBuffer of their own. */
  const ownBytes = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
  /** Largest side each texture was capped to by a run, from what the run really did. */
  const capsOf = (images: ReadonlyArray<{ status: string; requestedMax: number; textureIndices: number[] }>): Map<number, number> => {
    const caps = new Map<number, number>();
    for (const im of images) if (im.status === 'resized' && im.requestedMax > 0) for (const t of im.textureIndices) caps.set(t, Math.min(im.requestedMax, caps.get(t) ?? Infinity));
    return caps;
  };

  /**
   * Starts a run from the version on screen (or, for the editor's Apply, the version its session started from). The Original is the source
   * when it is shown: nothing that only the copy contains reaches the run (R17.3). The copy is the source when it is shown: the run keeps
   * what it contains and only does what is not in it yet (R17.6, R17.11).
   */
  /** True when the session accepted the run. */
  function startRun(from: ShownBytes | null, editor: { pivot: boolean } | null = null): boolean {
    let accepted = false;
    if (pageIsStale()) { deps.toast(STALE_PAGE_TEXT); return false; } // the worker files of this page are gone from the server
    try {
      const s = controller.getState();
      const shown = from ?? controller.shownSource();
      if (s.status !== 'ready' || !shown) return false;
      const src = factsOf(shown);
      const p = prepare(src);
      if (!p) return false;
      if (editor ? session.running : !stripActions(stripState()).preview.enabled) return false;
      const tri = src.measurements?.metrics?.triangles;
      // "Create optimized copy" / "Optimize": planned from the live Budgets and the profile (file-size target, triangle limit, largest
      // texture side; the floor limits the size ladder; the Advanced overrides are explicit caps). The editor's Apply applies ONLY the
      // editor's changes (plus the lossless cleanup and the compression the copy already has): no Budgets step runs, so the copy is
      // exactly what the preview showed. Budgets are applied later, when the user presses "Optimize".
      const plan = editor ? null : planOf(src.fileSize, tri && tri.complete ? tri.rendered : null);
      if (!editor && (!plan || plan.attempts.length === 0)) { deps.toast(plan?.reason ?? 'There is nothing to change with the current settings.'); return false; }
      const bounds = src.measurements?.metrics?.bounds ?? null;
      const roots = defaultSceneRoots(p.json);
      const wanted = options.placement ? anchorPlacement(bounds, options.placement.anchor, options.placement.move, options.placement.unitFactor) : null;
      if (options.placement && (editor ? editor.pivot : plan!.attempts.some((a) => a.steps.placement)) && (!wanted || !roots)) { deps.toast('The placement fix needs exact model bounds and a default scene, which this file does not give. Switch the placement fix off.'); return false; }
      const intent: RunIntent = {
        perTexture: new Map(),
        ...(options.perMesh && options.perMesh.size > 0 ? { perMesh: options.perMesh } : {}),
        ...(options.uv && options.uv.size > 0 ? { uv: options.uv } : {}),
        ...(options.placement && (!editor || editor.pivot) ? { placement: options.placement } : {}),
        compression: editor ? (shown.kind === 'copy' && copyRecord ? copyRecord.appliedOps.compression : 'none') : options.compression,
      };
      const inputs = runInputsFor(shown, copyRecord, intent, bounds);
      // Flipped faces are turned once, by "Create optimized copy" / "Optimize"; the editor's Apply only applies the edits.
      const request = { ...inputs, orientFaces: !editor && inputs.orientFaces === true, origin: editor ? 'editor' as const : 'optimize' as const };
      const candidates = editor
        ? [{ label: 'Your edits', maxSide: null, perTexture: new Map<number, number>(), steps: { cleanup: options.dedup || options.prune, encode: false, placement: request.placement !== null, simplify: request.perMesh.size > 0, compression: request.compression } }]
        : plan!.attempts;
      const fix = request.placement;
      downloadStarted = false;
      pendingFocus = 'start';
      const floor = editor ? 'keep' : resize.status === 'ok' ? plan!.floor : 'keep';
      // The profile's image types, without WebP when this browser cannot really produce it (the probe said so).
      const allowed = profileOfDestination(currentDestination()).allowedImageTypes.filter((t) => t !== 'image/webp' || (resize.status === 'ok' && resize.webp === true));
      undoCandidate = { record: copyRecord, result: session.currentResult() };
      runRequest = request;
      runVariant = request.source === 'copy' ? 'optimized' : 'original';
      runBaseline = request.source === 'copy' ? { bytes: request.bytes, fileBytes: request.bytes.byteLength, fileName: s.fileName, measurements: src.measurements } : null;
      const started = session.start({ fileName: s.fileName, bytes: request.bytes, originalFileBytes: src.fileSize, dedup: options.dedup, prune: options.prune, rows: p.rows, perTexture: new Map(), imageBytes: p.imageBytes, estimates: p.estimates, encode: { json: p.json, allowed }, ...(fix && roots ? { placement: { factor: fix.factor, offset: fix.offset, roots, anchor: fix.anchor, move: fix.move } } : {}), simplify: { maxDeviationMm: options.maxDeviationMm ?? 1, budget: editor ? null : keyContext().budgets.maxTriangles, ...(request.perMesh.size > 0 ? { perMesh: request.perMesh } : {}), largestMeshTriangles: largestMeshTriangles(p.json) }, ...(request.orientFaces && !editor ? { orientFaces: true } : {}), ...(request.uv.size > 0 && uvOps.length > 0 ? { uvEdits: uvOps } : {}), plan: { targetBytes: editor ? null : plan!.targetBytes, candidates, floor, originalMeetsAll: editor ? false : plan!.originalMeetsAll } });
      lastRunUv = options.uv;
      accepted = started.started;
      if (started.started) {
        // What the editor chose belongs to this run only: the copy now holds it (R17.12), so no later run sends it again.
        if (pendingEdit) { const { perMesh: _m, uv: _u, placement: _p, ...rest } = options; options = { ...rest, ...(pendingEdit.placement ? { placement: pendingEdit.placement } : {}) }; uvOps = []; }
        copyKey = optionsKey(options, keyContext());
      }
    } finally {
      if (pendingEdit) { const { perMesh: _m, uv: _u, placement: _p, ...rest } = options; options = { ...rest, ...(pendingEdit.placement ? { placement: pendingEdit.placement } : {}) }; uvOps = []; pendingEdit = null; }
      render();
    }
    return accepted;
  }

  const callbacks: OptimizeStripCallbacks = {
    onCleanup: (preset: Exclude<CleanupPreset, 'custom'>) => setOptions({ ...options, ...applyCleanupPreset(preset) }),
    onOptions: (o) => setOptions({ ...options, dedup: o.dedup, prune: o.prune }),
    onEncode: (encode: boolean) => setOptions({ ...options, encode }),
    onMaxDeviation: (mm: number) => setOptions({ ...options, maxDeviationMm: Math.min(10, Math.max(0.1, Math.round(mm * 100) / 100)) }),
    onCompression: (compression) => setOptions({ ...options, compression }),
    onBudgetFloor: (floor: ResizePreset) => { floorTouched = true; floorLoweredFrom = undefined; setOptions({ ...options, floor }); },
    onPlacement: (choice) => { setOptions(withChoice(options, choice)); edit.pivotRefresh(); },
    onRevealPivot: () => { void revealPivot(); },
    onRevealPlacement: () => revealPlacement(),
    onEditBudgets: () => { const d = document.getElementById('budgets-dialog') as HTMLDialogElement | null; if (d && !d.open) d.showModal(); },
    onAdvancedToggle: (open) => { advancedOpen = open; render(); },
    onMax: (textureIndex, raw) => {
      inputs.set(textureIndex, raw);
      const { value, error } = parseMax(raw);
      if (error) errors.set(textureIndex, error); else errors.delete(textureIndex);
      const overrides = new Map(options.overrides);
      if (value !== null && !error) overrides.set(textureIndex, value); else overrides.delete(textureIndex);
      options = { ...options, overrides };
      downloadStarted = false;
      // Update just the field and the Preview button, so typing is never interrupted by a re-render. The full render
      // follows on commit (blur or Enter).
      body.querySelector<HTMLInputElement>(`#opt-max-${textureIndex}`)?.setAttribute('aria-invalid', String(Boolean(error)));
      const { preview } = stripActions(stripState());
      const button = body.querySelector<HTMLButtonElement>('#opt-preview');
      if (button) { button.disabled = !preview.enabled; if (preview.why && !preview.enabled) button.title = preview.why; else button.removeAttribute('title'); }
    },
    onPreview: () => {
      // "Create optimized copy" from the Original replaces the copy: when that copy holds hand edits, the user confirms first.
      const ops = copyRecord?.appliedOps;
      const hand = ops ? [ops.uvMatrices.size > 0 ? `UV mapping on ${ops.uvMatrices.size} part${ops.uvMatrices.size === 1 ? '' : 's'}` : null, ops.manual?.meshes.size ? `hand reduction on ${ops.manual.meshes.size} part${ops.manual.meshes.size === 1 ? '' : 's'}` : null, ops.manual?.pivot ? 'the pivot' : null].filter(Boolean) : [];
      if (controller.getVariant() === 'original' && hand.length > 0 && typeof window.confirm === 'function'
        && !window.confirm(`Create a new optimized copy from the Original?\n\nThe current copy has edits you made by hand (${hand.join(', ')}). They are not in the new copy. You can bring the current copy back with "Undo last change".`)) return;
      startRun(null);
    },
    onCancel: () => { pendingFocus = 'cancel'; void edit.discard(); session.cancel(); render(); },
    onEditDetail: () => { void edit.enter(); },
    onClearEdited: () => { const { perMesh: _gone, uv: _uv, ...rest } = options; uvOps = []; setOptions(rest); },
    onUndo: () => undoLast(),
    onDiscard: () => { pendingFocus = 'discard'; undo = null; copyRecord = null; copyKey = null; downloadStarted = false; session.discard(); render(); },
    onVariant: (variant: PreviewVariant) => { downloadStarted = false; controller.setVariant(variant); deps.onVariantChange(); render(); },
    onDownload: () => {
      // Re-checked here so no path can bypass the model: staleness and the gate, then the session checks again.
      const state = stripState();
      const current = session.currentResult();
      if (!current || !(current.verification.gate.allowed && current.verification.outputValid)) {
        deps.toast('This copy failed verification and cannot be downloaded.');
        return;
      }
      const { download } = stripActions(state);
      if (!download.enabled) {
        deps.toast(download.why ?? 'This copy cannot be downloaded right now.');
        return;
      }
      const link = session.createDownload();
      if (!link) return;
      const a = document.createElement('a');
      a.href = link.url;
      a.download = link.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => session.revokeUrl(link.url), 10_000);
      downloadStarted = true;
      // The browser decides where (and whether) the file is saved; only the start of the download is known here.
      deps.toast(`Download started: ${link.fileName}. The copy was made in this browser and was not uploaded.`);
      render();
    },
  };

  // Commit (blur or Enter) of a size field re-renders so the estimate and notes follow the value.
  body.addEventListener('change', (event) => { const id = (event.target as HTMLElement).id ?? ''; if (id.startsWith('opt-max-')) render(); });

  let lastStatus = session.getState().status;
  session.subscribe((state) => {
    if (state.status !== lastStatus) {
      if (state.status === 'running') downloadStarted = false;
      if (state.status === 'done') {
        pendingFocus = 'finish';
        // A verified copy is shown at once, from the same camera; a rejected one is not put on screen.
        const v = state.result.verification;
        if (v.gate.allowed && v.outputValid && v.previewAttached) {
          // The verified run replaces the record, the attached copy and the shown version in one step (R17.9).
          const attachedCopy = controller.getOptimized();
          if (runRequest) {
            if (undoCandidate && !undoing) undo = undoCandidate;
            undoCandidate = null;
            const request: RunRequest = { ...runRequest, perTexture: capsOf(state.result.images) };
            copyRecord = replaceAfterVerified(copyRecord, { request, report: state.result.report, output: { bytes: attachedCopy?.buffer ?? ownBytes(state.result.output), fileBytes: state.result.report.compression ? ownBytes(state.result.output) : null, verification: v } }, true);
          }
          controller.setVariant('optimized');
          if (runRequest?.placement) deps.reframe?.();
          endEditorRun(true);
        } else { restoreCopy(); endEditorRun(false, failureReason(v)); } // a rejected run never replaces the last valid copy (R17.10)
      } else if (lastStatus === 'running' && pendingFocus === null) pendingFocus = state.status === 'cancelled' ? 'cancel' : 'finish';
      if (state.status === 'failed') endEditorRun(false, state.message);
      else if (state.status === 'refused') endEditorRun(false, state.reason);
      else if (state.status === 'unchanged' || state.status === 'cancelled') endEditorRun(false, state.status === 'cancelled' ? 'the run was cancelled' : 'nothing changed');
      lastStatus = state.status;
    }
    deps.onVariantChange();
    render();
  });
  controller.subscribe((s) => {
    if (s.status === 'loading') { edit.reset(); syncEditTab(); copyRecord = null; runRequest = null; runBaseline = null; editSource = null; pendingEdit = null; lastRunUv = undefined; inputs = new Map(); errors = new Map(); prepared = null; cachedEstimate = null; copyKey = null; downloadStarted = false; copyBreakdown = null; const { placement: _gone, perMesh: _edits, uv: _uv, ...rest } = options; uvOps = []; options = { ...rest, overrides: new Map() }; }
    if (s.status === 'ready') void probeResize();
    render();
  });
  // The analysis starting again (or failing) ends Edit mode: its numbers belong to the analysis that is gone.
  analysis.subscribe((a) => { if (a.status !== 'done' && edit.isOpen()) void edit.discard(); render(); });
  // A profile change moves the lowest allowed resolution to that profile's default, unless the user chose one.
  subscribeDestination((d) => { if (!floorTouched) { floorLoweredFrom = undefined; options = { ...options, floor: profileOfDestination(d).floorDefault }; syncFloor(); } downloadStarted = false; render(); });
  controller.subscribePreview(() => render());
  render();

  if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
    (window as unknown as { __optimizeDebug: unknown }).__optimizeDebug = {
      state: () => session.getState().status,
      liveWorkers: () => liveWorkers,
      editPhase: () => edit.view().phase,
      previewResults: () => previewResults,
      resizeJobs: () => resizeJobs,
      encodeJobs: () => encodeJobs,
      liveUrls: () => session.stats.liveUrls,
      resource: () => session.stats.liveResources,
      resize: () => resize.status,
      /** Runs the download path directly (as a script could), bypassing the disabled button, to prove the session refuses. */
      forceDownload: () => callbacks.onDownload(),
      urlsCreated: () => session.stats.liveUrls,
      /** The measured comparison rows of the current copy (id and shown values), for checking the strip against them. */
      comparison: () => session.currentResult()?.verification.comparison.rows.map((r) => ({ id: r.id, original: r.shown.original, optimized: r.shown.optimized })) ?? null,
      /** The semantic checks of the current copy (names, hierarchy, materials, geometry...), as id and status. */
      semantics: () => session.currentResult()?.verification.semantics?.checks.map((c) => ({ id: c.id, status: c.status })) ?? null,
      /** What the session says about the images of the last run (kept reasons, sizes). */
      images: () => { const st = session.getState(); return st.status === 'done' ? st.result.images : st.status === 'unchanged' ? st.images : null; },
    };
  }
  /**
   * Shows the resize settings: scrolls the strip into view, always opens Advanced (where the lowest-resolution select
   * lives), and focuses that select (or the status when it is disabled).
   */
  function revealResize(): void {
    strip.scrollIntoView({ block: 'nearest' });
    advancedOpen = true; // the floor select lives in Advanced, which is closed until opened
    pendingFocus = 'resize-options';
    render();
  }

  /** The Edit tab's tool row: Pivot is its own tool; Reduce triangles and UV mapping switch the view mode they need. */
  function editTool(t: 'triangles' | 'uv' | 'pivot'): void {
    if (t === 'pivot') { dock.setTool('pivot', edit.view()); edit.pivotShow(true); pushPivot(); return; }
    edit.pivotShow(false);
    const want = t === 'uv' ? 'uv' : 'wireframe';
    if (modeNow() === want) dock.setTool(null, edit.view()); else deps.showViewMode?.(want);
  }

  /** Opens the editor if needed and shows the Pivot tool with its group open (the floor hint's button; it never applies anything). */
  async function revealPivot(): Promise<void> {
    if (!edit.isOpen()) await edit.enter();
    editTool('pivot');
    const group = document.getElementById('pivot-details') as HTMLDetailsElement | null;
    if (!group) return;
    group.open = true;
    group.querySelector<HTMLElement>('summary')?.focus();
  }

  /** Opens Advanced and focuses the placement control (the first one that applies). */
  function revealPlacement(): void {
    strip.scrollIntoView({ block: 'nearest' });
    advancedOpen = true;
    pendingFocus = 'placement-options';
    render();
  }

  /** The verified copy the session holds (its bytes and measurements), or null when there is none or it failed verification. */
  function currentCopy(): CurrentCopy | null {
    const r = session.currentResult();
    return r && r.verification.gate.allowed && r.verification.outputValid ? { measurements: r.verification.measurements ?? null, output: r.output } : null;
  }

  /** The verified copy for the JSON report: its size, proof of preservation and "What was done" lines; null when none or the options changed since. */
  function copyForReport(): ReportCopy | null {
    const r = session.currentResult();
    if (!currentCopy() || !r) return null;
    const state = stripState();
    const original = controller.getState();
    const shown = deriveStripModel(state).result;
    if (!shown || shown.proof.length === 0) return null;
    return {
      fileName: r.fileName, bytes: r.output.byteLength, originalBytes: original.status === 'ready' ? original.fileSize : null,
      verdict: state.verdicts?.copy?.status ?? null,
      ...(state.verdicts?.copy ? { result: reportResultFor(state.verdicts.copy, destinationLabel(currentDestination()), 'Verified copy', r.verification.measurements?.validator ?? null) } : {}),
      proof: shown.proof.map((p) => ({ id: p.id, status: p.status })),
      changes: shown.explain,
    };
  }

  /** The view mode changed: the editor shows that mode's section and keeps every unapplied change. */
  function setViewMode(mode: ViewMode): void {
    shownMode = mode;
    edit.pivotShow(false); // a view mode replaces the Pivot tool
    edit.setMode(mode);
    if (dock.isOpen()) { dock.setViewMode(mode, edit.view()); pushUv(); }
    render();
  }

  /** The Pivot button of the view-mode bar: opens the editor if needed and shows the Pivot tool (the floor hint, tests). */
  function showPivot(): void { void revealPivot(); }
  /** The Pivot view was selected in the bar: an open editor shows its Pivot section; a closed one stays closed. */
  function pivotTool(): void { if (edit.isOpen()) editTool('pivot'); }
  return { session, render, revealResize, showPivot, pivotTool, currentCopy, copyForReport, setViewMode, previewForInspector, subscribePreviewNumbers };
}
