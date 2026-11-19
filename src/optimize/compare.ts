// The before/after comparison. Pure, and it only ever copies values that were MEASURED from the two files (byte lengths
// and the existing analysis). A value that was not measured is shown as "not measured", never as 0 and never estimated.
// The word "reduction" is used only when the copy is strictly smaller.
import type { Measurements } from '../analysis/types';
import { formatBytes } from '../sizeCheck';
import type { SemanticReport } from './semantics';

export interface CompareSide {
  byteLength: number;
  measurements: Measurements | null;
}

export type ComparisonRowId = 'bytes' | 'textureBytes' | 'textures' | 'images' | 'largestTexture' | 'meshes' | 'materials' | 'triangles' | 'validatorErrors' | 'validatorWarnings' | 'findings';

export interface ComparisonRow {
  id: ComparisonRowId;
  label: string;
  original: number | null;
  optimized: number | null;
  /** What is shown for each side. */
  shown: { original: string; optimized: string };
  /** Plain words: "same", "N smaller", "N larger", or "not measured". */
  change: string;
}

export interface Comparison {
  rows: ComparisonRow[];
  sizeLabel: 'reduction' | 'unchanged' | 'larger';
  headline: string;
  byteDifference: number;
  percent: number | null;
  /** Whether geometry was preserved, in words. */
  geometryNote: string;
  /** Whether texture resolution was lowered, in words. */
  textureNote: string;
}

const NOT_MEASURED = 'not measured';
const count = (n: number) => n.toLocaleString('en-US');

function numberRow(id: ComparisonRowId, label: string, original: number | null, optimized: number | null, format: (n: number) => string): ComparisonRow {
  const shown = { original: original === null ? NOT_MEASURED : format(original), optimized: optimized === null ? NOT_MEASURED : format(optimized) };
  let change = NOT_MEASURED;
  if (original !== null && optimized !== null) {
    const d = optimized - original;
    change = d === 0 ? 'same' : d < 0 ? `${format(-d)} smaller` : `${format(d)} larger`;
  }
  return { id, label, original, optimized, shown, change };
}

const largestSide = (m: Measurements | null): number | null => {
  const textures = m?.metrics?.textures;
  if (!textures || textures.length === 0) return textures ? 0 : null;
  let max = 0;
  for (const t of textures) { if (!t.width || !t.height) return null; max = Math.max(max, t.width, t.height); }
  return max;
};
const findingCount = (m: Measurements | null, severities: string[]): number | null => {
  if (!m) return null;
  let n = 0;
  for (const outcome of Object.values(m.outcomes)) if (outcome.ran) n += outcome.findings.filter((f) => severities.includes(f.severity)).length;
  return n;
};

export function compareResults(original: CompareSide, optimized: CompareSide, context: { resizedImages: number; semantics: SemanticReport | null }): Comparison {
  const a = original.measurements, b = optimized.measurements;
  const am = a?.metrics ?? null, bm = b?.metrics ?? null;
  const rows: ComparisonRow[] = [
    numberRow('bytes', 'File size', original.byteLength, optimized.byteLength, formatBytes),
    numberRow('textureBytes', 'Encoded texture data', am?.encodedTextureBytes ?? null, bm?.encodedTextureBytes ?? null, formatBytes),
    numberRow('textures', 'Textures', am?.counts.textures ?? null, bm?.counts.textures ?? null, count),
    numberRow('images', 'Images', am?.counts.images ?? null, bm?.counts.images ?? null, count),
    numberRow('largestTexture', 'Largest texture side', largestSide(a), largestSide(b), (n) => `${count(n)} px`),
    numberRow('meshes', 'Meshes', am?.counts.meshes ?? null, bm?.counts.meshes ?? null, count),
    numberRow('materials', 'Materials', am?.counts.materials ?? null, bm?.counts.materials ?? null, count),
    numberRow('triangles', 'Triangles drawn', am && am.triangles.complete ? am.triangles.rendered : null, bm && bm.triangles.complete ? bm.triangles.rendered : null, count),
    numberRow('validatorErrors', 'Khronos validator errors', a?.validator?.numErrors ?? null, b?.validator?.numErrors ?? null, count),
    numberRow('validatorWarnings', 'Khronos validator warnings', a?.validator?.numWarnings ?? null, b?.validator?.numWarnings ?? null, count),
    numberRow('findings', 'Inspector errors and warnings', findingCount(a, ['error', 'warning']), findingCount(b, ['error', 'warning']), count),
  ];

  const byteDifference = original.byteLength - optimized.byteLength;
  const percent = original.byteLength > 0 ? Math.round((Math.abs(byteDifference) / original.byteLength) * 1000) / 10 : null;
  let sizeLabel: Comparison['sizeLabel'];
  let headline: string;
  if (optimized.byteLength < original.byteLength) {
    sizeLabel = 'reduction';
    headline = `Reduced by ${formatBytes(byteDifference)}${percent === null ? '' : ` (${percent}%)`}: ${formatBytes(original.byteLength)} to ${formatBytes(optimized.byteLength)}.`;
  } else if (optimized.byteLength === original.byteLength) {
    sizeLabel = 'unchanged';
    headline = `Unchanged. The optimized copy is the same size (${formatBytes(original.byteLength)}).`;
  } else {
    sizeLabel = 'larger';
    headline = `Larger. The optimized copy is ${formatBytes(-byteDifference)}${percent === null ? '' : ` (${percent}%)`} bigger: ${formatBytes(original.byteLength)} to ${formatBytes(optimized.byteLength)}.`;
  }

  const geometry = context.semantics?.checks.find((c) => c.id === 'geometry')?.status;
  const tri = rows.find((r) => r.id === 'triangles')!;
  const geometryNote =
    geometry === 'preserved' ? `Geometry preserved: every vertex and index is identical${tri.original !== null && tri.optimized === tri.original ? `, and the ${count(tri.original)} triangles drawn are unchanged` : ''}.`
    : geometry === 'changed' ? 'Geometry differs from the original. This copy should not be used.'
    : 'Geometry was not compared.';
  const textureNote = context.resizedImages > 0
    ? `Texture resolution was lowered for ${context.resizedImages} image${context.resizedImages === 1 ? '' : 's'}. This changes image detail; check the result in the viewer.`
    : 'No texture resolution was changed.';

  return { rows, sizeLabel, headline, byteDifference, percent, geometryNote, textureNote };
}

export interface DownloadGate {
  originalErrors: number | null;
  optimizedErrors: number | null;
  /** Validator error occurrences that are in the copy but not in the original (by code AND normalized location). */
  newErrorIds: readonly string[];
  /** True when either validator report was cut short: then "no new errors" cannot be shown. */
  truncated?: boolean;
  /** False when per-occurrence error locations are missing for either file. */
  occurrencesKnown?: boolean;
  semantics: SemanticReport | null;
  /** False when the copy failed the safety checks or could not be parsed for preview. */
  outputValid: boolean;
}

/**
 * The copy may be exported only if it is valid, introduces NO new validator error (even when another error disappeared,
 * so the total did not grow), the validator output is complete, and every semantic check passed. A copy that is merely
 * larger is allowed (the user is told, and may discard it).
 */
export function canDownload(gate: DownloadGate): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!gate.outputValid) reasons.push('The optimized copy failed the safety checks or could not be opened, so it cannot be downloaded.');
  if (gate.originalErrors === null || gate.optimizedErrors === null) reasons.push('The validator result is missing for one of the files, so the copy cannot be compared.');
  else {
    if (gate.newErrorIds.length > 0) reasons.push(`The optimized copy introduces ${gate.newErrorIds.length} validator error${gate.newErrorIds.length === 1 ? '' : 's'} the original did not have (${gate.newErrorIds.slice(0, 3).join(', ')}).`);
    else if (gate.optimizedErrors > gate.originalErrors) reasons.push(`The optimized copy has ${gate.optimizedErrors - gate.originalErrors} more validator error${gate.optimizedErrors - gate.originalErrors === 1 ? '' : 's'} than the original.`);
    if (gate.truncated) reasons.push('The validator output was cut short, so it cannot be shown that the copy introduces no new errors.');
    if (gate.occurrencesKnown === false && gate.optimizedErrors > 0) reasons.push('The locations of the validator errors are not known, so new errors cannot be told apart from existing ones.');
  }
  if (!gate.semantics) reasons.push('Names, hierarchy, materials and geometry could not be compared.');
  else for (const c of gate.semantics.checks) {
    if (c.status === 'changed') reasons.push(`${c.title} changed: ${c.details[0] ?? 'see details'}`);
    else if (c.status === 'not-checked') reasons.push(`${c.title} could not be checked: ${c.details[0] ?? ''}`.trim());
  }
  return { allowed: reasons.length === 0, reasons };
}