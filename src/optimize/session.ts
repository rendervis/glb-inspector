// Orchestrates one optimization: scan -> resize (bounded pool) -> transform -> verify. Knows nothing about the DOM or the
// viewer; workers, timers, verification and object URLs are injected so every path is testable.
//
// Rules this class enforces:
//  - one run at a time (a second start is rejected, never queued);
//  - at most maxConcurrentResizes resize workers, each holding one task;
//  - progress is completed steps / total steps, never a guess;
//  - EVERY ending (done, failed, cancelled, timed out, disposed) terminates all workers and clears the byte meter;
//  - late messages from a finished or cancelled run are ignored (token);
//  - the original bytes are only ever copied, never modified or transferred.
import { realTimers, type Timers } from '../safety/abortable';
import { limitValue } from '../safety/limits';
import { formatViolation, LimitExceededError } from '../safety/violation';
import { BudgetMeter, budgetRefusal, estimateOptimizeMemory, resizeWorkingSet, type MemoryEstimate, type ResizeWorkItem } from './budget';
import type { ImageMime, OptimizeRunner, ResizeReply, ResizedImageMessage, TransformReply, WorkerPort } from './protocol';
import { fitDimensions } from './resample';
import { ResourceScope } from './resources';
import type { ImageUsage, MaterialUse, TextureRow } from './textureUsage';
import { effectiveMaxDimensions, groupImages } from './textureUsage';
import type { TransformReport, UnsupportedItem } from './transform/types';
import { optimizedFileName } from './fileName';
import { digestBytes } from './digest';
import { isNoChange, NOTHING_FOUND_REASON } from './noChange';
import { formatBytes } from '../sizeCheck';
import type { ResizeManifest, ResizeManifestEntry } from './semantics';

export interface ImageOutcome {
  imageIndex: number;
  textureIndices: number[];
  materials: MaterialUse[];
  requestedMax: number;
  status: 'resized' | 'unchanged';
  reason: string | null;
  fromBytes: number;
  toBytes: number | null;
  fromSize: [number, number] | null;
  toSize: [number, number] | null;
}

export type OptimizeStep = 'scanning' | 'resizing' | 'transforming' | 'verifying';

/** One setting the file-size budget mode tries. `perTexture` is the Max_Dimension per texture; empty = no resizing. */
export interface BudgetCandidate { label: string; maxSide: number | null; perTexture: ReadonlyMap<number, number> }
/** Candidates are tried in order, each from the original file, until one verified copy meets `targetBytes`. */
export interface BudgetPlan {
  targetBytes: number | null;
  candidates: readonly BudgetCandidate[];
  /** The lowest texture resolution the user allows ('keep' or absent = resizing is not allowed). Used only to word reasons. */
  floor?: number | 'keep';
}
export type AttemptOutcome = 'verified' | 'rejected' | 'no-change' | 'skipped' | 'failed';
export interface AttemptRecord {
  index: number;
  label: string;
  maxSide: number | null;
  outcome: AttemptOutcome;
  /** Measured size of this candidate's copy, when one was written. */
  outputBytes: number | null;
  metTarget: boolean;
  smallerThanOriginal: boolean;
  resizedImages: number;
  reason: string | null;
}
export interface BudgetOutcome {
  targetBytes: number | null;
  originalBytes: number;
  /** True when the chosen copy (or, with none, the original) is at or below the target. */
  met: boolean;
  attempts: AttemptRecord[];
  /** Index of the attempt whose copy was kept, or null when no verified copy was smaller than the original. */
  chosen: number | null;
}

export interface OptimizeResult<V> {
  fileName: string;
  output: Uint8Array;
  report: TransformReport;
  images: ImageOutcome[];
  verification: V;
  /** Present in file-size budget mode: what was tried, and whether the target was met. */
  budget?: BudgetOutcome;
}

export type OptimizeState<V> =
  | { status: 'idle' }
  /** Refused before or during the run. A previous copy that was not replaced is kept, with its controls. */
  | { status: 'refused'; reason: string; items: UnsupportedItem[]; kept: OptimizeResult<V> | null }
  /** Every selected change was safely skipped (for example the texture is already small enough): no copy was written. */
  | { status: 'unchanged'; images: ImageOutcome[]; kept: OptimizeResult<V> | null; /** Extra plain-language reasons (cleanup found nothing). */ reasons?: string[]; budget?: BudgetOutcome }
  | { status: 'running'; step: OptimizeStep; completedSteps: number; totalSteps: number; fraction: number; imagesDone: number; imagesTotal: number; images: ImageOutcome[]; /** Budget mode: the candidate being tried (1-based) and how many there can be at most. */ attempt?: number; attemptsTotal?: number }
  | { status: 'done'; result: OptimizeResult<V> }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }
  | { status: 'timed-out'; deadlineMs: number };

export interface OptimizeStartInput {
  fileName: string;
  /** The original bytes. Only copied from, never modified or transferred. */
  bytes: ArrayBuffer;
  dedup: boolean;
  prune: boolean;
  rows: readonly TextureRow[];
  /** Max_Dimension per texture index; absent = leave that texture unchanged. */
  perTexture: ReadonlyMap<number, number>;
  /** Encoded bytes of an image (a view, not a copy), or null. */
  imageBytes(imageIndex: number): Uint8Array | null;
  estimates: { decodedTextureBytes: number | null; vertices: number | null; indices: number | null };
  /** File-size budget mode. Absent: one run with `perTexture`. */
  plan?: BudgetPlan;
}

type Job = { usage: ImageUsage; max: number; id: number; work: ResizeWorkItem };
interface CandidatePlan { jobs: Job[]; outcomes: ImageOutcome[] }
interface Progress { done: number; images: ImageOutcome[]; attempt: number; imagesTotal: number }

/** Which images one candidate resizes, and which it leaves unchanged with the reason. Pure; allocates nothing large. */
function planCandidate(rows: readonly TextureRow[], perTexture: ReadonlyMap<number, number>, nextId: () => number): CandidatePlan {
  const effective = effectiveMaxDimensions(rows, perTexture);
  const outcomes: ImageOutcome[] = [];
  const jobs: Job[] = [];
  for (const usage of groupImages(rows)) {
    const max = effective.get(usage.imageIndex);
    if (max === undefined) continue;
    const base = { imageIndex: usage.imageIndex, textureIndices: usage.textureIndices, materials: usage.materials, requestedMax: max, fromBytes: usage.byteLength, fromSize: usage.width && usage.height ? ([usage.width, usage.height] as [number, number]) : null };
    const blocker = rows.filter((r) => r.imageIndex === usage.imageIndex).find((r) => !r.resizable);
    if (blocker) { outcomes.push({ ...base, status: 'unchanged', reason: blocker.reason, toBytes: null, toSize: null }); continue; }
    const fit = fitDimensions(usage.width!, usage.height!, max);
    if (!fit.changed) { outcomes.push({ ...base, status: 'unchanged', reason: `Already ${usage.width} x ${usage.height}, at or below ${max}; images are never enlarged.`, toBytes: null, toSize: null }); continue; }
    jobs.push({ usage, max, id: nextId(), work: { width: usage.width!, height: usage.height!, targetWidth: fit.width, targetHeight: fit.height, encodedBytes: usage.byteLength } });
  }
  return { jobs, outcomes };
}

export interface ObjectUrls {
  create(blob: Blob): string;
  revoke(url: string): void;
}

export interface SessionDeps<V> {
  runner: OptimizeRunner;
  /** Validate and compare the output (re-inspection). Receives an abort signal that fires on cancel or timeout. */
  verify(output: Uint8Array, report: TransformReport, signal: AbortSignal, manifest: ResizeManifest): Promise<V>;
  /** Export policy, enforced HERE (not only by a disabled button): may this verified result be downloaded? */
  exportAllowed(verification: V): boolean;
  timers?: Timers;
  urls?: ObjectUrls;
  /** Called when the optimized copy must go away: any ending other than success, a discard, and dispose. */
  release?(): void;
  /** Overrides for tests; the defaults are the hard limits. */
  limits?: { runDeadlineMs?: number; taskDeadlineMs?: number; concurrency?: number; memoryBytes?: number };
}

type Listener<V> = (state: OptimizeState<V>) => void;
class RunEnded extends Error {}

export class OptimizeSession<V> {
  private state: OptimizeState<V> = { status: 'idle' };
  private token = 0;
  private scope = new ResourceScope();
  private meter = new BudgetMeter();
  private abort: AbortController | null = null;
  private runTimer: unknown = null;
  private readonly listeners = new Set<Listener<V>>();
  private readonly timers: Timers;
  private readonly liveUrls = new Set<string>();
  private inFlight = 0;
  private maxInFlight = 0;

  constructor(private readonly deps: SessionDeps<V>) {
    this.timers = deps.timers ?? realTimers;
  }

  getState(): OptimizeState<V> {
    return this.state;
  }

  subscribe(listener: Listener<V>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** For tests and diagnostics. */
  get stats(): { maxResizesInFlight: number; liveResources: number; liveUrls: number; meterBytes: number } {
    return { maxResizesInFlight: this.maxInFlight, liveResources: this.scope.liveCount, liveUrls: this.liveUrls.size, meterBytes: this.meter.total };
  }

  get running(): boolean {
    return this.state.status === 'running';
  }

  start(input: OptimizeStartInput): { started: true } | { started: false; reason: string } {
    if (this.running) return { started: false, reason: 'An optimization is already running. Cancel it first.' };
    // Planning allocates nothing and never touches a previous copy: a refusal keeps it, with its controls.
    const limits = this.deps.limits ?? {};
    const multi = input.plan !== undefined;
    const candidates: readonly BudgetCandidate[] = input.plan ? input.plan.candidates : [{ label: 'Selected options', maxSide: null, perTexture: input.perTexture }];
    if (candidates.length === 0) return this.refuse('Nothing to try: the file-size budget has no candidate settings.');

    // ---- plan every candidate (no allocation proportional to the file) ----------------------------------------------------
    let nextId = 1;
    const plans = candidates.map((c) => planCandidate(input.rows, c.perTexture, () => nextId++));
    const first = plans[0]!;
    const anyJobs = plans.some((p) => p.jobs.length > 0);
    if (!input.dedup && !input.prune && !anyJobs && plans.some((p) => p.outcomes.length > 0)) {
      // Every requested resize is a safe no-op: say so with the reasons. No file is written and no worker started.
      const outcomes = plans.flatMap((p) => p.outcomes).filter((o, i, all) => all.findIndex((x) => x.imageIndex === o.imageIndex) === i);
      this.set({ status: 'unchanged', images: outcomes.sort((a, b) => a.imageIndex - b.imageIndex), kept: this.currentResult() });
      return { started: false, reason: 'No changes made.' };
    }
    const target = input.plan?.targetBytes ?? null;
    const originalBytes = input.bytes.byteLength;
    const originalMeets = multi && target !== null && originalBytes <= target;
    if (multi && !input.dedup && !input.prune && originalMeets) {
      // Cleanup is off, so nothing lossless can be tried, and the original already meets the target: never trade resolution
      // for nothing. No worker is started.
      this.set(this.originalKept(candidates, [{ index: 0, label: candidates[0]!.label, maxSide: candidates[0]!.maxSide, outcome: 'skipped', outputBytes: null, metTarget: false, smallerThanOriginal: false, resizedImages: 0, reason: 'Cleanup is switched off, so this attempt has nothing to do.' }], originalBytes, target!, ['Cleanup is switched off, so nothing was changed.'], [], this.currentResult()));
      return { started: false, reason: 'Original already meets the target.' };
    }
    if (!input.dedup && !input.prune && !anyJobs) {
      if (multi) {
        const floor = input.plan!.floor;
        return this.refuse(typeof floor === 'number'
          ? `Nothing to do: both cleanup switches are off and no texture is larger than the lowest allowed resolution (${floor} px), so there is nothing to resize.`
          : 'Nothing to do: both cleanup switches are off and the budget allows no resizing (lowest allowed resolution: do not resize textures). Switch a cleanup option on in Advanced, or allow a lower resolution.');
      }
      return this.refuse('Nothing to do: choose a cleanup option, or set a smaller maximum size for at least one texture.');
    }
    // Memory: candidates run one after another, so the worst single candidate counts, plus (with several candidates) the
    // best verified copy kept between attempts, which is never larger than the original.
    let worst: MemoryEstimate | null = null;
    for (const p of plans) {
      const e = estimateOptimizeMemory({ fileBytes: input.bytes.byteLength, ...input.estimates, resizes: p.jobs.map((j) => j.work) });
      if (!e.ok) return this.refuse(e.reason);
      if (!worst || e.estimate.total > worst.total) worst = e.estimate;
    }
    const estimate: MemoryEstimate = { ...worst!, total: worst!.total + (multi ? input.bytes.byteLength : 0) };
    const refusal = limits.memoryBytes !== undefined ? (estimate.total > limits.memoryBytes ? `Estimated working memory ${estimate.total} exceeds the limit of ${limits.memoryBytes}.` : null) : budgetRefusal(estimate);
    if (refusal) return this.refuse(refusal);

    // ---- go ---------------------------------------------------------------------------------------------------------------------
    // The run is accepted: the previous copy (and its preview, which may be on screen) is released NOW, before anything
    // new is allocated, so two copies never coexist and the memory estimate above stays true.
    this.releasePrevious();
    const token = ++this.token;
    this.scope = new ResourceScope();
    this.meter = new BudgetMeter(limits.memoryBytes);
    this.abort = new AbortController();
    this.inFlight = 0;
    this.maxInFlight = 0;
    // One scan, then per candidate: its resizes, the transform and the verification. A run that stops at an early
    // candidate simply finishes; the total is the most work the run can do, never a guess about it.
    const totalSteps = 1 + plans.reduce((n, p) => n + p.jobs.length + 2, 0);
    const progress: Progress = { done: 0, images: [...first.outcomes], attempt: 1, imagesTotal: first.jobs.length + first.outcomes.length };
    const set = (step: OptimizeStep) => this.set({
      status: 'running', step, completedSteps: progress.done, totalSteps, fraction: Math.min(1, progress.done / totalSteps), imagesDone: progress.images.length, imagesTotal: progress.imagesTotal, images: [...progress.images],
      ...(multi ? { attempt: progress.attempt, attemptsTotal: plans.length } : {}),
    });
    set('scanning');
    // ONE deadline for the whole workflow, however many candidates it tries (it is not multiplied per attempt).
    const runDeadline = limits.runDeadlineMs ?? limitValue('optimizeDeadlineMs');
    this.runTimer = this.timers.set(() => {
      if (token !== this.token) return;
      this.end(token, { status: 'timed-out', deadlineMs: runDeadline });
    }, runDeadline);
    void this.execute(token, input, plans, candidates, progress, set, multi).catch((error: unknown) => {
      if (token !== this.token || error instanceof RunEnded) return;
      const message = error instanceof LimitExceededError ? `Stopped: ${formatViolation(error.violation)}` : error instanceof Error ? error.message : String(error);
      this.end(token, { status: 'failed', message });
    });
    return { started: true };
  }
  /** The "original is the best version" state of the budget mode (nothing is written, nothing can be downloaded). */
  private originalKept(candidates: readonly BudgetCandidate[], attempts: AttemptRecord[], originalBytes: number, target: number, reasons: string[], images: ImageOutcome[], kept: OptimizeResult<V> | null): OptimizeState<V> {
    void candidates;
    const met = originalBytes <= target;
    const head = met
      ? `Original already meets the target (${formatBytes(target)}). Nothing was resized, so no texture detail was lost.`
      : 'No verified copy was smaller than the original, so the original is kept as the best version.';
    return { status: 'unchanged', images: [...images].sort((a, b) => a.imageIndex - b.imageIndex), kept, reasons: [head, ...reasons], budget: { targetBytes: target, attempts, chosen: null, met, originalBytes } };
  }

  /** The result whose controls are on screen: a finished run, or one kept through a refusal or a no-change outcome. */
  currentResult(): OptimizeResult<V> | null {
    const s = this.state;
    return s.status === 'done' ? s.result : s.status === 'refused' || s.status === 'unchanged' ? s.kept : null;
  }

  private releasePrevious(): void {
    const had = this.currentResult() !== null;
    this.discardResult();
    if (had) this.deps.release?.();
  }

  cancel(): void {
    if (!this.running) return;
    this.end(this.token, { status: 'cancelled' });
  }

  /** Forget the result and any download URLs (the result bytes are released for garbage collection). */
  discard(): void {
    if (this.running) this.cancel();
    this.discardResult();
    this.deps.release?.();
    if (this.state.status !== 'idle') this.set({ status: 'idle' });
  }

  dispose(): void {
    this.token++;
    this.releaseRun();
    this.discardResult();
    this.deps.release?.();
    this.state = { status: 'idle' };
    this.listeners.clear();
  }

  /** Follow the controller: any new model cancels a running optimization and releases the optimized copy. */
  bind(source: { subscribe(listener: (state: { status: string }) => void): () => void }): () => void {
    return source.subscribe((state) => { if (state.status === 'loading') this.discard(); });
  }

  /** A download link for the finished copy. The URL is revoked on discard, on a new run and on dispose. */
  createDownload(): { url: string; fileName: string } | null {
    const result = this.currentResult();
    if (!result || !this.deps.urls) return null;
    // Enforced here: a copy that failed verification never gets a download URL, whatever the UI shows.
    if (!this.deps.exportAllowed(result.verification)) return null;
    const { output, fileName } = result;
    const url = this.deps.urls.create(new Blob([output as BlobPart], { type: 'model/gltf-binary' }));
    this.liveUrls.add(url);
    return { url, fileName };
  }

  revokeUrl(url: string): void {
    if (this.liveUrls.delete(url)) this.deps.urls?.revoke(url);
  }

  // ---- internals ------------------------------------------------------------------------------------------------------------

  private refuse(reason: string, items: UnsupportedItem[] = []) {
    this.set({ status: 'refused', reason, items, kept: this.currentResult() });
    return { started: false as const, reason };
  }

  private discardResult(): void {
    for (const url of [...this.liveUrls]) this.revokeUrl(url);
  }

  private set(state: OptimizeState<V>): void {
    this.state = state;
    for (const l of [...this.listeners]) l(state);
  }

  /** The one place a run ends other than success: stop everything, release everything, publish the state. */
  private end(token: number, state: OptimizeState<V>): void {
    if (token !== this.token) return;
    this.token++; // later messages from this run are ignored
    this.abort?.abort();
    this.releaseRun();
    this.deps.release?.(); // the preview may already have been attached by the verify step
    this.set(state);
  }

  private releaseRun(): void {
    if (this.runTimer !== null) this.timers.clear(this.runTimer);
    this.runTimer = null;
    this.scope.releaseAll();
    this.meter.clear();
    this.abort = null;
    this.inFlight = 0;
  }

  private alive(token: number): void {
    if (token !== this.token) throw new RunEnded();
  }

  /** Ends a run that finished normally (not cancelled or failed): stop timers and workers, clear the meter, publish. */
  private settle(state: OptimizeState<V>): void {
    this.token++; // this run is over; nothing more may arrive for it
    if (this.runTimer !== null) this.timers.clear(this.runTimer);
    this.runTimer = null;
    this.scope.releaseAll();
    this.meter.clear();
    this.abort = null;
    this.set(state);
  }

  private async execute(token: number, input: OptimizeStartInput, plans: CandidatePlan[], candidates: readonly BudgetCandidate[], progress: Progress, set: (s: OptimizeStep) => void, multi: boolean): Promise<void> {
    const { runner } = this.deps;
    const fileBytes = input.bytes.byteLength;
    this.meter.set('original', fileBytes);

    // 1. scan (the refusal check, before anything is rewritten). Once: every candidate starts from the same original.
    let transform = runner.transformWorker();
    this.scope.track(() => transform.terminate(), 'transform worker');
    let ask = this.asker(transform, token);
    this.meter.set('scan-copy', fileBytes);
    const scanCopy = input.bytes.slice(0);
    const scanned = await ask({ type: 'scan', bytes: scanCopy }, [scanCopy]);
    this.meter.release('scan-copy');
    this.alive(token);
    if (scanned.type === 'scan-refused') {
      const items = scanned.error.kind === 'unsupported-content' ? scanned.error.items : [];
      this.end(token, { status: 'refused', reason: scanned.error.message, items, kept: null });
      return;
    }
    if (scanned.type !== 'scan-ok') throw new Error('The optimizer returned an unexpected reply.');
    progress.done++;

    const target = input.plan?.targetBytes ?? null;
    const attempts: AttemptRecord[] = [];
    // An original that already meets the target is never traded for lower resolution: only lossless cleanup is tried.
    const originalMeets = target !== null && fileBytes <= target;
    let best: { result: OptimizeResult<V>; attempt: number; manifest: ResizeManifest } | null = null;
    let rejected: OptimizeResult<V> | null = null;
    let attached: number | null = null; // the candidate whose preview the verify step attached last

    for (let k = 0; k < plans.length; k++) {
      const plan = plans[k]!, cand = candidates[k]!;
      if (multi && originalMeets && cand.maxSide !== null) break; // the target is met without losing resolution: stop here
      progress.attempt = k + 1;
      progress.images = [...plan.outcomes];
      progress.imagesTotal = plan.jobs.length + plan.outcomes.length;
      if (k > 0) {
        const port = runner.transformWorker();
        this.scope.track(() => port.terminate(), 'transform worker');
        transform = port;
        ask = this.asker(port, token);
      }
      const record = (outcome: AttemptOutcome, outputBytes: number | null, reason: string | null, resizedImages: number) => attempts.push({
        index: k, label: cand.label, maxSide: cand.maxSide, outcome, outputBytes, reason, resizedImages,
        smallerThanOriginal: outputBytes !== null && outputBytes < fileBytes,
        metTarget: outcome === 'verified' && target !== null && outputBytes !== null && outputBytes <= target,
      });

      // 2. resize pool, from the ORIGINAL image bytes (never from an earlier candidate's output)
      const resized = new Map<number, ResizedImageMessage>();
      if (plan.jobs.length > 0) {
        set('resizing');
        await this.resizePool(token, input, plan.jobs, progress, resized, set);
      }
      if (!multi && resized.size === 0 && !input.dedup && !input.prune) {
        // Every selected resize was safely skipped and no cleanup was chosen: there is nothing to write.
        this.settle({ status: 'unchanged', images: [...progress.images].sort((a, b) => a.imageIndex - b.imageIndex), kept: null });
        return;
      }
      if (multi && resized.size === 0 && (k > 0 || (!input.dedup && !input.prune))) {
        // Nothing to write: either this resolution changes no texture (it would repeat an earlier attempt), or cleanup is off and
        // there is no resize. The attempt is skipped without any operation; the next authorised attempt still runs.
        const cleanupOff = !input.dedup && !input.prune;
        record('skipped', null, cleanupOff && k === 0 ? 'Cleanup is switched off, so this attempt has nothing to do.' : cleanupOff ? 'Cleanup is switched off and no texture became smaller at this resolution, so this attempt would do nothing.' : 'No texture became smaller at this resolution, so this attempt would repeat an earlier one.', 0);
        transform.terminate();
        continue;
      }

      // 3. transform a fresh copy of the ORIGINAL
      set('transforming');
      this.meter.set('transform-copy', fileBytes);
      const copy = input.bytes.slice(0);
      const resizedList = [...resized.values()];
      // What resizing promised, checked later against the copy: the exact bytes (by digest) that replace each image.
      const manifest: ResizeManifest = resizedList.map((r): ResizeManifestEntry => ({ imageIndex: r.index, digest: digestBytes(new Uint8Array(r.bytes)), width: r.width, height: r.height, byteLength: r.bytes.byteLength }));
      const transformed = await ask({ type: 'transform', bytes: copy, dedup: input.dedup, prune: input.prune, resized: resizedList }, [copy, ...resizedList.map((r) => r.bytes)]);
      this.meter.release('transform-copy');
      for (const j of plan.jobs) this.meter.release(`kept:${j.id}`); // those image bytes were handed to the transform
      this.alive(token);
      if (transformed.type === 'failed') {
        if (!multi) { this.end(token, { status: 'failed', message: transformed.error.message }); return; }
        record('failed', null, transformed.error.message, resized.size);
        transform.terminate();
        break; // a failing transform fails the same way for every later candidate
      }
      if (transformed.type !== 'transformed') throw new Error('The optimizer returned an unexpected reply.');
      if (isNoChange(transformed.report)) {
        if (!multi) {
          // The transform changed nothing: no copy is kept, nothing is verified. releasePrevious() already ran at accept
          // time, so there is no earlier result left to keep (kept: null).
          this.settle({ status: 'unchanged', images: [...progress.images].sort((a, b) => a.imageIndex - b.imageIndex), kept: null, ...(input.dedup || input.prune ? { reasons: [NOTHING_FOUND_REASON] } : {}) });
          return;
        }
        record('no-change', null, input.dedup || input.prune ? NOTHING_FOUND_REASON : 'Nothing changed.', 0);
        transform.terminate();
        continue;
      }
      this.meter.set('candidate', transformed.bytes.byteLength);
      const output = new Uint8Array(transformed.bytes);
      transform.terminate(); // the worker has nothing more to do
      progress.done++;

      // 4. verify (re-inspection of the output)
      set('verifying');
      const verification = await this.deps.verify(output, transformed.report, this.abort!.signal, manifest);
      this.alive(token);
      progress.done++;
      attached = k;
      const result: OptimizeResult<V> = { fileName: optimizedFileName(input.fileName), output, report: transformed.report, images: [...progress.images].sort((a, b) => a.imageIndex - b.imageIndex), verification };
      if (!multi) { this.settle({ status: 'done', result }); return; }

      const accepted = this.deps.exportAllowed(verification);
      const size = output.byteLength;
      record(accepted ? 'verified' : 'rejected', size, accepted ? null : 'The copy failed verification.', resized.size);
      if (accepted && size < fileBytes && (!best || size < best.result.output.byteLength)) {
        best = { result, attempt: k, manifest };
        this.meter.set('best', size); // the kept copy counts against the same memory budget as everything else
        rejected = null;
        this.meter.release('rejected');
      } else if (!accepted && !best && !originalMeets) {
        // (with an original that already meets the target, a copy that failed verification is simply not kept)
        rejected = result;
        this.meter.set('rejected', size);
      }
      this.meter.release('candidate'); // a candidate that is not kept is dropped here
      if (accepted && target !== null && size <= target) break; // the first verified copy that meets the target: stop
    }

    const budget: BudgetOutcome = {
      targetBytes: target, attempts, chosen: best?.attempt ?? null,
      met: target !== null && (best ? best.result.output.byteLength <= target : fileBytes <= target),
      originalBytes: fileBytes,
    };
    if (best) {
      if (attached !== best.attempt) {
        // A later candidate was attached for its own verification; the chosen copy is attached and verified again, so what
        // is on screen and what is downloaded are the same verified bytes.
        set('verifying');
        const verification = await this.deps.verify(best.result.output, best.result.report, this.abort!.signal, best.manifest);
        this.alive(token);
        best.result = { ...best.result, verification };
      }
      this.settle({ status: 'done', result: { ...best.result, budget } });
      return;
    }
    if (rejected) { this.settle({ status: 'done', result: { ...rejected, budget } }); return; }
    // No verified copy is smaller than the original: the original stays the best version. Remove any attached preview.
    this.deps.release?.();
    const first = attempts[0];
    const why = !first ? [] : first.outcome === 'verified' ? [`Cleanup did not make the file smaller (the copy would be ${formatBytes(first.outputBytes ?? 0)}, the original is ${formatBytes(fileBytes)}).`]
      : first.outcome === 'no-change' ? ['Cleanup found nothing to remove or share.']
        : first.outcome === 'rejected' ? ['The cleanup copy failed verification and was not kept.']
          : first.outcome === 'skipped' ? ['Cleanup is switched off, so nothing was changed.'] : [];
    const state = this.originalKept(candidates, attempts, fileBytes, target ?? 0, target === null ? [] : why, progress.images, null);
    this.settle(state);
  }
  /** One request at a time per port; the next reply answers it. */
  private asker(port: WorkerPort<never, TransformReply>, token: number) {
    let pending: { resolve(r: TransformReply): void; reject(e: Error): void } | null = null;
    port.onReply((reply) => { if (token === this.token) pending?.resolve(reply); });
    port.onFail((message) => { if (token === this.token) pending?.reject(new Error(message)); });
    return (message: unknown, transfer: Transferable[]): Promise<TransformReply> =>
      new Promise<TransformReply>((resolve, reject) => {
        pending = { resolve, reject };
        (port as unknown as WorkerPort<unknown, TransformReply>).post(message, transfer);
      });
  }

  private resizePool(token: number, input: OptimizeStartInput, jobs: Job[], progress: Progress, resized: Map<number, ResizedImageMessage>, set: (s: OptimizeStep) => void): Promise<void> {
    const limits = this.deps.limits ?? {};
    const size = Math.min(limits.concurrency ?? limitValue('maxConcurrentResizes'), jobs.length);
    const taskDeadline = limits.taskDeadlineMs ?? limitValue('resizeTaskDeadlineMs');
    const queue = [...jobs];
    let finished = 0;
    return new Promise<void>((resolve, reject) => {
      const fail = (e: Error) => reject(e);
      for (let w = 0; w < size; w++) {
        const port = this.deps.runner.resizeWorker();
        this.scope.track(() => port.terminate(), 'resize worker');
        let current: { job: (typeof jobs)[number]; clearTimer: () => void } | null = null;
        const next = () => {
          const job = queue.shift();
          if (!job) { port.terminate(); current = null; if (finished === jobs.length) resolve(); return; }
          const bytes = input.imageBytes(job.usage.imageIndex);
          if (!bytes) { fail(new Error(`Image ${job.usage.imageIndex} has no readable bytes.`)); return; }
          const copy = bytes.slice().buffer; // a copy: the original is never transferred
          this.inFlight++;
          this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
          this.meter.set(`resize:${job.id}`, job.work.encodedBytes);
          const timer = this.timers.set(() => {
            if (token !== this.token) return;
            fail(new Error(`Resizing image ${job.usage.imageIndex} (${job.usage.textureIndices.map((i) => `texture ${i}`).join(', ')}) took longer than ${Math.round(taskDeadline / 100) / 10} s and was stopped.`));
          }, taskDeadline);
          const clearTimer = this.scope.track(() => this.timers.clear(timer), 'resize timer');
          current = { job, clearTimer };
          port.post({ type: 'resize', id: job.id, imageIndex: job.usage.imageIndex, mimeType: (job.usage.mimeType ?? 'image/png') as ImageMime, bytes: copy, maxDimension: job.max, mode: job.usage.mode, declared: { width: job.usage.width!, height: job.usage.height! }, maxPixels: limitValue('maxResizeImagePixels') }, [copy]);
        };
        const finishTask = (outcome: ImageOutcome) => {
          if (!current) return;
          current.clearTimer();
          this.meter.release(`resize:${current.job.id}`);
          this.inFlight--;
          progress.images.push(outcome);
          progress.done++;
          finished++;
          set('resizing');
          current = null;
          next();
        };
        port.onReply((reply: ResizeReply) => {
          if (token !== this.token || !current) return;
          try {
            const job = current.job;
            const base = { imageIndex: job.usage.imageIndex, textureIndices: job.usage.textureIndices, materials: job.usage.materials, requestedMax: job.max, fromBytes: job.usage.byteLength, fromSize: [job.usage.width!, job.usage.height!] as [number, number] };
            if (reply.type === 'decoded') this.meter.set(`resize:${job.id}`, resizeWorkingSet({ ...job.work, width: reply.width, height: reply.height }));
            else if (reply.type === 'result') {
              resized.set(reply.imageIndex, { index: reply.imageIndex, bytes: reply.bytes, mimeType: reply.mimeType, width: reply.width, height: reply.height, fromBytes: reply.fromBytes });
              this.meter.set(`kept:${job.id}`, reply.bytes.byteLength);
              finishTask({ ...base, status: 'resized', reason: null, toBytes: reply.toBytes, toSize: [reply.width, reply.height] });
            } else if (reply.type === 'unchanged') finishTask({ ...base, status: 'unchanged', reason: reply.reason, toBytes: null, toSize: null });
            else if (reply.type === 'error') fail(new Error(`Resizing image ${job.usage.imageIndex} failed: ${reply.message}`));
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
          }
        });
        port.onFail((message) => { if (token === this.token) fail(new Error(`A resize worker stopped: ${message}`)); });
        next();
      }
    });
  }
}