// Pure image arithmetic for downscaling. No DOM, no canvas: canvas scaling (drawImage) is browser-dependent and works on
// premultiplied pixels, so only decoding and encoding are left to the browser (see resizeCore.ts).

export type ResampleMode = 'color' | 'data';

/**
 * The size a Max_Dimension gives an image: the longer side becomes exactly `max`, the other keeps the aspect ratio
 * (rounded, at least 1). Never upscales: when `max` is at or above the longer side the size is unchanged.
 */
export function fitDimensions(width: number, height: number, max: number): { width: number; height: number; changed: boolean } {
  const limit = Math.floor(max);
  const longer = Math.max(width, height);
  if (!Number.isFinite(limit) || limit < 1 || limit >= longer) return { width, height, changed: false };
  const scale = limit / longer;
  const w = width >= height ? limit : Math.max(1, Math.round(width * scale));
  const h = height >= width ? limit : Math.max(1, Math.round(height * scale));
  return { width: w, height: h, changed: true };
}

/**
 * Area-average (box) downscale of RGBA pixels. For downscaling every output value is a weighted average of source values,
 * so each output channel lies between the smallest and largest source value of that channel.
 *
 * - 'color': RGB is averaged weighted by alpha (no dark fringes at transparent edges); alpha is averaged on its own.
 * - 'data' : the four channels are averaged independently with equal weights. No weighting, no colour-space conversion,
 *            no renormalisation (normal maps and packed channel maps must not be reinterpreted).
 */
export function resampleRgba(src: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number, mode: ResampleMode): Uint8ClampedArray {
  if (src.length !== sw * sh * 4) throw new Error('Pixel data does not match the stated size.');
  if (dw > sw || dh > sh) throw new Error('Upscaling is not supported.');
  const out = new Uint8ClampedArray(dw * dh * 4);
  const xs = sw / dw, ys = sh / dh;
  for (let dy = 0; dy < dh; dy++) {
    const y0 = dy * ys, y1 = (dy + 1) * ys;
    const sy0 = Math.floor(y0), sy1 = Math.min(sh, Math.ceil(y1));
    for (let dx = 0; dx < dw; dx++) {
      const x0 = dx * xs, x1 = (dx + 1) * xs;
      const sx0 = Math.floor(x0), sx1 = Math.min(sw, Math.ceil(x1));
      let wsum = 0, r = 0, g = 0, b = 0, a = 0, ar = 0, ag = 0, ab = 0, aw = 0;
      for (let y = sy0; y < sy1; y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = sx0; x < sx1; x++) {
          const w = (Math.min(x + 1, x1) - Math.max(x, x0)) * wy;
          if (w <= 0) continue;
          const i = (y * sw + x) * 4;
          const alpha = src[i + 3]!;
          wsum += w;
          r += src[i]! * w; g += src[i + 1]! * w; b += src[i + 2]! * w; a += alpha * w;
          if (mode === 'color') { const wa = w * alpha; aw += wa; ar += src[i]! * wa; ag += src[i + 1]! * wa; ab += src[i + 2]! * wa; }
        }
      }
      const o = (dy * dw + dx) * 4;
      if (mode === 'color' && aw > 0) {
        out[o] = Math.round(ar / aw); out[o + 1] = Math.round(ag / aw); out[o + 2] = Math.round(ab / aw);
      } else {
        out[o] = Math.round(r / wsum); out[o + 1] = Math.round(g / wsum); out[o + 2] = Math.round(b / wsum);
      }
      out[o + 3] = Math.round(a / wsum);
    }
  }
  return out;
}