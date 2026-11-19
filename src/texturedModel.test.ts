import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshStandardMaterial, SRGBColorSpace, type Mesh } from 'three';
import { CHECKER_COLORS, buildCheckerPng, buildTexturedCubeGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { decodePng, encodePng } from '../scripts/pngTools.mjs';
import { analyzeGlb } from './analysis';
import { disposeObject3D } from './dispose';
import { createGltfParser } from './gltfParse';
import { trackResources } from './testUtils';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pixel = (image: { width: number; rgba: Uint8Array }, x: number, y: number) => [...image.rgba.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];

describe('PNG tools', () => {
  it('round-trips pixels and detects corruption', () => {
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 10, 20, 30, 40]);
    const decoded = decodePng(encodePng(2, 2, rgba));
    expect([decoded.width, decoded.height]).toEqual([2, 2]);
    expect([...decoded.rgba]).toEqual([...rgba]);
    const broken = Uint8Array.from(encodePng(2, 2, rgba));
    broken[broken.length - 20] ^= 0xff;
    expect(() => decodePng(broken)).toThrow(/CRC|Unexpected|filter/);
  });

  it('the checker texture has the documented pattern', () => {
    const image = decodePng(buildCheckerPng());
    expect([image.width, image.height]).toEqual([32, 32]);
    expect(pixel(image, 1, 1)).toEqual([255, 255, 255]); // marker
    expect(pixel(image, 20, 2)).toEqual(CHECKER_COLORS.teal);
    expect(pixel(image, 10, 2)).toEqual(CHECKER_COLORS.pink);
  });
});

describe('textured cube fixture (embedded PNG)', () => {
  it('is a valid self-contained GLB with no external references', () => {
    const analysis = analyzeGlb(toArrayBuffer(buildTexturedCubeGlb()));
    expect(analysis.kind).toBe('ok');
    if (analysis.kind !== 'ok') return;
    expect(analysis.container.json.images).toEqual([{ bufferView: 4, mimeType: 'image/png' }]);
  });

  // Node has no image decoder and no self, so those two globals are stubbed. Everything else (GLTFLoader, the blob: URL
  // for the embedded image, the blocking URL manager) is real. Actual decoding/rendering is checked in the browser.
  it('loads through the real GLTFLoader, extracts the embedded PNG intact and requests nothing but blob: URLs', async () => {
    const bitmap = { width: 32, height: 32, close: vi.fn() };
    const decoded: Array<Promise<ArrayBuffer>> = [];
    vi.stubGlobal('self', globalThis); // GLTFLoader reads self.URL when it turns an embedded image into a blob: URL
    vi.stubGlobal('createImageBitmap', vi.fn(async (blob: Blob) => { decoded.push(blob.arrayBuffer()); return bitmap; }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const { scene } = await createGltfParser()(toArrayBuffer(buildTexturedCubeGlb()));

    let mesh: Mesh | undefined;
    scene.traverse((o) => { if ((o as Mesh).isMesh) mesh = o as Mesh; });
    const material = mesh!.material as MeshStandardMaterial;
    expect(material).toBeInstanceOf(MeshStandardMaterial);
    expect(material.map).not.toBeNull();
    expect(material.map!.image).toBe(bitmap);
    expect(material.map!.colorSpace).toBe(SRGBColorSpace);
    expect(mesh!.geometry.getAttribute('uv').count).toBe(24);

    const embedded = new Uint8Array(await decoded[0]!);
    expect([...embedded]).toEqual([...buildCheckerPng()]);
    for (const [input] of fetchSpy.mock.calls) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      expect(url.startsWith('blob:'), url).toBe(true);
    }

    const tracker = trackResources(scene);
    disposeObject3D(scene);
    expect(tracker.all()).toEqual(tracker.resources.map(() => 1));
    expect(tracker.resources.length).toBeGreaterThanOrEqual(3); // geometry, material, texture
  });
});