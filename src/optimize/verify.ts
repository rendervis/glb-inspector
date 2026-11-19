// Re-inspection of the optimized output, with the same machinery as for the original: size gate, container check and
// Preflight, parse for preview (through the controller and its single parser slot), the existing analysis (Khronos
// validator and metrics), the semantic preservation checks (in a worker, cancellable) and the measured comparison.
import { analyzeGlb } from '../analysis';
import type { Measurements } from '../analysis/types';
import type { StartAnalysis } from '../analysisSession';
import type { InspectorController } from '../controller';
import { AbortedError, withDeadline } from '../safety/abortable';
import { limitValue } from '../safety/limits';
import { preflightContainer } from '../safety/preflight';
import { formatViolation } from '../safety/violation';
import { canDownload, compareResults, type Comparison } from './compare';
import { optimizedFileName } from './fileName';
import { compareBuffers, type ResizeManifest, type SemanticReport } from './semantics';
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
  fileName: string;
  measurements: Measurements | null;
}

/** Compare two GLBs semantically. The real one runs in a worker and is terminated when the signal aborts. */
export type CompareInWorker = (original: ArrayBuffer, optimized: ArrayBuffer, manifest: ResizeManifest, signal: AbortSignal) => Promise<SemanticReport>;

export interface VerifyDeps {
  controller: Pick<InspectorController, 'attachOptimized'>;
  startAnalysis: StartAnalysis;
  original(): OriginalFacts | null;
  /** Defaults to a synchronous comparison (tests); the application passes the worker. */
  compare?: CompareInWorker;
}

/** Occurrences in `after` that are not matched by an occurrence in `before` (multiset difference). */
export function newOccurrences(before: readonly string[], after: readonly string[]): string[] {
  const pool = new Map<string, number>();
  for (const b of before) pool.set(b, (pool.get(b) ?? 0) + 1);
  const out: string[] = [];
  for (const a of after) { const n = pool.get(a) ?? 0; if (n > 0) pool.set(a, n - 1); else out.push(a); }
  return out;
}

const syncCompare: CompareInWorker = async (a, b, manifest, signal) => {
  if (signal.aborted) throw new AbortedError();
  return compareBuffers(a, b, manifest);
};

export function createVerifier(deps: VerifyDeps) {
  const compare = deps.compare ?? syncCompare;
  return async function verify(output: Uint8Array, report: TransformReport, signal: AbortSignal, manifest: ResizeManifest = []): Promise<VerifyResult> {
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

    // The semantic comparison runs in its own worker in parallel with the preview parse and the analysis.
    const semanticsPromise = compare(original.bytes.slice(0), buffer.slice(0), manifest, signal);
    semanticsPromise.catch(() => undefined); // awaited below; avoid an unhandled rejection if we bail out first

    if (problems.length === 0) {
      try {
        await deps.controller.attachOptimized(buffer, optimizedFileName(original.fileName), signal);
        previewAttached = true;
      } catch (error) {
        if (error instanceof AbortedError || signal.aborted) throw error;
        problems.push(`The optimized copy could not be opened for preview: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (problems.length === 0) {
      const handle = deps.startAnalysis(buffer.slice(0), () => undefined);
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
      { byteLength: original.bytes.byteLength, measurements: original.measurements },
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
    return { outputValid, problems, measurements, semantics, comparison, newErrorIds, gate: { allowed: gate.allowed && outputValid, reasons: gate.reasons }, previewAttached, byteLength: buffer.byteLength };
  };
}