// Requirements 14.2, 14.8, 14.9, 14.11: per-axis metres per UV unit, node scale, and the reasons a part is skipped.
import { describe, expect, it } from 'vitest';
import { resolveBuffers } from '../analysis/accessors';
import { readSourceModel } from '../analysis/source';
import { autoMatchSkip, measureUvTarget } from './uvFacts';

type Json = Record<string, unknown>;

/** One quad (two triangles) of `w` x `h` metres in the XY plane, with UVs 0..uvMax on both axes. */
function quad(opts: { w: number; h: number; uvMax?: number; node?: Json; material?: Json | null; texture?: boolean; extraPrim?: Json }) {
  const { w, h, uvMax = 1 } = opts;
  const buf = new ArrayBuffer(92);
  new Float32Array(buf, 0, 12).set([0, 0, 0, w, 0, 0, w, h, 0, 0, h, 0]);
  new Float32Array(buf, 48, 8).set([0, 0, uvMax, 0, uvMax, uvMax, 0, uvMax]);
  new Uint16Array(buf, 80, 6).set([0, 1, 2, 0, 2, 3]);
  const uri = `data:application/octet-stream;base64,${btoa(String.fromCharCode(...new Uint8Array(buf)))}`;
  const material = opts.material === undefined ? { pbrMetallicRoughness: { baseColorTexture: { index: 0 } } } : opts.material;
  const json: Json = {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, ...(opts.node ?? {}) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, ...(material ? { material: 0 } : {}), ...(opts.extraPrim ?? {}) }] }],
    ...(material ? { materials: [material] } : {}),
    ...(opts.texture === false ? {} : { textures: [{ source: 0 }], images: [{ uri: 'x.png' }] }),
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 32 }, { buffer: 0, byteOffset: 80, byteLength: 12 }],
    buffers: [{ byteLength: 92, uri }],
  };
  return { model: readSourceModel(json), buffers: resolveBuffers(json, null) };
}

const measure = (q: ReturnType<typeof quad>, size: { w: number; h: number } | null = { w: 1024, h: 512 }) =>
  measureUvTarget({ model: q.model, buffers: q.buffers, mesh: 0, textureSize: () => size });

describe('measureUvTarget per-axis facts', () => {
  it('reports 2 x 1 m for a 2 x 1 m quad with UVs 0 to 1 (not the isotropic value)', () => {
    const f = measure(quad({ w: 2, h: 1 }));
    expect(f.worldPerUv!.u).toBeCloseTo(2, 6);
    expect(f.worldPerUv!.v).toBeCloseTo(1, 6);
    expect(f.textureSizePx).toEqual({ w: 1024, h: 512 });
  });

  it('texel density is directional: 2 x 1 m, UV 0-1, 4 x 4 texture gives U = 2 and V = 4 px/m', () => {
    const f = measure(quad({ w: 2, h: 1 }), { w: 4, h: 4 });
    expect(f.baseDensity!.u).toBeCloseTo(2, 6);
    expect(f.baseDensity!.v).toBeCloseTo(4, 6);
  });

  it('texel density after an earlier applied scale follows that scale per axis', () => {
    const f = measureUvTarget({ model: quad({ w: 2, h: 1 }).model, buffers: quad({ w: 2, h: 1 }).buffers, mesh: 0, textureSize: () => ({ w: 4, h: 4 }), start: { scaleU: 2, scaleV: 4, rotationDeg: 0, offsetU: 0, offsetV: 0 } });
    expect(f.baseDensity!.u).toBeCloseTo(4, 6);
    expect(f.baseDensity!.v).toBeCloseTo(16, 6);
  });

  it('includes the node scale', () => {
    const f = measure(quad({ w: 1, h: 1, uvMax: 4, node: { scale: [3, 0.5, 1] } }));
    expect(f.worldPerUv!.u).toBeCloseTo(3 / 4, 6);
    expect(f.worldPerUv!.v).toBeCloseTo(0.5 / 4, 6);
  });

  it('divides by an earlier applied scale', () => {
    const f = measureUvTarget({ model: quad({ w: 2, h: 1 }).model, buffers: quad({ w: 2, h: 1 }).buffers, mesh: 0, textureSize: () => null, start: { scaleU: 2, scaleV: 4, rotationDeg: 0, offsetU: 0, offsetV: 0 } });
    expect(f.worldPerUv).toEqual({ u: 1, v: 0.25 });
  });
});

describe('measureUvTarget skip reasons', () => {
  it('has no skip for a tiled part with a readable base-colour texture', () => {
    expect(measure(quad({ w: 2, h: 1, uvMax: 4 })).skip).toBeNull();
  });

  it('skips a baked mapping, except after Edit anyway', () => {
    const f = measure(quad({ w: 2, h: 1 }));
    expect(f.baked).not.toBeNull();
    expect(f.skip?.kind).toBe('baked');
    expect(autoMatchSkip(f, false)?.kind).toBe('baked');
    expect(autoMatchSkip(f, true)).toBeNull();
  });

  it('skips a part with no base-colour texture', () => {
    const f = measure(quad({ w: 2, h: 1, uvMax: 4, material: { pbrMetallicRoughness: {} }, texture: false }));
    expect(f.skip?.kind).toBe('no-base-texture');
    expect(f.textureSizePx).toBeNull();
  });

  it('skips when the texture size is not decodable', () => {
    const f = measure(quad({ w: 2, h: 1, uvMax: 4 }), null);
    expect(f.skip?.kind).toBe('size-undecodable');
    expect(autoMatchSkip(f, true)?.kind).toBe('size-undecodable');
  });

  it('skips a material blocked by Requirement 7 (KHR_texture_transform)', () => {
    const material = { pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { scale: [2, 2] } } } } };
    const f = measure(quad({ w: 2, h: 1, uvMax: 4, material }));
    expect(f.blockReason).not.toBeNull();
    expect(f.skip).toEqual({ kind: 'blocked', reason: f.blockReason });
    expect(autoMatchSkip(f, true)?.kind).toBe('blocked');
  });
});
