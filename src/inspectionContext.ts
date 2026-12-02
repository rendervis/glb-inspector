// Which model the inspector tabs describe. It follows the Original / Optimized choice, not whether a 3D view is drawing,
// so it is also right when WebGL is unavailable or lost. Pure: main.ts passes in what it knows.
import type { SourceModel } from './analysis/source';
import type { Measurements } from './analysis/types';
import type { InspectorState, OptimizedPreview, PreviewVariant } from './controller';
import type { AnalysisState } from './inspection';
import { destinationLabel, profileOfDestination } from './profiles/destination';
import type { Profile } from './profiles/types';
import type { ShownVersionLabel } from './profiles/verdictResult';
import type { Destination } from './settings';

export type ShownModel = 'original' | 'copy' | 'preview';

/** Numbers measured on the working preview (Edit mode). Measuring is wired in task 16.4. */
export interface PreviewNumbers { triangles: number; materials: number; textures: number; issues?: number }

/** The verified copy the optimize session holds right now. */
export interface CurrentCopy { measurements: Measurements | null; output: Uint8Array }

export interface InspectorModelContext {
  shown: ShownModel;
  state: InspectorState;
  analysis: AnalysisState;
  source: SourceModel | null;
  /** "Showing data for: ..." Only when a copy exists; null otherwise (the panels stay as they were). */
  contextLine: string | null;
  exportLabel: string;
  /** Why the export cannot run for this version; null when it can. */
  exportDisabledReason: string | null;
  /** The label for the destination result: Original / Work-in-progress preview / Verified copy. */
  shownVersion: ShownVersionLabel;
  /** The full version text shown to the user. */
  versionLabel: string;
  /** The preview's own numbers; set only when shown is 'preview' and they have been measured. */
  previewNumbers: PreviewNumbers | null;
  /** True for the preview while its numbers are not measured yet (never filled from another version). */
  numbersBeingMeasured: boolean;
}

export const CONTEXT_ORIGINAL = 'Showing data for: Original file';
export const CONTEXT_COPY = 'Showing data for: Optimized copy';
export const CONTEXT_PREVIEW = 'Showing data for: Work-in-progress preview (not verified)';
export const VERSION_ORIGINAL = 'Original file';
export const VERSION_PREVIEW = 'Work-in-progress preview (not verified)';
export const VERSION_COPY = 'Verified copy';
export const PREVIEW_NUMBERS_PENDING = 'Numbers for the preview are being measured.';
export const PREVIEW_EXPORT_BLOCKED = 'A work-in-progress preview cannot be exported. Apply the edits and create a verified copy first.';
export const COPY_UNMEASURED = 'The optimized copy has no measurements, so its checks could not run.';

/**
 * The state, analysis and source model the inspector shows. The copy is shown only when it is chosen, a preview of it exists
 * and the optimize session holds a verified copy; anything else shows the original.
 */
export function buildInspectorContext(input: {
  state: InspectorState;
  analysis: AnalysisState;
  variant: PreviewVariant;
  optimized: OptimizedPreview | null;
  copy: CurrentCopy | null;
  /** Non-null while Edit mode shows the working preview; 
umbers is null until it has been measured. */
  preview?: { numbers: PreviewNumbers | null } | null;
  sourceOf(buffer: ArrayBuffer): SourceModel | null;
}): InspectorModelContext {
  const { state, analysis, optimized, copy } = input;
  const hasCopy = optimized !== null;
  const originalContext = (): InspectorModelContext => ({
    shown: 'original', state, analysis,
    source: 'buffer' in state && state.buffer ? input.sourceOf(state.buffer) : null,
    contextLine: hasCopy ? CONTEXT_ORIGINAL : null,
    exportLabel: 'Export report', exportDisabledReason: null,
    shownVersion: 'Original', versionLabel: VERSION_ORIGINAL, previewNumbers: null, numbersBeingMeasured: false,
  });
  if (input.preview && state.status === 'ready') {
    const o = originalContext();
    // The viewer draws the working preview, so the scene index and the source the selection resolves against are the preview's own
    // (it is the version the editor started from: the Original or the copy). The findings stay those of the last verified version.
    const own = optimized ? { state: { status: 'ready', fileName: optimized.fileName, fileSize: optimized.fileSize, scene: optimized.scene, model: optimized.model, buffer: optimized.buffer } as InspectorState, source: input.sourceOf(optimized.buffer) } : {};
    return { ...o, ...own, shown: 'preview', contextLine: CONTEXT_PREVIEW, exportLabel: 'Export unavailable (preview)', exportDisabledReason: PREVIEW_EXPORT_BLOCKED, shownVersion: 'Work-in-progress preview', versionLabel: VERSION_PREVIEW, previewNumbers: input.preview.numbers, numbersBeingMeasured: input.preview.numbers === null };
  }
  if (input.variant !== 'optimized' || !optimized || !copy || state.status !== 'ready') return originalContext();
  const copyState: InspectorState = { status: 'ready', fileName: optimized.fileName, fileSize: optimized.fileSize, scene: optimized.scene, model: optimized.model, buffer: optimized.buffer };
  const copyAnalysis: AnalysisState = copy.measurements ? { status: 'done', measurements: copy.measurements } : { status: 'failed', message: COPY_UNMEASURED };
  return { shown: 'copy', state: copyState, analysis: copyAnalysis, source: input.sourceOf(optimized.buffer), contextLine: CONTEXT_COPY, exportLabel: 'Export copy report', exportDisabledReason: null, shownVersion: 'Verified copy', versionLabel: VERSION_COPY, previewNumbers: null, numbersBeingMeasured: false };
}

/** The destination group the inspection evaluates. Only a plain Custom (based on no profile) has none. */
export function destinationForInspection(d: Destination): { profile: Profile; label: string } | null {
  return d.id === 'custom' && !d.basedOn ? null : { profile: profileOfDestination(d), label: destinationLabel(d) };
}
