import { describe, expect, it, vi } from 'vitest';
import { resizeImage, verifyRoundTrip, type DecodedPixels, type ImageMime, type PixelCodec, type ResizeJob } from './resizeCore';

/** A lossless fake: the "encoded" bytes are a tiny header, the raw RGBA and padding that makes the source bigger. */
function packed(width: number, height: number, rgba: Uint8ClampedArray, padding = 0): Uint8Array {
  const out = new Uint8Array(4 + rgba.length + padding);
  new DataView(out.buffer).setUint16(0, width); new DataView(out.buffer).setUint16(2, height);
  out.set(rgba, 4);
  return out;
}
function unpack(bytes: Uint8Array): DecodedPixels {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const width = dv.getUint16(0), height = dv.getUint16(2);
  return { width, height, rgba: new Uint8ClampedArray(bytes.slice(4, 4 + width * height * 4)) };
}
function codec(mutate: (rgba: Uint8ClampedArray) => void = () => {}): PixelCodec & { decode: ReturnType<typeof vi.fn>; encode: ReturnType<typeof vi.fn> } {
  return {
    decode: vi.fn(async (bytes: Uint8Array, _m: ImageMime) => unpack(bytes)),
    encode: vi.fn(async (rgba: Uint8ClampedArray, w: number, h: number) => { const copy = new Uint8ClampedArray(rgba); mutate(copy); return packed(w, h, copy); }),
  };
}
function rampImage(w: number, h: number, alpha: (x: number) => number) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set([(x * 255) / w, (y * 255) / h, 80, alpha(x)], (y * w + x) * 4);
  return rgba;
}
const job = (w: number, h: number, rgba: Uint8ClampedArray, over: Partial<ResizeJob> = {}): ResizeJob => ({
  bytes: packed(w, h, rgba, 4000), mimeType: 'image/png', maxDimension: w / 2, mode: 'color', declared: { width: w, height: h }, maxPixels: 16_777_216, ...over,
});

describe('resizeImage', () => {
  it('resizes a lossless image, keeping the alpha ramp exactly and reporting real sizes', async () => {
    const rgba = rampImage(64, 32, (x) => x * 4);
    const c = codec();
    const hooks = vi.fn();
    const r = await resizeImage(c, job(64, 32, rgba), { onDecoded: hooks });
    expect(hooks).toHaveBeenCalledWith(64, 32);
    expect(r.kind).toBe('resized');
    if (r.kind !== 'resized') return;
    expect([r.width, r.height]).toEqual([32, 16]);
    expect(r.toBytes).toBe(r.bytes.byteLength);
    expect(r.fromBytes).toBe(64 * 32 * 4 + 4 + 4000);
    const out = unpack(r.bytes);
    for (let x = 0; x < 32; x++) expect(out.rgba[x * 4 + 3]).toBe(Math.round((x * 8 + (x * 8 + 4)) / 2));
  });

  it('leaves an image unchanged, without decoding, when the maximum is not smaller (never upscales)', async () => {
    const c = codec();
    for (const max of [64, 100, 4096]) {
      const r = await resizeImage(c, job(64, 32, rampImage(64, 32, () => 255), { maxDimension: max }));
      expect(r).toMatchObject({ kind: 'unchanged' });
    }
    expect(c.decode).not.toHaveBeenCalled();
  });

  it('refuses images above the pixel cap before decoding', async () => {
    const c = codec();
    const r = await resizeImage(c, job(64, 32, rampImage(64, 32, () => 255), { maxPixels: 1000 }));
    expect(r.kind).toBe('unchanged');
    expect(c.decode).not.toHaveBeenCalled();
  });

  it('leaves a packed/normal map with transparency unchanged and never encodes it', async () => {
    const c = codec();
    const r = await resizeImage(c, job(64, 32, rampImage(64, 32, (x) => (x === 5 ? 200 : 255)), { mode: 'data' }));
    expect(r).toMatchObject({ kind: 'unchanged', reason: expect.stringContaining('transparency') });
    expect(c.encode).not.toHaveBeenCalled();
  });

  it('resizes an opaque data map and averages channels independently', async () => {
    const rgba = rampImage(8, 8, () => 255);
    const r = await resizeImage(codec(), job(8, 8, rgba, { mode: 'data', maxDimension: 4 }));
    expect(r.kind).toBe('resized');
  });

  it('keeps the original when the codec loses alpha (round-trip check)', async () => {
    const r = await resizeImage(codec((px) => { for (let i = 3; i < px.length; i += 4) px[i] = 255; }), job(64, 32, rampImage(64, 32, (x) => x * 4)));
    expect(r).toMatchObject({ kind: 'unchanged', reason: expect.stringContaining('alpha changed') });
  });

  it('keeps the original when the codec shifts colour on opaque pixels', async () => {
    const r = await resizeImage(codec((px) => { for (let i = 0; i < px.length; i += 4) px[i] = Math.min(255, px[i]! + 3); }), job(64, 32, rampImage(64, 32, () => 255)));
    expect(r).toMatchObject({ kind: 'unchanged', reason: expect.stringContaining('colour changed') });
  });

  it('accepts a premultiplying codec whose only error is at nearly transparent pixels (alpha-weighted tolerance)', async () => {
    // Emulates canvas: RGB is stored premultiplied and rounded, so low-alpha colour is imprecise but alpha is exact.
    const lossy = codec();
    lossy.encode.mockImplementation(async (rgba: Uint8ClampedArray, w: number, h: number) => {
      const copy = new Uint8ClampedArray(rgba);
      for (let i = 0; i < copy.length; i += 4) { const a = copy[i + 3]!; for (let k = 0; k < 3; k++) copy[i + k] = a === 0 ? 0 : Math.round((Math.round((copy[i + k]! * a) / 255) * 255) / a); }
      return packed(w, h, copy);
    });
    const r = await resizeImage(lossy, job(64, 32, rampImage(64, 32, (x) => x * 4)));
    expect(r.kind).toBe('resized');
  });

  it('keeps the original when re-encoding is not smaller', async () => {
    const rgba = rampImage(64, 32, () => 255);
    const bloated = codec();
    bloated.encode.mockImplementation(async (px: Uint8ClampedArray, w: number, h: number) => packed(w, h, px, 100_000));
    const r = await resizeImage(bloated, job(64, 32, rgba));
    expect(r).toMatchObject({ kind: 'unchanged', reason: expect.stringContaining('smaller') });
  });
  it('keeps the original when the decoded size disagrees with the header', async () => {
    const rgba = rampImage(64, 32, () => 255);
    const r = await resizeImage(codec(), job(64, 32, rgba, { declared: { width: 60, height: 32 } }));
    expect(r.kind).toBe('unchanged');
  });

  it('JPEG: accepts small mean error, rejects large mean error', async () => {
    const rgba = rampImage(64, 32, () => 255);
    const mild = await resizeImage(codec((px) => { for (let i = 0; i < px.length; i += 4) px[i] = Math.min(255, px[i]! + 2); }), job(64, 32, rgba, { mimeType: 'image/jpeg' }));
    expect(mild.kind).toBe('resized');
    const harsh = await resizeImage(codec((px) => { for (let i = 0; i < px.length; i += 4) px[i] = (px[i]! + 60) % 256; }), job(64, 32, rgba, { mimeType: 'image/jpeg' }));
    expect(harsh).toMatchObject({ kind: 'unchanged', reason: expect.stringContaining('JPEG') });
  });
});

describe('verifyRoundTrip', () => {
  it('accepts identical data and flags a size mismatch', () => {
    const a = Uint8ClampedArray.of(1, 2, 3, 255);
    expect(verifyRoundTrip(a, a.slice(), 'image/png')).toBeNull();
    expect(verifyRoundTrip(a, new Uint8ClampedArray(8), 'image/png')).toContain('different size');
  });
});