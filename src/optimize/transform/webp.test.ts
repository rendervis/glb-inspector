// WebP and MIME changes in the transform: PNG to JPEG, PNG or JPEG to WebP, EXT_texture_webp required and only when used.
// **Validates: Requirements 6.1, 6.5**
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { digestBytes } from '../digest';
import { compareBuffers, expectedFromTransformReport, NO_CHANGES, type ExpectedChanges } from '../semantics';
import { optimizeGlb } from './index';
import type { ResizedImage, TransformReport } from './types';
import type { Json } from './glbIO';
import { fixture, imageBytesOf, jsonOf, validatorErrors } from './testKit';

const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const asArray = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);

let webp: ResizedImage, jpeg: ResizedImage, original0: Uint8Array;
async function replacement(kind: 'webp' | 'jpeg' | 'png', from: Uint8Array): Promise<ResizedImage> {
  const s = sharp(from).resize(8, 8);
  const buf = await (kind === 'webp' ? s.webp({ quality: 80 }) : kind === 'jpeg' ? s.jpeg({ quality: 80 }) : s.png()).toBuffer();
  return { bytes: new Uint8Array(buf), mimeType: `image/${kind}`, width: 8, height: 8, fromBytes: from.byteLength };
}
async function run(input: Uint8Array, images: Map<number, ResizedImage>, extra: { dedup?: boolean; prune?: boolean } = {}) {
  const r = await optimizeGlb(input, { dedup: extra.dedup ?? false, prune: extra.prune ?? false, resizedImages: images });
  if (!r.ok) throw new Error(r.error.message);
  return r;
}
const expectedOf = (report: TransformReport, images: Map<number, ResizedImage>): ExpectedChanges =>
  expectedFromTransformReport(report.resizedImages.map((r) => ({ ...r, digest: digestBytes(images.get(r.index)!.bytes) })));

beforeAll(async () => {
  original0 = imageBytesOf(fixture(), 0);
  webp = await replacement('webp', original0);
  jpeg = await replacement('jpeg', original0);
});

describe('PNG to JPEG', () => {
  it('sets the MIME type, reports from/to, and passes the comparison with the expected changes', async () => {
    const images = new Map([[0, jpeg]]);
    const r = await run(fixture(), images);
    const json = jsonOf(r.output) as { images: Array<{ mimeType: string }> };
    expect(json.images[0]!.mimeType).toBe('image/jpeg');
    expect(r.report.resizedImages).toEqual([{ index: 0, fromBytes: original0.byteLength, toBytes: jpeg.bytes.byteLength, toSize: [8, 8], fromMime: 'image/png', toMime: 'image/jpeg' }]);
    expect(asArray(jsonOf(r.output).extensionsUsed)).not.toContain('EXT_texture_webp');
    const expected = expectedOf(r.report, images);
    expect(expected.addedExtensions).toEqual([]);
    expect(compareBuffers(ab(fixture()), ab(r.output), expected).allPreserved).toBe(true);
    expect(compareBuffers(ab(fixture()), ab(r.output), NO_CHANGES).allPreserved).toBe(false);
    expect(await validatorErrors(r.output)).toBe(0);
  });
});

describe('WebP replacement', () => {
  it('declares EXT_texture_webp used and required, and the copy passes only when the addition is listed', async () => {
    const images = new Map([[0, webp]]);
    const r = await run(fixture(), images);
    const json = jsonOf(r.output);
    expect(asArray(json.extensionsUsed)).toContain('EXT_texture_webp');
    expect(asArray(json.extensionsRequired)).toContain('EXT_texture_webp');
    expect(r.report.resizedImages[0]).toMatchObject({ fromMime: 'image/png', toMime: 'image/webp' });
    expect(imageBytesOf(r.output, 0)).toEqual(webp.bytes);
    const expected = expectedOf(r.report, images);
    expect(expected.addedExtensions).toEqual(['EXT_texture_webp']);
    expect(compareBuffers(ab(fixture()), ab(r.output), expected).allPreserved).toBe(true);
    expect(compareBuffers(ab(fixture()), ab(r.output), { ...expected, addedExtensions: [] }).allPreserved).toBe(false);
    expect(await validatorErrors(r.output)).toBe(0);
  });

  it('an image swapped for a different one is still caught when the textures use only the WebP source', async () => {
    const images = new Map([[0, webp]]);
    const r = await run(fixture(), images);
    const other = await replacement('webp', imageBytesOf(fixture(), 1));
    const wrong = expectedFromTransformReport([{ index: 0, digest: digestBytes(other.bytes), toBytes: other.bytes.byteLength, toSize: [8, 8], toMime: 'image/webp' }]);
    expect(compareBuffers(ab(fixture()), ab(r.output), wrong).allPreserved).toBe(false);
  });

  it('round trip: a WebP texture through dedup and prune stays byte-identical and keeps the extension', async () => {
    const first = await run(fixture(), new Map([[0, webp]]));
    const second = await run(first.output, new Map(), { dedup: true, prune: true });
    const json = jsonOf(second.output) as Json & { images: Array<{ mimeType: string }>; textures: Array<{ extensions?: Record<string, unknown> }> };
    expect(asArray(json.extensionsUsed)).toContain('EXT_texture_webp');
    expect(asArray(json.extensionsRequired)).toContain('EXT_texture_webp');
    const webpIndex = json.images.findIndex((i) => i.mimeType === 'image/webp');
    expect(webpIndex).toBeGreaterThanOrEqual(0);
    expect(imageBytesOf(second.output, webpIndex)).toEqual(webp.bytes);
    expect(json.textures.some((t) => t.extensions?.EXT_texture_webp)).toBe(true);
    expect(await validatorErrors(second.output)).toBe(0);
  });

  it('the extension is not declared when no WebP image remains', async () => {
    const first = await run(fixture(), new Map([[0, webp]]));
    const back = await replacement('png', webp.bytes);
    const second = await run(first.output, new Map([[0, back]]));
    const json = jsonOf(second.output);
    expect(asArray(json.extensionsUsed)).not.toContain('EXT_texture_webp');
    expect(asArray(json.extensionsRequired)).not.toContain('EXT_texture_webp');
    expect(second.report.resizedImages[0]).toMatchObject({ fromMime: 'image/webp', toMime: 'image/png' });
  });
});

describe('guards', () => {
  it('refuses bytes whose real type differs from the declared MIME type', async () => {
    const r = await optimizeGlb(fixture(), { dedup: false, prune: false, resizedImages: new Map([[0, { ...webp, mimeType: 'image/jpeg' }]]) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/not image\/jpeg data/);
  });
  it('refuses a replacement that is not the image that was encoded, or whose declared size is wrong', async () => {
    const a = await optimizeGlb(fixture(), { dedup: false, prune: false, resizedImages: new Map([[0, { ...webp, fromBytes: original0.byteLength + 1 }]]) });
    expect(a.ok).toBe(false);
    const b = await optimizeGlb(fixture(), { dedup: false, prune: false, resizedImages: new Map([[0, { ...webp, width: 9 }]]) });
    expect(b.ok).toBe(false);
  });
});
