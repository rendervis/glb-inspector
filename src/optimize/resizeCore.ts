// Resizes one encoded image using an injected codec (the browser's canvas in the worker, fakes in tests).
// Safe by construction: whenever the result could be damaged or pointless, the image is left unchanged WITH A REASON.
import { fitDimensions, resampleRgba, type ResampleMode } from './resample';
import { TOLERANCE } from './resizeTolerances';

export interface DecodedPixels {
  width: number;
  height: number;
  /** Straight (not premultiplied) RGBA, as the codec could read it. */
  rgba: Uint8ClampedArray;
}

export interface PixelCodec {
  decode(bytes: Uint8Array, mimeType: ImageMime): Promise<DecodedPixels>;
  encode(rgba: Uint8ClampedArray, width: number, height: number, mimeType: ImageMime): Promise<Uint8Array>;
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
  const encoded = await codec.encode(resampled, fit.width, fit.height, job.mimeType);
  if (encoded.byteLength >= job.bytes.byteLength) return unchanged('Re-encoding would not make the file smaller, so it was left unchanged.');

  const back = await codec.decode(encoded, job.mimeType);
  if (back.width !== fit.width || back.height !== fit.height) return unchanged('The re-encoded image did not read back at the expected size, so it was left unchanged.');
  const problem = verifyRoundTrip(resampled, back.rgba, job.mimeType);
  if (problem) return unchanged(`The round-trip check failed (${problem}), so the original was kept.`);

  return { kind: 'resized', bytes: encoded, mimeType: job.mimeType, width: fit.width, height: fit.height, fromBytes: job.bytes.byteLength, toBytes: encoded.byteLength };
}