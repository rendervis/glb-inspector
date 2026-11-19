/**
 * Round-trip tolerances for re-encoding a resized texture, measured in headless Chrome 157 on 10 November 2026
 * (OffscreenCanvas: putImageData -> convertToBlob -> createImageBitmap with premultiplyAlpha 'none' -> getImageData):
 *
 * - Opaque PNG: exact (max error 0 on every channel).
 * - PNG with alpha: alpha exact (max error 0). RGB is NOT exact because canvas stores premultiplied pixels: the error was
 *   up to 16 levels where alpha >= 8 and up to 255 where alpha < 8 (colour that is almost invisible when blended).
 *   The check therefore weights each RGB error by alpha / 255.
 * - JPEG: lossy by nature. Maximum error can be large at hard edges, so it is judged by the mean absolute error.
 *
 * These constants are what the resize core enforces; they are not guesses. Re-measure if the encoder path changes.
 */
export const TOLERANCE = {
  /** Largest allowed absolute difference of any alpha value after a PNG round trip. */
  pngAlpha: 0,
  /** Largest allowed alpha-weighted RGB difference (|d| * alpha / 255) after a PNG round trip. */
  pngRgbWeighted: 2,
  /** Largest allowed absolute RGB difference for a fully opaque PNG (measured: 0). */
  pngOpaqueRgb: 0,
  /** Largest allowed mean absolute difference per channel after a JPEG re-encode. */
  jpegMean: 4,
  /** Canvas JPEG quality used for re-encoding. */
  jpegQuality: 0.92,
} as const;