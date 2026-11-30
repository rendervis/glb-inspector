// Re-inspection of the optimized output, with the same machinery as for the original: size gate, container check and
// Preflight, parse for preview (through the controller and its single parser slot), the existing analysis (Khronos
// validator and metrics), the semantic preservation checks (in a worker, cancellable) and the measured comparison.
import { analyzeGlb } from '../analysis';
import type { Bounds, Measurements } from '../analysis/types';
import type { StartAnalysis } from '../analysisSession';
import type { InspectorController } from '../controller';
import { AbortedError, withDeadline } from '../safety/abortable';
import { limitValue } from '../safety/limits';
import { preflightContainer } from '../safety/preflight';
import { formatViolation } from '../safety/violation';
import { canDownload, compareResults, type Comparison } from './compare';
import { optimizedFileName } from './fileName';
import { anchorPoint, type Anchor, type Vec3 } from './placement';
import { compareBuffers, NO_CHANGES, type ExpectedChanges, type SemanticReport } from './semantics';
import type { TransformReport } from './transform/types';

export interface VerifyResult {
  /** False when the copy failed the size gate, Preflight, the container check, the preview parse or the analysis. */
  outputValid: boolean;
  problems: string[];
  measurements: Measurements | null;
  semantics: SemanticReport;
  comparison: Comparison;
  /** Validator error occurrences present in the copy but not in the original. */
  newErrorIds: string[];
  /** The ONLY thing that decides whether the copy may be exported. */
  gate: { allowed: boolean; reasons: string[] };
  previewAttached: boolean;
  byteLength: number;
}

export interface OriginalFacts {
  bytes: ArrayBuffer;
  /** Size of the file as the user opened it; differs from `bytes` when compressed geometry was decoded. Absent: `bytes.byteLength`. */
  fileBytes?: number;
  fileName: string;
  measurements: Measurements | null;
}

/** Compare two GLBs semantically. The real one runs in a worker and is terminated when the signal aborts. */
export type CompareInWorker = (original: ArrayBuffer, optimized: ArrayBuffer, expected: ExpectedChanges, signal: AbortSignal) => Promise<SemanticReport>;

export interface VerifyDeps {
  controller: Pick<InspectorController, 'attachOptimized'>;
  startAnalysis: StartAnalysis;
  original(): OriginalFacts | null;
  /** Defaults to a synchronous comparison (tests); the application passes the worker. */
  compare?: CompareInWorker;
  /** Decodes a compressed copy into plain bytes (the decompress worker in the application). Needed only for compressed copies. */
  decompress?(bytes: ArrayBuffer, signal: AbortSignal): Promise<{ ok: true; bytes: ArrayBuffer } | { ok: false; message: string }>;
}

/** Occurrences in `after` that are not matched by an occurrence in `before` (multiset difference). */
export function newOccurrences(before: readonly string[], after: readonly string[]): string[] {
  const pool = new Map<string, number>();
  for (const b of before) pool.set(b, (pool.get(b) ?? 0) + 1);
  const out: string[] = [];
  for (const a of after) { const n = pool.get(a) ?? 0; if (n > 0) pool.set(a, n - 1); else out.push(a); }
  return out;
}

const syncCompare: CompareInWorker = async (a, b, expected, signal) => {
  if (signal.aborted) throw new AbortedError();
  return compareBuffers(a, b, expected);
};

/** The largest distance (m) a placed copy's measured bounds may be from the expected ones. */
export const PLACEMENT_TOLERANCE_M = 0.01;

/**
 * Checks the copy's MEASURED bounds against what the placement promised: min' = factor * min + offset on every axis, within 1 cm
 * (so a model placed on the floor has |minY| <= 0.01 and |cx|, |cz| <= 0.01 when the offset was chosen for that), and the longest
 * side equals factor * the original longest side within 1e-6 relative (1 cm when the copy is compressed, which quantizes positions).
 * Returns the gate reason, or null when there is no placement or it checks out. Missing or approximate bounds cannot be checked and block.
 */
export function checkPlacement(expected: ExpectedChanges, original: Bounds | null, copy: Bounds | null, compressed: boolean, anchor?: Anchor): string | null {
  const p = expected.placement;
  if (!p) return null;
  if (!original || !copy || original.approximate || copy.approximate) return 'The placement fix could not be checked because the model\u2019s bounds are only approximate, so export is blocked.';
  const problems: string[] = [];
  const m = (v: number) => `${Math.round(v * 1000) / 1000} m`;
  if (anchor && anchor.kind !== 'keep') {
    // The Move offset is where the anchor point must end up: offset = move - factor * anchorPoint(original).
    const before = anchorPoint(original, anchor);
    // A Custom offset is given in the original's units, so it scales with the copy.
    const scaled: Anchor = anchor.kind === 'custom' ? { kind: 'custom', offset: anchor.offset.map((v) => v * p.factor) as Vec3 } : anchor;
    const after = anchorPoint(copy, scaled);
    if (!before || !after) return 'The placement fix could not be checked because the anchor point is not a finite position, so export is blocked.';
    for (const [i, axis] of ['X', 'Y', 'Z'].entries()) {
      const want = p.factor * before[i]! + p.offset[i]!;
      if (!(Math.abs(after[i]! - want) <= PLACEMENT_TOLERANCE_M)) problems.push(`the ${anchor.kind} anchor point ${axis} is ${m(after[i]!)}, expected ${m(want)}`);
    }
  } else {
    for (const [i, axis] of ['X', 'Y', 'Z'].entries()) {
      for (const [side, from, got] of [['lowest', original.min[i]!, copy.min[i]!], ['highest', original.max[i]!, copy.max[i]!]] as const) {
        const want = p.factor * from + p.offset[i]!;
        if (!(Math.abs(got - want) <= PLACEMENT_TOLERANCE_M)) problems.push(`the ${side} ${axis} is ${m(got)}, expected ${m(want)}`);
      }
    }
  }
  const longest = (b: Bounds) => Math.max(b.size[0], b.size[1], b.size[2]);
  const want = p.factor * longest(original);
  const got = longest(copy);
  const tol = compressed ? PLACEMENT_TOLERANCE_M : 1e-6 * Math.max(want, Number.MIN_VALUE);
  if (!(Math.abs(got - want) <= tol)) problems.push(`the longest side is ${m(got)}, expected ${m(want)}`);
  return problems.length ? `The placement fix did not give the expected position (${problems.join('; ')}).` : null;
}

export function createVerifier(deps: VerifyDeps) {
  const compare = deps.compare ?? syncCompare;
  return async function verify(output: Uint8Array, report: TransformReport, signal: AbortSignal, expected: ExpectedChanges = NO_CHANGES, chosen?: { anchor: Anchor; move: Vec3 }): Promise<VerifyResult> {
    const original = deps.original();
    if (!original) throw new Error('The original file is no longer open.');
    const buffer = output.slice().buffer as ArrayBuffer;
    const problems: string[] = [];
    let measurements: Measurements | null = null;
    let previewAttached = false;

    if (buffer.byteLength > limitValue('maxFileBytes')) problems.push('The optimized copy is above the file size limit.');
    else {
      const analysis = analyzeGlb(buffer);
      if (analysis.kind === 'invalid') problems.push(`The optimized copy is not a valid GLB: ${analysis.errors.join(' ')}`);
      else if (analysis.kind === 'rejected') problems.push(...analysis.violations.map(formatViolation));
      else if (analysis.kind === 'blocked') problems.push('The optimized copy refers to external files.');
      else problems.push(...preflightContainer(buffer, analysis.container).violations.map(formatViolation));
    }

    // A compressed copy is decoded first: the preview, the analysis and the comparison only ever see plain data, while the file
    // size, the download and the verdict use the compressed bytes.
    let plain = buffer;
    if (report.compression && problems.length === 0) {
      const decoded = deps.decompress ? await deps.decompress(buffer.slice(0), signal) : null;
      if (!decoded) problems.push('The compressed copy cannot be decoded in this build, so it cannot be checked.');
      else if (!decoded.ok) problems.push(`The compressed copy could not be decoded for checking: ${decoded.message}`);
      else {
        plain = decoded.bytes;
        const again = analyzeGlb(plain);
        if (again.kind === 'invalid') problems.push(`The decoded copy is not a valid GLB: ${again.errors.join(' ')}`);
        else if (again.kind === 'rejected') problems.push(...again.violations.map(formatViolation));
        else if (again.kind === 'blocked') problems.push('The decoded copy refers to external files.');
        else problems.push(...preflightContainer(plain, again.container).violations.map(formatViolation));
      }
    }
    // The semantic comparison runs in its own worker in parallel with the preview parse and the analysis.
    const semanticsPromise = compare(original.bytes.slice(0), plain.slice(0), expected, signal);
    semanticsPromise.catch(() => undefined); // awaited below; avoid an unhandled rejection if we bail out first

    if (problems.length === 0) {
      try {
        await deps.controller.attachOptimized(plain, optimizedFileName(original.fileName), signal);
        previewAttached = true;
      } catch (error) {
        if (error instanceof AbortedError || signal.aborted) throw error;
        problems.push(`The optimized copy could not be opened for preview: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (problems.length === 0) {
      const handle = deps.startAnalysis(plain.slice(0), () => undefined);
      const stop = () => handle.cancel();
      signal.addEventListener('abort', stop, { once: true });
      try {
        measurements = await withDeadline(handle.result, limitValue('analysisDeadlineMs'), 'Analysing the optimized copy', { signal });
      } catch (error) {
        handle.cancel();
        if (signal.aborted || error instanceof AbortedError) throw error;
        problems.push(`The optimized copy could not be analysed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    }
    const semantics = await withDeadline(semanticsPromise, limitValue('analysisDeadlineMs'), 'Comparing the copy with the original', { signal });

    const comparison = compareResults(
      { byteLength: original.fileBytes ?? original.bytes.byteLength, measurements: original.measurements },
      { byteLength: buffer.byteLength, measurements },
      { resizedImages: report.resizedImages.length, semantics },
    );
    const newErrorIds = newOccurrences(original.measurements?.validator?.errorOccurrences ?? [], measurements?.validator?.errorOccurrences ?? []);
    const outputValid = problems.length === 0;
    const gate = canDownload({
      originalErrors: original.measurements?.validator?.numErrors ?? null,
      optimizedErrors: measurements?.validator?.numErrors ?? null,
      truncated: Boolean(original.measurements?.validator?.truncated || measurements?.validator?.truncated),
      occurrencesKnown: Boolean(original.measurements?.validator?.errorOccurrences && measurements?.validator?.errorOccurrences),
      newErrorIds, semantics, outputValid,
    });
    if (!outputValid) gate.reasons.unshift(...problems);
    const placementProblem = outputValid ? checkPlacement(expected, original.measurements?.metrics?.bounds ?? null, measurements?.metrics?.bounds ?? null, report.compression !== null, chosen?.anchor) : null;
    if (placementProblem) gate.reasons.push(placementProblem);
    return { outputValid, problems, measurements, semantics, comparison, newErrorIds, gate: { allowed: gate.allowed && outputValid && !placementProblem, reasons: gate.reasons }, previewAttached, byteLength: buffer.byteLength };
  };
}
