import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { limitValue } from './limits';
import { preflightGlb, type ImageHeaderReader } from './preflight';

/** A PNG header that only declares a size; no pixel data exists. */
function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(8, 13);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}
const noImages: ImageHeaderReader = () => null;
const asset = { version: '2.0' };

function meshJson(verts: number, idx: number | null, extra: Record<string, unknown> = {}) {
  return {
    asset,
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, ...(idx === null ? {} : { indices: 1 }) }] }],
    accessors: [{ count: verts }, ...(idx === null ? [] : [{ count: idx }])],
    ...extra,
  };
}
const has = (r: ReturnType<typeof preflightGlb>, limit: string, kind?: string) => r.violations.some((v) => v.limit === limit && (!kind || v.kind === kind));

describe('preflight estimates', () => {
  it('equals declared totals and is checked against the limits', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 10_000_000 }), fc.integer({ min: 0, max: 40_000_000 }), (v, i) => {
      const r = preflightGlb(meshJson(v, i), 1000, noImages);
      expect(r.estimates.vertices).toBe(v);
      expect(r.estimates.indices).toBe(i);
      expect(has(r, 'maxVertices', 'exceeds')).toBe(v > limitValue('maxVertices'));
      expect(has(r, 'maxIndices', 'exceeds')).toBe(i > limitValue('maxIndices'));
    }));
  });
  it('counts rendered triangles with node reuse', () => {
    const json = { ...meshJson(3, 3), nodes: [{ children: [1, 2] }, { mesh: 0, children: [3] }, { children: [3] }, { mesh: 0 }], scenes: [{ nodes: [0] }] };
    const r = preflightGlb(json, 100, noImages);
    expect(r.estimates.renderedTriangles).toBe(1 /*node1*/ + 1 * 2 /*node3 reached twice*/);
  });
  it('rejects excessive instancing without allocating', () => {
    const json = meshJson(3, 3);
    json.nodes = [{ mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } } }] as never;
    (json.accessors as unknown[]).push({ count: 5_000_000_000 });
    const r = preflightGlb(json, 100, noImages);
    expect(has(r, 'maxInstancesPerNode', 'exceeds')).toBe(true);
    expect(has(r, 'maxRenderedTriangles', 'exceeds')).toBe(true);
  });
  it('uses header-only image dimensions', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 40000 }), fc.integer({ min: 1, max: 40000 }), (w, h) => {
      const json = { asset, images: [{ bufferView: 0 }], textures: [{ source: 0 }], materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }] };
      const r = preflightGlb(json, 100, () => pngHeader(w, h));
      expect(has(r, 'maxImageSide', 'exceeds')).toBe(Math.max(w, h) > limitValue('maxImageSide'));
      expect(r.estimates.decodedTextureBytes).toBe(Math.ceil(w * h * 4 * (4 / 3)));
    }));
  });
  it('rejects many moderate textures through the aggregate limit', () => {
    const n = 40;
    const json = {
      asset, images: Array.from({ length: n }, () => ({ bufferView: 0 })),
      textures: Array.from({ length: n }, (_, i) => ({ source: i })),
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    };
    const r = preflightGlb(json, 100, () => pngHeader(4096, 4096)); // each is 4096 px (allowed), together ~ 850 MiB
    expect(has(r, 'maxImageSide')).toBe(false);
    expect(has(r, 'maxDecodedTextureBytes', 'exceeds')).toBe(true);
  });
  it('counts a texture used by several slots once per reference', () => {
    const json = {
      asset, images: [{ bufferView: 0 }], textures: [{ source: 0 }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } }, normalTexture: { index: 0 } }],
    };
    const r = preflightGlb(json, 100, () => pngHeader(100, 100));
    expect(r.estimates.decodedTextureBytes).toBe(Math.ceil(100 * 100 * 4 * (4 / 3)) * 3);
  });
});

describe('preflight is total and cheap', () => {
  it('never throws on arbitrary JSON', () => {
    fc.assert(fc.property(fc.jsonValue(), (value) => {
      const json = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : { v: value };
      expect(() => preflightGlb(json, 10, noImages)).not.toThrow();
    }));
  });
  it('terminates on node cycles and reports one', () => {
    fc.assert(fc.property(fc.array(fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 4 }), { minLength: 1, maxLength: 10 }), (kids) => {
      const json = { asset, scenes: [{ nodes: [0] }], nodes: kids.map((children) => ({ children })) };
      const r = preflightGlb(json, 10, noImages);
      expect(Array.isArray(r.violations)).toBe(true);
    }));
    const r = preflightGlb({ asset, scenes: [{ nodes: [0] }], nodes: [{ children: [1] }, { children: [0] }] }, 10, noImages);
    expect(r.violations.find((v) => v.limit === 'maxNodeDepth')?.detail).toContain('cycle');
  });
  it('rejects deep hierarchies and large node counts', () => {
    const depth = limitValue('maxNodeDepth') + 5;
    const chain = Array.from({ length: depth }, (_, i) => ({ children: i + 1 < depth ? [i + 1] : [] }));
    expect(has(preflightGlb({ asset, scenes: [{ nodes: [0] }], nodes: chain }, 10, noImages), 'maxNodeDepth', 'exceeds')).toBe(true);
    const many = Array.from({ length: limitValue('maxNodes') + 1 }, () => ({}));
    expect(has(preflightGlb({ asset, nodes: many }, 10, noImages), 'maxNodes', 'exceeds')).toBe(true);
  });
  it('rejects file and JSON sizes', () => {
    expect(has(preflightGlb({ asset }, limitValue('maxFileBytes') + 1, noImages), 'maxFileBytes', 'exceeds')).toBe(true);
    expect(has(preflightGlb({ asset }, 10, noImages, limitValue('maxJsonBytes') + 1), 'maxJsonBytes', 'exceeds')).toBe(true);
  });
});

describe('indeterminate estimates are refused, one example per cause', () => {
  it('KTX2 image', () => {
    const ktx = new Uint8Array(40);
    ktx.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb], 0);
    const r = preflightGlb({ asset, images: [{ bufferView: 0 }] }, 10, () => ktx);
    expect(has(r, 'maxDecodedTextureBytes', 'indeterminate')).toBe(true);
  });
  it('Draco primitive', () => {
    const json = meshJson(3, 3);
    (json.meshes[0]!.primitives[0] as Record<string, unknown>).extensions = { KHR_draco_mesh_compression: {} };
    expect(has(preflightGlb(json, 10, noImages), 'maxVertices', 'indeterminate')).toBe(true);
  });
  it('meshopt buffer view', () => {
    const json = { ...meshJson(3, 3), bufferViews: [{ extensions: { EXT_meshopt_compression: {} } }] };
    expect(has(preflightGlb(json, 10, noImages), 'maxIndices', 'indeterminate')).toBe(true);
  });
  it('unreadable image header', () => {
    expect(has(preflightGlb({ asset, images: [{ bufferView: 0 }] }, 10, () => new Uint8Array([1, 2, 3])), 'maxImageSide', 'indeterminate')).toBe(true);
    expect(has(preflightGlb({ asset, images: [{ bufferView: 0 }] }, 10, () => null), 'maxImageSide', 'indeterminate')).toBe(true);
  });
  it('missing accessor count', () => {
    const json = meshJson(3, 3);
    json.accessors = [{}, { count: 3 }] as never;
    expect(has(preflightGlb(json, 10, noImages), 'maxVertices', 'indeterminate')).toBe(true);
  });
});