// Pure logic of the "Reduce file size" flow: the candidates the file-size budget mode tries, what the file is made of,
// the preservation proof shown after verification, and a plain explanation of the measured result. No DOM, no workers.
import { isEmbeddedDataUri } from '../externalRefs';
import { parseGlbContainer } from '../glb';
import type { BudgetOutcome, ImageOutcome } from './session';
import type { SemanticReport, SemanticStatus } from './semantics';
import type { ResizePreset } from './stripOptions';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** The existing resize presets, largest first. The budget mode only ever uses these. */
export const RESIZE_STEPS = [4096, 2048, 1024, 512] as const;
/** At most this many resolution steps are tried after the cleanup-only attempt. */
export const MAX_RESIZE_ATTEMPTS = 3;

const MiB = 1024 * 1024;

// ---- what the file is made of --------------------------------------------------------------------------------------------

export interface SizeBreakdown {
  totalBytes: number;
  /**
   * Bytes the embedded images physically occupy in the file. An image kept in a buffer is its byte RANGE (ranges that are
   * referenced twice or overlap are counted once, as the union); an image written as a data: URI is its own string in the
   * JSON, so each such string is counted, even when two strings are identical.
   */
  imageBytes: number;
  /** Everything else: geometry, animation, JSON and the GLB container. Always totalBytes - imageBytes. */
  otherBytes: number;
  imageCount: number;
  /** Image entries that point at buffer bytes another image entry already uses (those bytes are counted once). */
  sharedImages: number;
  /** data: URI images whose text is identical to an earlier one: physically stored again in the JSON, each copy counted. */
  repeatedInJson: number;
  /** False when some image's size in the file could not be determined; then imageBytes is a lower bound. */
  complete: boolean;
  notes: string[];
}

/**
 * Breakdown from the parsed JSON, by where the images are STORED (never by a shortened key of their content).
 * `binLength` is the length of the GLB binary chunk (buffer 0), used to refuse ranges that run past it.
 */
export function sizeBreakdown(json: Json, totalBytes: number, binLength: number | null = null): SizeBreakdown {
  const views = list(json.bufferViews);
  const buffers = list(json.buffers);
  const ranges = new Map<number, Array<[number, number]>>();
  const seenViews = new Set<string>();
  const seenStrings = new Set<string>();
  let dataUriBytes = 0, shared = 0, repeated = 0, complete = true;
  const notes: string[] = [];
  const images = list(json.images);
  images.forEach((raw, i) => {
    const image = isRecord(raw) ? raw : {};
    const v = index(image.bufferView);
    if (v !== null) {
      const view = views[v];
      const buffer = isRecord(view) ? index(view.buffer) : null;
      const length = isRecord(view) ? index(view.byteLength) : null;
      const offset = isRecord(view) ? (index(view.byteOffset) ?? 0) : 0;
      if (!isRecord(view) || buffer === null || length === null) { complete = false; notes.push(`image ${i}: its buffer view is missing`); return; }
      const bufferUri = isRecord(buffers[buffer]) ? (buffers[buffer] as Json).uri : undefined;
      if (typeof bufferUri === 'string' && !isEmbeddedDataUri(bufferUri)) { complete = false; notes.push(`image ${i}: stored in an external file`); return; }
      if (buffer === 0 && binLength !== null && offset + length > binLength) { complete = false; notes.push(`image ${i}: its range runs past the end of the binary chunk`); return; }
      const key = `${buffer}:${offset}:${length}`;
      if (seenViews.has(key)) shared++;
      seenViews.add(key);
      ranges.set(buffer, [...(ranges.get(buffer) ?? []), [offset, offset + length]]);
    } else if (typeof image.uri === 'string' && isEmbeddedDataUri(image.uri)) {
      // An exact comparison of the whole text: the same string twice is two stored strings, a different one is a different image.
      if (seenStrings.has(image.uri)) repeated++;
      seenStrings.add(image.uri);
      dataUriBytes += image.uri.length;
    } else { complete = false; notes.push(`image ${i}: not embedded in the file`); }
  });
  let rangeBytes = 0;
  for (const list of ranges.values()) {
    const sorted = [...list].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let [start, end] = sorted[0] ?? [0, 0];
    for (const [s, e] of sorted.slice(1)) { if (s > end) { rangeBytes += end - start; start = s; end = e; } else if (e > end) end = e; }
    rangeBytes += end - start;
  }
  let imageBytes = rangeBytes + dataUriBytes;
  if (imageBytes > totalBytes) { complete = false; notes.push('the images would take more than the whole file, so the figures are not trusted'); imageBytes = totalBytes; }
  if (repeated > 0) notes.push(`${repeated} identical image string${repeated === 1 ? ' is' : 's are'} stored separately in the JSON`);
  return { totalBytes, imageBytes, otherBytes: totalBytes - imageBytes, imageCount: images.length, sharedImages: shared, repeatedInJson: repeated, complete, notes };
}

export function sizeBreakdownOf(bytes: ArrayBuffer | Uint8Array): SizeBreakdown | null {
  const buffer = bytes instanceof Uint8Array ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) : bytes;
  const parsed = parseGlbContainer(buffer);
  return parsed.ok ? sizeBreakdown(parsed.container.json, buffer.byteLength, parsed.container.binChunk ? parsed.container.binChunk.length : 0) : null;
}

// ---- the preservation proof ----------------------------------------------------------------------------------------------

export type ProofStatus = SemanticStatus | 'not-applicable';
export interface ProofItem { id: 'parts' | 'materials' | 'variants' | 'geometry' | 'validator'; label: string; status: ProofStatus; detail: string | null }

const PROOF: Array<{ id: ProofItem['id']; preserved: string; checks: string[] }> = [
  { id: 'parts', preserved: 'Parts and hierarchy preserved', checks: ['hierarchy', 'parts', 'scenes', 'transforms'] },
  { id: 'materials', preserved: 'Material slots preserved', checks: ['material-identity', 'materials'] },
  { id: 'variants', preserved: 'Variants preserved', checks: ['variants'] },
  { id: 'geometry', preserved: 'Geometry preserved', checks: ['geometry', 'attributes'] },
];
const WORDS: Record<ProofItem['id'], { changed: string; unchecked: string; na?: string }> = {
  parts: { changed: 'Parts or hierarchy changed', unchecked: 'Parts and hierarchy not checked' },
  materials: { changed: 'Material slots changed', unchecked: 'Material slots not checked' },
  variants: { changed: 'Variants changed', unchecked: 'Variants not checked', na: 'Variants: none in this file' },
  geometry: { changed: 'Geometry changed', unchecked: 'Geometry not checked' },
  validator: { changed: 'New validator errors', unchecked: 'Validator errors not compared' },
};

export interface ProofInput {
  semantics: SemanticReport | null;
  /** Validator error occurrences the copy has and the original did not. */
  newErrorIds: readonly string[];
  /** False when either validator report is missing, truncated or without occurrence locations. */
  validatorComparable: boolean;
  /** Whether the ORIGINAL declares KHR_materials_variants (otherwise "Variants" does not apply). */
  originalHasVariants: boolean;
}

/** Each indicator is derived from the real verification: one changed check makes it changed, one unread makes it not checked. */
export function preservationProof(input: ProofInput): ProofItem[] {
  const status = (ids: string[]): { status: SemanticStatus; detail: string | null } => {
    const checks = (input.semantics?.checks ?? []).filter((c) => ids.includes(c.id));
    if (checks.length < ids.length) return { status: 'not-checked', detail: input.semantics?.checks.find((c) => c.status === 'not-checked')?.details[0] ?? 'This comparison did not run.' };
    const changed = checks.find((c) => c.status === 'changed');
    if (changed) return { status: 'changed', detail: `${changed.title}: ${changed.details[0] ?? 'changed'}` };
    const unread = checks.find((c) => c.status === 'not-checked');
    if (unread) return { status: 'not-checked', detail: `${unread.title}: ${unread.details[0] ?? 'could not be read'}` };
    return { status: 'preserved', detail: null };
  };
  const items: ProofItem[] = PROOF.map((p) => {
    if (p.id === 'variants' && !input.originalHasVariants) return { id: p.id, label: WORDS.variants.na!, status: 'not-applicable', detail: 'The original file has no material variants.' };
    const s = status(p.checks);
    return { id: p.id, label: s.status === 'preserved' ? p.preserved : s.status === 'changed' ? WORDS[p.id].changed : WORDS[p.id].unchecked, status: s.status, detail: s.detail };
  });
  const v: ProofItem = !input.validatorComparable
    ? { id: 'validator', label: WORDS.validator.unchecked, status: 'not-checked', detail: 'A validator report is missing, cut short, or has no error locations.' }
    : input.newErrorIds.length > 0
      ? { id: 'validator', label: WORDS.validator.changed, status: 'changed', detail: input.newErrorIds.slice(0, 3).join(', ') }
      : { id: 'validator', label: 'No new validator errors', status: 'preserved', detail: null };
  return [...items, v];
}

export function hasVariants(json: Json): boolean {
  return isRecord(json.extensions) && isRecord(json.extensions.KHR_materials_variants);
}

// ---- explaining the measured result --------------------------------------------------------------------------------------

const fmt = (n: number) => (n < 1024 ? `${n} B` : n < MiB ? `${(n / 1024).toFixed(1)} KiB` : `${(n / MiB).toFixed(2)} MiB`);

export interface ResultHeadline {
  /** "830.0 KiB → 457.9 KiB · 44.8% smaller", or the not-smaller form. */
  text: string;
  smaller: boolean;
  percent: number | null;
}

export function resultHeadline(originalBytes: number, optimizedBytes: number): ResultHeadline {
  const pct = originalBytes > 0 ? Math.round((Math.abs(originalBytes - optimizedBytes) / originalBytes) * 1000) / 10 : null;
  const arrow = `${fmt(originalBytes)} \u2192 ${fmt(optimizedBytes)}`;
  if (optimizedBytes < originalBytes) return { text: `${arrow} \u00b7 ${pct === 0 ? '<0.1' : pct}% smaller`, smaller: true, percent: pct };
  if (optimizedBytes === originalBytes) return { text: `${arrow} \u00b7 not smaller (same size)`, smaller: false, percent: 0 };
  return { text: `${arrow} \u00b7 not smaller (${pct}% larger)`, smaller: false, percent: pct };
}

export interface ExplainInput {
  applied: readonly string[];
  removed: SemanticReport['removed'] | null;
  images: readonly ImageOutcome[];
  budget: BudgetOutcome | null;
  /** Lowest resolution the user allowed in budget mode ('keep' = resizing not allowed). */
  floor: ResizePreset | null;
  /** Breakdown of the copy that was kept (or of the original when none was). */
  breakdown: SizeBreakdown | null;
  smaller: boolean;
  /** Longest side of the largest texture that could be resized in the ORIGINAL (null when there is none). */
  largestSide?: number | null;
  /** False when no copy was written (the original was kept); nothing is then said about a copy. Default true. */
  copyWritten?: boolean;
  /** Lines for the placement / unit fix (see describePlacement). */
  placementLines?: readonly string[];
  /** Lines for the simplification (see describeSimplification). */
  simplifyLines?: readonly string[];
  /** Lines for a UV mapping change (see describeUvEdits). */
  uvLines?: readonly string[];
  /** Why a requested geometry compression was not kept. */
  compressionSkipped?: string | null;
}

/** Ends a sentence with a period unless it already ends with one (or with ! or ?). */
const endSentence = (s: string) => (/[.!?]$/.test(s.trimEnd()) ? s.trimEnd() : `${s}.`);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Removed-because-unreferenced items, in words ("Ghost data"). */
export function ghostText(removed: SemanticReport['removed'] | null): string | null {
  if (!removed) return null;
  const parts = [
    removed.materials ? plural(removed.materials, 'material') : '', removed.textures ? plural(removed.textures, 'texture') : '',
    removed.images ? plural(removed.images, 'image') : '', removed.meshes ? plural(removed.meshes, 'mesh', 'meshes') : '',
    removed.accessors ? plural(removed.accessors, 'data block') : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

const FORMAT_NAME: Record<string, string> = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP' };
const formatName = (m: string | null | undefined): string => (m ? FORMAT_NAME[m] ?? m : 'unknown format');

/** How far the chosen encoding is from the source pixels, in words (mean error in 0..255 levels, or the mean normal angle). */
function measuredText(m: ImageOutcome['measured']): string {
  if (!m) return '';
  const parts: string[] = [];
  if (m.meanAngleDeg !== undefined) parts.push(`mean angle ${m.meanAngleDeg.toFixed(2)}\u00b0`);
  if (m.meanAngleDeg === undefined || m.meanError > 0) parts.push(`mean error ${m.meanError.toFixed(1)}`);
  return parts.join(', ');
}

/**
 * One texture's result when it went through re-encoding: format and bytes before and after plus the measured error
 * (`PNG 812.4 KiB \u2192 JPEG 96.1 KiB, mean error 1.2`), or the reason it was kept.
 */
export function describeImageOutcome(i: ImageOutcome): string {
  if (i.status !== 'resized') return `Kept original: ${i.reason ?? 'left unchanged'}`;
  const resizedTo = i.fromSize && i.toSize && (i.fromSize[0] !== i.toSize[0] || i.fromSize[1] !== i.toSize[1]) ? `${i.fromSize[0]} \u00d7 ${i.fromSize[1]} \u2192 ${i.toSize[0]} \u00d7 ${i.toSize[1]}, ` : '';
  const err = measuredText(i.measured);
  return `${resizedTo}${formatName(i.fromMime)} ${fmt(i.fromBytes)} \u2192 ${formatName(i.toMime)} ${i.toBytes !== null ? fmt(i.toBytes) : '?'}${err ? `, ${err}` : ''}`;
}

/** What ran, what changed, what was kept and why, and (when a target was missed) what limited it, from evidence only. */
export function explainResult(e: ExplainInput): string[] {
  const out: string[] = [];
  const ghost = ghostText(e.removed);
  if (e.budget && e.budget.chosen === null && e.budget.met && e.budget.targetBytes !== null) out.push(`Original already meets the target (${fmt(e.budget.targetBytes)}). Nothing was resized, so no texture detail was lost.`);
  if (e.applied.includes('prune')) out.push(ghost ? `Ghost data removed (data nothing in the file refers to): ${ghost}.` : 'Ghost data check ran: nothing unreferenced was found.');
  if (e.applied.includes('dedup')) out.push('Identical data payloads are stored once. Materials, meshes and parts stay separate.');
  out.push(...(e.placementLines ?? []));
  out.push(...(e.simplifyLines ?? []));
  out.push(...(e.uvLines ?? []));
  if (e.compressionSkipped) out.push(e.compressionSkipped);
  const resized = e.images.filter((i) => i.status === 'resized');
  for (const i of resized.filter((x) => x.fromMime !== undefined)) out.push(endSentence(`Image ${i.imageIndex} (${i.materials.map((m) => m.name).join(', ') || 'no material'}): ${describeImageOutcome(i)}`));
  for (const i of resized.filter((x) => x.fromMime === undefined)) out.push(`Image ${i.imageIndex} (${i.materials.map((m) => m.name).join(', ') || 'no material'}) resized ${i.fromSize ? `${i.fromSize[0]} \u00d7 ${i.fromSize[1]}` : ''} to ${i.toSize ? `${i.toSize[0]} \u00d7 ${i.toSize[1]}` : '?'}${i.toBytes !== null ? `, ${fmt(i.fromBytes)} to ${fmt(i.toBytes)}` : ''}.`);
  for (const i of e.images.filter((x) => x.status === 'unchanged')) out.push(`Image ${i.imageIndex} kept: ${i.reason ?? 'left unchanged'}`);
  const positionOnly = ((e.placementLines?.length ?? 0) + (e.uvLines?.length ?? 0)) > 0 && resized.length === 0 && (e.simplifyLines?.length ?? 0) === 0;
  if (!e.smaller && e.copyWritten !== false && positionOnly) out.push('The copy is not smaller because it only changes position or UV mapping, which you asked for. It was verified and can be downloaded.');
  else if (!e.smaller && e.copyWritten !== false) out.push('The copy is not smaller than the original. Cleanup and the chosen texture settings did not save space for this file; serialization can even add a few bytes.');
  if (e.budget) {
    for (const a of e.budget.attempts) {
      const what = a.outcome === 'verified' ? `verified, ${fmt(a.outputBytes!)}${a.metTarget ? ' (meets the target)' : a.smallerThanOriginal ? '' : ' (not smaller than the original)'}`
        : a.outcome === 'rejected' ? `${a.outputBytes !== null ? fmt(a.outputBytes) + ', ' : ''}failed verification`
          : a.outcome === 'skipped' ? `skipped: ${a.reason}` : a.outcome === 'no-change' ? `no change: ${a.reason}` : `failed: ${a.reason}`;
      out.push(endSentence(`Attempt ${a.index + 1}, ${a.label}: ${what}`));
    }
    if (!e.budget.met && e.budget.targetBytes !== null) out.push(...limitingFactor(e));
  }
  return out;
}

function limitingFactor(e: ExplainInput): string[] {
  const target = e.budget!.targetBytes!;
  const b = e.breakdown;
  const out: string[] = [`Target ${fmt(target)} not met.`];
  if (b && b.complete && b.otherBytes > target) {
    out.push(`Other model data alone (geometry, animation, JSON and the container) is ${fmt(b.otherBytes)}, above the target, so texture changes cannot reach it. Reducing geometry or removing parts in your modelling tool is a possible next step; this tool does not simplify geometry.`);
    return out;
  }
  if (e.floor === 'keep') { out.push('Texture resizing was not allowed. Allowing a lower resolution may reach the target, at a cost in detail.'); return out; }
  if (e.floor !== null && e.largestSide != null && e.largestSide <= e.floor) {
    out.push(`Every texture is already at or below the lowest resolution you allowed (${e.floor} px), so the current settings allow no resolution reduction. Allowing a lower resolution may reach the target, at a cost in detail.`);
    return out;
  }
  const last = [...e.budget!.attempts].reverse().find((a) => a.maxSide !== null);
  if (e.floor !== null && last && last.maxSide === e.floor) out.push(`Textures were lowered down to the lowest resolution you allowed (${e.floor} px). A lower limit may reach the target, at a cost in detail.`);
  else if (e.budget!.attempts.length > MAX_RESIZE_ATTEMPTS) out.push(`At most ${MAX_RESIZE_ATTEMPTS} resolution steps are tried in one run.`);
  const blocked = e.images.filter((i) => i.status === 'unchanged' && i.reason && !/never enlarged/.test(i.reason));
  if (blocked.length) out.push(`${plural(blocked.length, 'image')} could not be resized (see the reasons above).`);
  if (b && !b.complete) out.push('The size breakdown is incomplete, so what limits the size cannot be fully stated.');
  return out;
}