import { describe, expect, it, vi } from 'vitest';
import { encodeImage, type DecodedPixels, type EncodedPixels, type EncodeJob, type PixelCodec } from './resizeCore';
import type { ImageType } from '../profiles/types';

interface Behaviour {
  /** Size of the encoded bytes by type and quality. */
  size?: (mime: ImageType, quality: number | undefined) => number;
  /** Damage done to the pixels by the lossy encoder. */
  damage?: (mime: ImageType, quality: number | undefined, rgba: Uint8ClampedArray) => void;
  /** The MIME the "browser" really produces. */
  actual?: (mime: ImageType) => string;
}

/** Fake codec: encoded buffers are opaque, the decoded pixels are remembered per buffer. */
function fake(b: Behaviour = {}) {
  const store = new WeakMap<Uint8Array, DecodedPixels>();
  const sizeOf = b.size ?? ((m, q) => (m === 'image/png' ? 5000 : Math.round(1000 * (q ?? 1))));
  const codec = {
    decode: vi.fn(async (bytes: Uint8Array) => {
      const d = store.get(bytes);
      if (!d) throw new Error('unknown bytes');
      return { ...d, rgba: new Uint8ClampedArray(d.rgba) };
    }),
    encode: vi.fn(async (rgba: Uint8ClampedArray, width: number, height: number, mime: ImageType, quality?: number): Promise<EncodedPixels> => {
      const copy = new Uint8ClampedArray(rgba);
      b.damage?.(mime, quality, copy);
      const bytes = new Uint8Array(sizeOf(mime, quality));
      store.set(bytes, { width, height, rgba: copy });
      return { bytes, mimeType: b.actual?.(mime) ?? mime };
    }),
  } satisfies PixelCodec;
  const source = (width: number, height: number, rgba: Uint8ClampedArray, length = 20000) => {
    const bytes = new Uint8Array(length);
    store.set(bytes, { width, height, rgba });
    return bytes;
  };
  return { codec, source };
}

function photo(w: number, h: number, alpha = () => 255) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set([(x * 255) / w, (y * 255) / h, 90, alpha()], (y * w + x) * 4);
  return rgba;
}

const job = (bytes: Uint8Array, w: number, h: number, over: Partial<EncodeJob> = {}): EncodeJob => ({
  bytes, mimeType: 'image/png', maxDimension: null, mode: 'color', roles: ['color'], alphaUses: [{ mode: 'OPAQUE', cutoff: 0.5 }],
  allowed: ['image/png', 'image/jpeg'], declared: { width: w, height: h }, maxPixels: 16_777_216, ...over,
});

describe('encodeImage', () => {
  it('chooses the smallest JPEG within tolerance for an opaque photo-like image', async () => {
    const { codec, source } = fake({ damage: (m, _q, rgba) => { if (m === 'image/jpeg') for (let i = 0; i < rgba.length; i += 4) rgba[i] = Math.min(255, rgba[i]! + 1); } });
    const r = await encodeImage(codec, job(source(32, 32, photo(32, 32)), 32, 32));
    expect(r).toMatchObject({ kind: 'encoded', mimeType: 'image/jpeg', fromMime: 'image/png', fromBytes: 20000, width: 32, height: 32 });
    if (r.kind === 'encoded') { expect(r.bytes.byteLength).toBe(700); expect(r.measured.ok).toBe(true); }
  });

  it('never offers JPEG when the alpha channel is used', async () => {
    const { codec, source } = fake();
    let n = 0;
    const rgba = photo(16, 16, () => (n++ % 2 ? 255 : 128));
    const r = await encodeImage(codec, job(source(16, 16, rgba), 16, 16, { alphaUses: [{ mode: 'BLEND', cutoff: 0.5 }] }));
    expect(codec.encode.mock.calls.some((c) => c[3] === 'image/jpeg')).toBe(false);
    expect(r.kind).toBe('unchanged');
  });

  it('discards a candidate whose real MIME type differs and reports WebP as unavailable', async () => {
    const { codec, source } = fake({ actual: (m) => (m === 'image/webp' ? 'image/png' : m), size: (m) => (m === 'image/webp' ? 100 : 5000) });
    const r = await encodeImage(codec, job(source(16, 16, photo(16, 16)), 16, 16, { allowed: ['image/png', 'image/webp'] }));
    expect(r).toMatchObject({ kind: 'unchanged', webpUnavailable: true });
    // Only the first WebP request is made: the rest would answer the same.
    expect(codec.encode.mock.calls.filter((c) => c[3] === 'image/webp')).toHaveLength(1);
  });

  it('uses WebP when it is real and allowed, and skips lossless', async () => {
    const { codec, source } = fake({ size: (m, q) => (m === 'image/webp' ? Math.round(500 * (q ?? 1)) : 5000) });
    const r = await encodeImage(codec, job(source(16, 16, photo(16, 16)), 16, 16, { allowed: ['image/png', 'image/webp'] }));
    expect(r).toMatchObject({ kind: 'encoded', mimeType: 'image/webp' });
    expect(codec.encode.mock.calls.every((c) => c[4] !== undefined)).toBe(true);
  });

  it('rejects a JPEG of a normal map by angle', async () => {
    const w = 16, h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) rgba.set([128, 128, 255, 255], i * 4);
    const { codec, source } = fake({ damage: (m, _q, d) => { if (m === 'image/jpeg') for (let i = 0; i < d.length; i += 4) { d[i] = 160; d[i + 1] = 100; } } });
    const r = await encodeImage(codec, job(source(w, h, rgba), w, h, { roles: ['normal'] }));
    expect(r.kind).toBe('unchanged');
    if (r.kind === 'unchanged') expect(r.reason).toContain('normal angle');
  });

  it('stops trying lower qualities once one fails', async () => {
    const { codec, source } = fake({ damage: (m, q, d) => { if (m === 'image/jpeg' && (q ?? 1) < 0.9) for (let i = 0; i < d.length; i += 4) d[i] = Math.max(0, d[i]! - 60); } });
    const r = await encodeImage(codec, job(source(16, 16, photo(16, 16)), 16, 16));
    expect(codec.encode.mock.calls.filter((c) => c[3] === 'image/jpeg').map((c) => c[4])).toEqual([0.92, 0.85]);
    expect(r).toMatchObject({ kind: 'encoded', mimeType: 'image/jpeg' });
    if (r.kind === 'encoded') expect(r.bytes.byteLength).toBe(920);
  });

  it('measures a resize + encode against the resampled source, not the original', async () => {
    const { codec, source } = fake({ size: (m) => (m === 'image/png' ? 4000 : 800) });
    const r = await encodeImage(codec, job(source(64, 64, photo(64, 64), 30000), 64, 64, { maxDimension: 32 }));
    expect(r).toMatchObject({ kind: 'encoded', mimeType: 'image/jpeg', width: 32, height: 32 });
    // The source format at the target size was also tried.
    expect(codec.encode.mock.calls.some((c) => c[3] === 'image/png' && c[1] === 32)).toBe(true);
    // Every candidate was encoded from the same 32 x 32 pixels.
    expect(codec.encode.mock.calls.every((c) => c[1] === 32 && c[2] === 32)).toBe(true);
  });

  it('returns unchanged with a reason when nothing is smaller', async () => {
    const { codec, source } = fake({ size: () => 30000 });
    const r = await encodeImage(codec, job(source(16, 16, photo(16, 16)), 16, 16));
    expect(r).toMatchObject({ kind: 'unchanged' });
    if (r.kind === 'unchanged') expect(r.reason).toContain('no smaller encoding');
  });

  it('refuses images above the pixel cap without decoding', async () => {
    const { codec, source } = fake();
    const r = await encodeImage(codec, job(source(16, 16, photo(16, 16)), 16, 16, { maxPixels: 10 }));
    expect(r.kind).toBe('unchanged');
    expect(codec.decode).not.toHaveBeenCalled();
  });
});
