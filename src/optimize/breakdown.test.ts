// Closing round for 0.5.0, review F3: the size breakdown identifies images by where they are STORED, never by a truncated key.
// A bufferView range referenced twice is one stored range; the same string repeated in the JSON is two stored strings.
import { describe, expect, it } from 'vitest';
import { buildDataUriImageGlb, buildLoungeChairGlb, buildCleanTexturedGlb } from '../../scripts/fixtures.mjs';
import { buildCheckerPng } from '../../scripts/glbBuilder.mjs';
import { parseGlbContainer } from '../glb';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { sizeBreakdown, sizeBreakdownOf } from './reduce';

const PREFIX = 'data:image/png;base64,';
const suffix = 'S'.repeat(64);
const uri = (head: string, len = 200) => PREFIX + head + 'A'.repeat(len - head.length - suffix.length) + suffix;

describe('F3: data: URI images are told apart by their whole text', () => {
  it('two different URIs with the same length and the same last 64 characters are two images, both stored', () => {
    const a = uri('one'), b = uri('two');
    expect(a.length).toBe(b.length);
    expect(a.slice(-64)).toBe(b.slice(-64));
    expect(a).not.toBe(b);
    const r = sizeBreakdown({ images: [{ uri: a }, { uri: b }] }, 5000);
    expect(r).toMatchObject({ imageBytes: a.length + b.length, sharedImages: 0, repeatedInJson: 0, complete: true });
  });
  it('the SAME string repeated in the JSON is stored twice: both copies are counted, and the repeat is reported', () => {
    const a = uri('same');
    const r = sizeBreakdown({ images: [{ uri: a }, { uri: a }] }, 5000);
    expect(r).toMatchObject({ imageBytes: 2 * a.length, sharedImages: 0, repeatedInJson: 1 });
    expect(r.otherBytes).toBe(5000 - 2 * a.length);
    expect(r.notes.join(' ')).toMatch(/stored separately/);
  });
});

describe('F3: a buffer range referenced twice is stored once', () => {
  const json = (images: unknown[], views: unknown[]) => ({ buffers: [{ byteLength: 10_000 }], bufferViews: views, images });
  it('two images pointing at the same bufferView, or at two views of the same bytes, count those bytes once', () => {
    const r = sizeBreakdown(json([{ bufferView: 0 }, { bufferView: 0 }, { bufferView: 1 }], [{ buffer: 0, byteOffset: 100, byteLength: 400 }, { buffer: 0, byteOffset: 100, byteLength: 400 }]), 6000, 10_000);
    expect(r).toMatchObject({ imageBytes: 400, sharedImages: 2, complete: true });
  });
  it('partly overlapping ranges are counted as their union, not as the sum', () => {
    const r = sizeBreakdown(json([{ bufferView: 0 }, { bufferView: 1 }], [{ buffer: 0, byteOffset: 0, byteLength: 300 }, { buffer: 0, byteOffset: 200, byteLength: 300 }]), 6000, 10_000);
    expect(r.imageBytes).toBe(500);
  });
  it('the same offsets in different buffers are different storage', () => {
    const r = sizeBreakdown({ buffers: [{}, {}], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 300 }, { buffer: 1, byteOffset: 0, byteLength: 300 }], images: [{ bufferView: 0 }, { bufferView: 1 }] }, 6000, 10_000);
    expect(r.imageBytes).toBe(600);
  });
  it('a range that runs past the binary chunk is not trusted: the breakdown says it is incomplete', () => {
    const r = sizeBreakdown(json([{ bufferView: 0 }], [{ buffer: 0, byteOffset: 9_900, byteLength: 400 }]), 6000, 10_000);
    expect(r.complete).toBe(false);
    expect(r.notes.join(' ')).toMatch(/past the end/);
  });
});

describe('F3: the figures reconcile with the file', () => {
  it('images + other model data equal the file size, and images never exceed what the file can hold', () => {
    for (const glb of [buildLoungeChairGlb(), buildDataUriImageGlb(), buildCleanTexturedGlb()]) {
      const r = sizeBreakdownOf(glb)!;
      expect(r.imageBytes + r.otherBytes).toBe(r.totalBytes);
      expect(r.totalBytes).toBe(glb.byteLength);
      expect(r.imageBytes).toBeLessThan(r.totalBytes);
      expect(r.complete).toBe(true);
    }
  });
  it('lounge chair: the image bytes are exactly the three stored PNGs (BIN ranges), nothing more', () => {
    const glb = buildLoungeChairGlb();
    const p = parseGlbContainer(toArrayBuffer(glb));
    if (!p.ok) throw new Error('bad');
    const json = p.container.json as { images: Array<{ bufferView: number }>; bufferViews: Array<{ byteLength: number }> };
    const sum = json.images.reduce((n, i) => n + json.bufferViews[i.bufferView]!.byteLength, 0);
    expect(sizeBreakdownOf(glb)!.imageBytes).toBe(sum);
  });
  it('data: URI image: the stored text is the image (its length), and the same file with the image repeated is larger by exactly one more string', () => {
    const one = buildDataUriImageGlb(buildCheckerPng());
    const b1 = sizeBreakdownOf(one)!;
    const p = parseGlbContainer(toArrayBuffer(one));
    if (!p.ok) throw new Error('bad');
    const stored = (p.container.json.images as Array<{ uri: string }>)[0]!.uri.length;
    expect(b1.imageBytes).toBe(stored);
    const doubled = structuredClone(p.container.json) as { images: Array<{ uri: string }> };
    doubled.images.push({ ...doubled.images[0]! });
    const b2 = sizeBreakdown(doubled, b1.totalBytes + stored);
    expect(b2.imageBytes).toBe(2 * stored);
    expect(b2.repeatedInJson).toBe(1);
    expect(b2.imageBytes + b2.otherBytes).toBe(b2.totalBytes);
  });
});