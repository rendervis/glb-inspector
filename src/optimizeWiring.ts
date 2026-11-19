// Connects the "Optimize a copy" strip to the controller, the analysis of the original, the optimize session and the
// download. All decisions live in the modules it calls; this file only gathers state and forwards events.
import { resolveBuffers } from './analysis/accessors';
import { imageBytes } from './analysis/images';
import { startWorkerAnalysis } from './analysis/workerRunner';
import { readSourceModel } from './analysis/source';
import type { Measurements } from './analysis/types';
import type { AnalysisSession } from './analysisSession';
import type { InspectorController, PreviewVariant } from './controller';
import { parseGlbContainer } from './glb';
import { digestBytes } from './optimize/digest';
import { estimateOptimized, type EstimateInput, type EstimateTexture } from './optimize/estimate';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest, WorkerPort } from './optimize/protocol';
import { compareInWorker, resizeCapabilityProblem, workerRunner } from './optimize/runner';
import { OptimizeSession, type OptimizeStartInput } from './optimize/session';
import { hasVariants, parseBudgetMiB, planBudgetCandidates, sizeBreakdown, sizeBreakdownOf, type SizeBreakdown } from './optimize/reduce';
import { applyCleanupPreset, DEFAULT_STRIP_OPTIONS, optionsKey, parseMax, perTextureMax, type CleanupPreset, type ResizePreset, type StripOptions } from './optimize/stripOptions';
import { listTextureRows, type TextureRow } from './optimize/textureUsage';
import { createVerifier, type VerifyResult } from './optimize/verify';
import { preflightContainer } from './safety/preflight';
import { byId } from './ui/dom';
import { renderOptimizeStrip, type OptimizeStripCallbacks } from './ui/optimizeStrip';
import { copyOnScreen, deriveStripModel, focusAfter, stripActions, type FocusEvent, type StripState } from './ui/optimizeStripModel';

interface Prepared { buffer: ArrayBuffer; rows: TextureRow[]; imageBytes(i: number): Uint8Array | null; estimates: OptimizeStartInput['estimates']; breakdown: SizeBreakdown; variants: boolean }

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

export function setupOptimize(deps: { controller: InspectorController; analysis: AnalysisSession; toast(text: string): void; onVariantChange(): void; /** True when a 3D view is really drawing (WebGL up, context not lost). */ previewRendering?: () => boolean }) {
  const { controller, analysis } = deps;
  const strip = byId('optimize-strip');
  const body = byId('strip-body');
  const variantLabel = byId('variant-label');
  strip.hidden = false;

  // A runner that counts live workers, so the browser checks can prove none is left behind.
  let liveWorkers = 0;
  let resizeJobs = 0; // resize requests ever sent (debug hook: proves that nothing was resized when it should not be)
  const counted = <Q, R>(make: () => WorkerPort<Q, R>): WorkerPort<Q, R> => {
    const port = make();
    liveWorkers++;
    let ended = false;
    return { ...port, terminate: () => { if (!ended) { ended = true; liveWorkers--; } port.terminate(); } };
  };
  const runner: OptimizeRunner = {
    resizeWorker: () => {
      const port = counted<ResizeRequest, ResizeReply>(() => workerRunner.resizeWorker());
      return { ...port, post: (m, transfer) => { if (m.type === 'resize') resizeJobs++; port.post(m, transfer); } };
    },
    transformWorker: () => counted<TransformRequest, TransformReply>(() => workerRunner.transformWorker()),
  };

  const session = new OptimizeSession<VerifyResult>({
    runner,
    urls: { create: (blob) => URL.createObjectURL(blob), revoke: (url) => URL.revokeObjectURL(url) },
    release: () => controller.clearOptimized(),
    exportAllowed: (v) => v.gate.allowed && v.outputValid,
    verify: createVerifier({
      controller,
      startAnalysis: startWorkerAnalysis,
      compare: (a, b, manifest, signal) => compareInWorker(a, b, manifest, signal, (d) => { liveWorkers += d; }),
      original: () => {
        const s = controller.getState();
        const a = analysis.getState();
        return s.status === 'ready' ? { bytes: s.buffer, fileName: s.fileName, measurements: a.status === 'done' ? a.measurements : null } : null;
      },
    }),
  });
  session.bind(controller);

  let options: StripOptions = DEFAULT_STRIP_OPTIONS;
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
  let budgetRaw = '';
  let budgetError: string | null = null;
  let copyBreakdown: { output: Uint8Array; breakdown: SizeBreakdown | null } | null = null;
  const breakdownOfCopy = (): SizeBreakdown | null => {
    const r = session.currentResult();
    if (!r) return null;
    if (copyBreakdown?.output !== r.output) copyBreakdown = { output: r.output, breakdown: sizeBreakdownOf(r.output) };
    return copyBreakdown.breakdown;
  };

  function prepare(): Prepared | null {
    const s = controller.getState();
    if (s.status !== 'ready') return null;
    if (prepared?.buffer === s.buffer) return prepared;
    const parsed = parseGlbContainer(s.buffer);
    if (!parsed.ok) return null;
    const { json, binChunk } = parsed.container;
    const buffers = resolveBuffers(json, binChunk ? new Uint8Array(s.buffer, binChunk.offset, binChunk.length) : null);
    const images = readSourceModel(json).images;
    const bytesOf = (i: number) => (images[i] ? imageBytes(json, buffers, images[i]!) : null);
    const pre = preflightContainer(s.buffer, parsed.container);
    prepared = { buffer: s.buffer, rows: listTextureRows(json, bytesOf), imageBytes: bytesOf, estimates: { decodedTextureBytes: pre.estimates.decodedTextureBytes, vertices: pre.estimates.vertices, indices: pre.estimates.indices }, breakdown: sizeBreakdown(json, s.buffer.byteLength), variants: hasVariants(json) };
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
    const s = controller.getState();
    const p = prepare();
    if (s.status !== 'ready' || !p) return estimateOptimized({ fileBytes: 0, triangles: null, textures: [], unusedMaterials: [] }, options);
    const a = analysis.getState();
    const measurements = a.status === 'done' ? a.measurements : null;
    if (!cachedEstimate || cachedEstimate.buffer !== s.buffer || cachedEstimate.measurements !== measurements || cachedEstimate.duplicates !== options.dedup) {
      cachedEstimate = { buffer: s.buffer, measurements, duplicates: options.dedup, input: estimateInputFrom({ rows: p.rows, imageBytes: p.imageBytes, fileBytes: s.buffer.byteLength, measurements, duplicates: options.dedup }) };
    }
    return estimateOptimized(cachedEstimate.input, options);
  }

  function stripState(): StripState {
    const p = prepare();
    const a = analysis.getState();
    return {
      availability: availability(), resize, options, rows: p?.rows ?? [], state: session.getState(), variant: controller.getVariant(), copyKey, downloadStarted, estimate: estimate(), advancedOpen, inputs, errors, focus: null, rendering: deps.previewRendering?.() ?? true,
      budgetRaw, budgetError, breakdown: p?.breakdown ?? null, copyBreakdown: breakdownOfCopy(), ghost: ghostFromMeasurements(a.status === 'done' ? a.measurements : null), originalHasVariants: p?.variants ?? false,
    };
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
    variantLabel.textContent = showingCopy ? 'Showing: Optimized copy' : 'Showing: Original';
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
    resize = answer && answer.type === 'probe-result' ? (answer.ok ? { status: 'ok' } : { status: 'unavailable', reason: answer.reason }) : { status: 'unavailable', reason: 'The browser did not answer the image-resizing self-test.' };
    render();
  }

  const setOptions = (next: StripOptions) => { options = next; downloadStarted = false; render(); };

  const callbacks: OptimizeStripCallbacks = {
    onCleanup: (preset: Exclude<CleanupPreset, 'custom'>) => setOptions({ ...options, ...applyCleanupPreset(preset) }),
    onResize: (preset: ResizePreset) => setOptions({ ...options, resize: preset }),
    onOptions: (o) => setOptions({ ...options, dedup: o.dedup, prune: o.prune }),
    onBudgetToggle: (enabled) => {
      const parsed = parseBudgetMiB(budgetRaw);
      budgetError = enabled && budgetRaw.trim() !== '' ? parsed.error : null;
      setOptions({ ...options, budget: { enabled, maxBytes: parsed.bytes, floor: options.budget?.floor ?? 1024 } });
    },
    onBudgetFloor: (floor) => setOptions({ ...options, budget: { enabled: true, maxBytes: options.budget?.maxBytes ?? null, floor } }),
    onBudgetMax: (raw) => {
      budgetRaw = raw;
      const parsed = parseBudgetMiB(raw);
      budgetError = raw.trim() === '' ? null : parsed.error;
      options = { ...options, budget: { enabled: true, maxBytes: parsed.bytes, floor: options.budget?.floor ?? 1024 } };
      downloadStarted = false;
      // Only the field and the Create button change while typing, so the caret is never lost; the rest follows on commit.
      const field = body.querySelector<HTMLInputElement>('#opt-budget-max');
      field?.setAttribute('aria-invalid', String(Boolean(budgetError)));
      const { preview } = stripActions(stripState());
      const button = body.querySelector<HTMLButtonElement>('#opt-preview');
      if (button) { button.disabled = !preview.enabled; if (preview.why && !preview.enabled) button.title = preview.why; else button.removeAttribute('title'); }
    },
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
      const p = prepare();
      const s = controller.getState();
      if (!p || s.status !== 'ready') return;
      if (!stripActions(stripState()).preview.enabled) return;
      const perTexture = resize.status === 'ok' ? perTextureMax(p.rows, options) : new Map<number, number>();
      downloadStarted = false;
      pendingFocus = 'start';
      // Budget mode: cleanup first, then at most three smaller preset resolutions down to the accepted floor, each from the
      // original. Without a working resizer only the cleanup attempt is planned.
      const b = options.budget;
      const plan = b?.enabled && b.maxBytes !== null ? { targetBytes: b.maxBytes, candidates: planBudgetCandidates(p.rows, resize.status === 'ok' ? b.floor : 'keep'), floor: resize.status === 'ok' ? b.floor : 'keep' as const } : undefined;
      const started = session.start({ fileName: s.fileName, bytes: s.buffer, dedup: options.dedup, prune: options.prune, rows: p.rows, perTexture: plan ? new Map() : perTexture, imageBytes: p.imageBytes, estimates: p.estimates, ...(plan ? { plan } : {}) });
      if (started.started) copyKey = optionsKey(options);
      render();
    },
    onCancel: () => { pendingFocus = 'cancel'; session.cancel(); render(); },
    onDiscard: () => { pendingFocus = 'discard'; copyKey = null; downloadStarted = false; session.discard(); render(); },
    onVariant: (variant: PreviewVariant) => { controller.setVariant(variant); deps.onVariantChange(); render(); },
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
  body.addEventListener('change', (event) => { const id = (event.target as HTMLElement).id ?? ''; if (id.startsWith('opt-max-') || id === 'opt-budget-max') render(); });

  let lastStatus = session.getState().status;
  session.subscribe((state) => {
    if (state.status !== lastStatus) {
      if (state.status === 'running') downloadStarted = false;
      if (state.status === 'done') {
        pendingFocus = 'finish';
        // A verified copy is shown at once, from the same camera; a rejected one is not put on screen.
        const v = state.result.verification;
        if (v.gate.allowed && v.outputValid && v.previewAttached) controller.setVariant('optimized');
      } else if (lastStatus === 'running' && pendingFocus === null) pendingFocus = state.status === 'cancelled' ? 'cancel' : 'finish';
      lastStatus = state.status;
    }
    deps.onVariantChange();
    render();
  });
  controller.subscribe((s) => {
    if (s.status === 'loading') { inputs = new Map(); errors = new Map(); prepared = null; cachedEstimate = null; copyKey = null; downloadStarted = false; copyBreakdown = null; options = { ...options, overrides: new Map() }; }
    if (s.status === 'ready') void probeResize();
    render();
  });
  analysis.subscribe(() => render());
  controller.subscribePreview(() => render());
  render();

  if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
    (window as unknown as { __optimizeDebug: unknown }).__optimizeDebug = {
      state: () => session.getState().status,
      liveWorkers: () => liveWorkers,
      resizeJobs: () => resizeJobs,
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
   * Shows the resize settings: scrolls the strip into view, opens Advanced only when the preset dropdown is unavailable
   * (so the per-texture sizes are the way to resize), and focuses the Resize dropdown (or the status when it is disabled).
   */
  function revealResize(): void {
    strip.scrollIntoView({ block: 'nearest' });
    if (deriveStripModel(stripState()).resize.disabled) advancedOpen = true;
    pendingFocus = 'resize-options';
    render();
  }

  return { session, render, revealResize };
}
