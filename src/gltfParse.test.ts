import { afterEach, describe, expect, it, vi } from 'vitest';
import { Box3, FileLoader, Mesh, Vector3 } from 'three';
import {
  buildDenseSideTableGlb,
  buildGlbWithExternalReferences,
  buildSideTableGlb,
  toArrayBuffer,
} from '../scripts/glbBuilder.mjs';
import { analyzeGlb } from './analysis';
import { createBlockingManager, createGltfParser } from './gltfParse';
import { BYTES_PER_MIB } from './sizeCheck';

afterEach(() => vi.restoreAllMocks());

describe('sample models', () => {
  it('side table is a valid, self-contained GLB under the default limit', () => {
    const glb = buildSideTableGlb();
    expect(analyzeGlb(toArrayBuffer(glb)).kind).toBe('ok');
    expect(glb.length).toBeLessThan(10 * BYTES_PER_MIB);
  });

  it('dense table is a valid, self-contained GLB over the default limit', () => {
    const glb = buildDenseSideTableGlb();
    expect(analyzeGlb(toArrayBuffer(glb)).kind).toBe('ok');
    expect(glb.length).toBeGreaterThan(10 * BYTES_PER_MIB);
  });
});

describe('createGltfParser with the real GLTFLoader', () => {
  it('parses the side table and keeps node scale and translation (world size 0.6 x 0.74 x 0.6)', async () => {
    const { scene } = await createGltfParser()(toArrayBuffer(buildSideTableGlb()));
    const meshes: Mesh[] = [];
    scene.traverse((o) => { if ((o as Mesh).isMesh) meshes.push(o as Mesh); });
    expect(meshes).toHaveLength(6); // top, shelf, four legs
    const leg = scene.getObjectByName('Leg_FrontLeft')!;
    expect(leg.scale.toArray()).toEqual([0.04, 0.7, 0.04].map((n) => expect.closeTo(n, 5)));
    expect(leg.position.x).toBeCloseTo(-0.27, 5);
    scene.updateMatrixWorld(true);
    const size = new Box3().setFromObject(scene).getSize(new Vector3());
    expect(size.x).toBeCloseTo(0.6, 3);
    expect(size.y).toBeCloseTo(0.74, 3);
    expect(size.z).toBeCloseTo(0.6, 3);
  });

  it('parses the dense over-limit sample', async () => {
    const { scene } = await createGltfParser()(toArrayBuffer(buildDenseSideTableGlb()));
    expect(scene.getObjectByName('CarvedPanel')).toBeDefined();
  });
  // These tests run the real GLTFLoader / FileLoader in Node with fetch observed. They show the guard
  // layers behave as designed; they do not prove anything about a browser (see scripts/verify-browser.mjs).
  it.each([
    ['absolute https URL', 'https://tracker.test/model.bin'],
    ['absolute http URL', 'http://tracker.test/model.bin'],
    ['relative path', 'model.bin'],
    ['file URL', 'file:///C:/model.bin'],
  ])('refuses a %s before GLTFLoader runs and never calls fetch', async (_label, uri) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const glb = buildGlbWithExternalReferences({ bufferUris: [uri] });
    await expect(createGltfParser()(toArrayBuffer(glb))).rejects.toThrow(/external reference/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses external image URLs the same way', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const glb = buildGlbWithExternalReferences({ bufferUris: ['data:application/octet-stream;base64,AAAA'], imageUris: ['https://tracker.test/oak.png'] });
    await expect(createGltfParser()(toArrayBuffer(glb))).rejects.toThrow(/image\[0\]/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('createBlockingManager (layer 3)', () => {
  it('throws for every non-embedded URL, even with an empty base path, and allows data: and blob:', () => {
    const blocked: string[] = [];
    const manager = createBlockingManager((url) => blocked.push(url));
    for (const url of ['https://tracker.test/a.bin', 'http://tracker.test/a.bin', '//tracker.test/a.bin', 'a.bin', '/a.bin', 'file:///C:/a.bin', 'ftp://h/a']) {
      expect(() => manager.resolveURL(url), url).toThrow(/Blocked request/);
    }
    expect(blocked).toHaveLength(7);
    expect(manager.resolveURL('data:application/octet-stream;base64,AAAA')).toMatch(/^data:/);
    expect(manager.resolveURL('blob:null/1234')).toMatch(/^blob:/);
  });

  it('prevents FileLoader from creating any request for an external URL', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const loader = new FileLoader(createBlockingManager());
    expect(() => loader.load('https://tracker.test/model.bin', () => undefined)).toThrow(/Blocked request/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});