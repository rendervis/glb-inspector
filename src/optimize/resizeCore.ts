// Resizes one encoded image using an injected codec (the browser's canvas in the worker, fakes in tests).
// Safe by construction: whenever the result could be damaged or pointless, the image is left unchanged WITH A REASON.
import { fitDimensions, resampleRgba, type ResampleMode } from './resample';
import { TOLERANCE } from './resizeTolerances';
import { alphaUnused, candidatePlan, chooseCandidate, measure, type AlphaUse, type Candidate, type Result, type Role } from './reencode';
import type { ImageType } from '../profiles/types';

export interface DecodedPixels {
  width: number;
  height: number;
  /** Straight (not premultiplied) RGBA, as the codec could read it. */
  rgba: Uint8ClampedArray;
}

/** What a codec produced. mimeType is what the browser really made (blob.type), which may differ from what was asked. */
export interface EncodedPixels { bytes: Uint8Array; mimeType: string }

export interface PixelCodec {
  decode(bytes: Uint8Array, mimeType: ImageType): Promise<DecodedPixels>;
  /** quality is 0..1 for JPEG and WebP and ignored for PNG. A plain Uint8Array means the requested type was produced. */
  encode(rgba: Uint8ClampedArray, width: number, height: number, mimeType: ImageType, quality?: number): Promise<Uint8Array | EncodedPixels>;
}

export type ImageMime = 'image/png' | 'image/jpeg';

export interface ResizeJob {
  bytes: Uint8Array;
  mimeType: ImageMime;
  maxDimension: number;
  mode: ResampleMode;
  /** Size read from the image header before decoding. */
  declared: { width: number; height: number };
  /** Hard cap on the decoded pixel count; larger images are never decoded. */
  maxPixels: number;
}

export type ResizeOutcome =
  | { kind: 'resized'; bytes: Uint8Array; mimeType: ImageMime; width: number; height: number; fromBytes: number; toBytes: number }
  | { kind: 'unchanged'; reason: string };

const unchanged = (reason: string): ResizeOutcome => ({ kind: 'unchanged', reason });

/** Compare what was intended with what the codec produced when read back. Returns a problem text, or null when within tolerance. */
export function verifyRoundTrip(intended: Uint8ClampedArray, actual: Uint8ClampedArray, mimeType: ImageMime): string | null {
  if (intended.length !== actual.length) return 'the re-encoded image has a different size';
  if (mimeType === 'image/png') {
    for (let i = 0; i < intended.length; i += 4) {
      const alpha = intended[i + 3]!;
      if (Math.abs(alpha - actual[i + 3]!) > TOLERANCE.pngAlpha) return `alpha changed at pixel ${i / 4}`;
      for (let k = 0; k < 3; k++) {
        const d = Math.abs(intended[i + k]! - actual[i + k]!);
        if (alpha === 255 ? d > TOLERANCE.pngOpaqueRgb : (d * alpha) / 255 > TOLERANCE.pngRgbWeighted) return `colour changed at pixel ${i / 4}`;
      }
    }
    return null;
  }
  const sums = [0, 0, 0];
  const pixels = intended.length / 4;
  for (let i = 0; i < intended.length; i += 4) for (let k = 0; k < 3; k++) sums[k]! += Math.abs(intended[i + k]! - actual[i + k]!);
  const worst = Math.max(...sums.map((s) => s / pixels));
  return worst > TOLERANCE.jpegMean ? `JPEG re-encoding changed the image by ${worst.toFixed(1)} levels on average` : null;
}

export async function resizeImage(codec: PixelCodec, job: ResizeJob, hooks: { onDecoded?(width: number, height: number): void } = {}): Promise<ResizeOutcome> {
  const { declared } = job;
  if (!(declared.width > 0 && declared.height > 0)) return unchanged('The image size could not be read from its header.');
  if (declared.width * declared.height > job.maxPixels) return unchanged(`The image is larger than the ${job.maxPixels.toLocaleString('en-US')} pixels that can be resized here.`);
  const fit = fitDimensions(declared.width, declared.height, job.maxDimension);
  if (!fit.changed) return unchanged(`Already ${declared.width} x ${declared.height}, at or below the requested maximum; images are never enlarged.`);

  const decoded = await codec.decode(job.bytes, job.mimeType);
  hooks.onDecoded?.(decoded.width, decoded.height);
  if (decoded.width !== declared.width || decoded.height !== declared.height) return unchanged('The decoded image size differs from its header, so it was left alone.');

  let hasAlpha = false;
  for (let i = 3; i < decoded.rgba.length; i += 4) if (decoded.rgba[i]! < 255) { hasAlpha = true; break; }
  if (hasAlpha && job.mode === 'data') return unchanged('This packed or normal map has transparency that a canvas would corrupt, so it was left unchanged.');

  const resampled = resampleRgba(decoded.rgba, decoded.width, decoded.height, fit.width, fit.height, job.mode);
  const encoded = asEncoded(await codec.encode(resampled, fit.width, fit.height, job.mimeType), job.mimeType).bytes;
  if (encoded.byteLength >= job.bytes.byteLength) return unchanged('Re-encoding would not make the file smaller, so it was left unchanged.');

  const back = await codec.decode(encoded, job.mimeType);
  if (back.width !== fit.width || back.height !== fit.height) return unchanged('The re-encoded image did not read back at the expected size, so it was left unchanged.');
  const problem = verifyRoundTrip(resampled, back.rgba, job.mimeType);
  if (problem) return unchanged(`The round-trip check failed (${problem}), so the original was kept.`);

  return { kind: 'resized', bytes: encoded, mimeType: job.mimeType, width: fit.width, height: fit.height, fromBytes: job.bytes.byteLength, toBytes: encoded.byteLength };
}
function asEncoded(out: Uint8Array | EncodedPixels, requested: string): EncodedPixels {
  return out instanceof Uint8Array ? { bytes: out, mimeType: requested } : out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Encode jobs: optional resize, then the smallest candidate format that stays within the role tolerances
// ---------------------------------------------------------------------------------------------------------------------

export interface EncodeJob {
  bytes: Uint8Array;
  mimeType: ImageMime;
  /** Resize first when set (never enlarges). */
  maxDimension: number | null;
  mode: ResampleMode;
  roles: readonly Role[];
  alphaUses: readonly AlphaUse[];
  allowed: readonly ImageType[];
  declared: { width: number; height: number };
  maxPixels: number;
}

export type EncodeOutcome =
  | { kind: 'encoded'; bytes: Uint8Array; mimeType: ImageType; width: number; height: number; measured: Result; fromBytes: number; fromMime: ImageMime; webpUnavailable?: true }
  | { kind: 'unchanged'; reason: string; webpUnavailable?: true };

interface Tried extends Candidate { data: Uint8Array; spec: ImageType }

/**
 * Candidates: the source format again (only when the image was resized), then JPEG and WebP per candidatePlan.
 * WebP "lossless" is not attempted: canvas has no lossless flag, so it could not be requested honestly.
 * A candidate whose real MIME type differs from the requested one (Safari answers PNG for WebP) is discarded.
 */
export async function encodeImage(codec: PixelCodec, job: EncodeJob, hooks: { onDecoded?(width: number, height: number): void } = {}): Promise<EncodeOutcome> {
  const { declared } = job;
  const none = (reason: string, webpUnavailable?: true): EncodeOutcome => (webpUnavailable ? { kind: 'unchanged', reason, webpUnavailable } : { kind: 'unchanged', reason });
  if (!(declared.width > 0 && declared.height > 0)) return none('The image size could not be read from its header.');
  if (declared.width * declared.height > job.maxPixels) return none(`The image is larger than the ${job.maxPixels.toLocaleString('en-US')} pixels that can be re-encoded here.`);
  const fit = job.maxDimension === null ? { width: declared.width, height: declared.height, changed: false } : fitDimensions(declared.width, declared.height, job.maxDimension);

  const decoded = await codec.decode(job.bytes, job.mimeType);
  hooks.onDecoded?.(decoded.width, decoded.height);
  if (decoded.width !== declared.width || decoded.height !== declared.height) return none('The decoded image size differs from its header, so it was left alone.');

  const opaque = alphaUnused(decoded.rgba);
  if (fit.changed && !opaque && job.mode === 'data') return none('This packed or normal map has transparency that a canvas would corrupt, so it was left unchanged.');
  // The resize is the intended change; the encode tolerance applies to the encode step only, so measure against the resampled pixels.
  const source = fit.changed ? resampleRgba(decoded.rgba, decoded.width, decoded.height, fit.width, fit.height, job.mode) : decoded.rgba;
  const roles = job.roles;
  const tried: Tried[] = [];
  let webpUnavailable: true | undefined;

  const run = async (spec: ImageType, quality: number | undefined): Promise<Tried | null | 'mismatch'> => {
    const out = asEncoded(await codec.encode(source, fit.width, fit.height, spec, quality), spec);
    if (out.mimeType !== spec) { if (spec === 'image/webp') webpUnavailable = true; return 'mismatch'; }
    const back = await codec.decode(out.bytes, spec);
    const measured: Result = back.width !== fit.width || back.height !== fit.height
      ? { ok: false, meanError: 0, p99Error: 0, reason: 'The re-encoded image did not read back at the expected size.' }
      : measure({ width: fit.width, height: fit.height, data: source }, { width: back.width, height: back.height, data: back.rgba }, roles, job.alphaUses);
    return { mimeType: spec, bytes: out.bytes.byteLength, measured, data: out.bytes, spec };
  };

  if (fit.changed) {
    // Same format as the source, as the plain resize does it, with its own round-trip check.
    const spec: ImageType = job.mimeType;
    const out = asEncoded(await codec.encode(source, fit.width, fit.height, spec, spec === 'image/jpeg' ? TOLERANCE.jpegQuality : undefined), spec);
    if (out.mimeType === spec) {
      const back = await codec.decode(out.bytes, spec);
      const problem = back.width !== fit.width || back.height !== fit.height ? 'the re-encoded image did not read back at the expected size' : verifyRoundTrip(source, back.rgba, job.mimeType);
      tried.push({ mimeType: spec, bytes: out.bytes.byteLength, measured: { ok: problem === null, meanError: 0, p99Error: 0, ...(problem ? { reason: `The round-trip check failed (${problem})` } : {}) }, data: out.bytes, spec });
    }
  }

  let failedType: ImageType | null = null;
  for (const plan of candidatePlan(job.allowed, opaque)) {
    if (plan.quality === 'lossless' || plan.mimeType === failedType) continue;
    const t = await run(plan.mimeType, plan.quality);
    if (t === 'mismatch') { failedType = plan.mimeType; continue; }
    if (!t) continue;
    tried.push(t);
    if (!t.measured.ok) failedType = plan.mimeType; // qualities run high to low, so lower ones can only be worse
  }

  const choice = chooseCandidate(job.bytes.byteLength, tried);
  if (!choice.chosen) {
    const notes = [!opaque && job.allowed.includes('image/jpeg') ? 'alpha is used, so JPEG was not tried' : '', webpUnavailable ? 'WebP is not available in this browser' : ''].filter(Boolean);
    return none(choice.reason + (notes.length ? `; ${notes.join('; ')}` : ''), webpUnavailable);
  }
  const best = choice.chosen;
  return { kind: 'encoded', bytes: best.data, mimeType: best.spec, width: fit.width, height: fit.height, measured: best.measured, fromBytes: job.bytes.byteLength, fromMime: job.mimeType, ...(webpUnavailable ? { webpUnavailable } : {}) };
}