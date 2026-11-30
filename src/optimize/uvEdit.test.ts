import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  IDENTITY_UV, applyUv, applyUvToArray, bakedMappingReason, checkMaterialSlots, checkUvAccessor, checkUvAccessorInJson, uvFactsFromJson, composeMatrix, invertMatrix,
  isFiniteTransform, isIdentityMatrix, isIdentityTransform, lockedScale, repeatSizeOf, scaleForRepeatSize, texelDensityFromArea,
  texelDensityOf, uvAccessorKind, uvMatrix, applyMatrix, type UvTransform,
} from './uvEdit';

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const coord = fc.double({ min: -20, max: 20, noNaN: true });
const scale = fc.double({ min: 0.05, max: 20, noNaN: true });
const transform: fc.Arbitrary<UvTransform> = fc.record({
  scaleU: scale, scaleV: scale, rotationDeg: fc.double({ min: -360, max: 360, noNaN: true }), offsetU: coord, offsetV: coord,
});

describe('applyUv (unit)', () => {
  it('identity leaves a point unchanged', () => {
    expect(applyUv(IDENTITY_UV, 0.3, 0.7)).toEqual([0.3, 0.7]);
    expect(isIdentityTransform(IDENTITY_UV)).toBe(true);
  });
  it('scales about the origin, then offsets', () => {
    const [u, v] = applyUv({ ...IDENTITY_UV, scaleU: 2, scaleV: 3, offsetU: 0.5, offsetV: -1 }, 1, 1);
    expect(u).toBeCloseTo(2.5);
    expect(v).toBeCloseTo(2);
  });
  it('rotates 90 degrees about (0.5, 0.5)', () => {
    const [u, v] = applyUv({ ...IDENTITY_UV, rotationDeg: 90 }, 1, 0.5);
    expect(u).toBeCloseTo(0.5);
    expect(v).toBeCloseTo(1);
  });
  it('writes into a new array and leaves the input alone', () => {
    const src = new Float32Array([0, 0, 1, 1]);
    const out = applyUvToArray({ ...IDENTITY_UV, scaleU: 2 }, src)!;
    expect(Array.from(src)).toEqual([0, 0, 1, 1]);
    expect(Array.from(out)).toEqual([0, 0, 2, 1]);
  });
  it('refuses non-finite transforms and non-finite results', () => {
    expect(isFiniteTransform({ ...IDENTITY_UV, scaleU: NaN })).toBe(false);
    expect(isFiniteTransform({ ...IDENTITY_UV, offsetV: Infinity })).toBe(false);
    expect(applyUvToArray({ ...IDENTITY_UV, rotationDeg: NaN }, [0, 0])).toBeNull();
    expect(applyUvToArray(IDENTITY_UV, [Infinity, 0])).toBeNull();
  });
  it('inverts and composes matrices; singular matrices have no inverse', () => {
    const m = uvMatrix({ scaleU: 2, scaleV: 4, rotationDeg: 30, offsetU: 1, offsetV: 2 });
    expect(isIdentityMatrix(composeMatrix(invertMatrix(m)!, m))).toBe(true);
    expect(invertMatrix(uvMatrix({ ...IDENTITY_UV, scaleU: 0 }))).toBeNull();
  });
});

describe('repeat size, density and lock (unit)', () => {
  it('maps repeat size to scale and back', () => {
    const s = scaleForRepeatSize({ u: 0.5, v: 0.25 }, { u: 2, v: 2 })!;
    expect(s).toEqual({ scaleU: 4, scaleV: 8 });
    expect(repeatSizeOf({ ...IDENTITY_UV, ...s }, { u: 2, v: 2 })).toEqual({ u: 0.5, v: 0.25 });
  });
  it('rejects non-positive or non-finite repeat sizes', () => {
    expect(scaleForRepeatSize({ u: 0, v: 1 }, { u: 1, v: 1 })).toBeNull();
    expect(scaleForRepeatSize({ u: NaN, v: 1 }, { u: 1, v: 1 })).toBeNull();
  });
  it('doubling the scale doubles the texel density', () => {
    expect(texelDensityOf({ ...IDENTITY_UV, scaleU: 2, scaleV: 2 }, { u: 100, v: 50 })).toEqual({ u: 200, v: 100 });
  });
  it('matches the inspection density formula', () => {
    expect(texelDensityFromArea(1, 1, { w: 512, h: 512 })).toBe(512);
    expect(texelDensityFromArea(0, 1, { w: 512, h: 512 })).toBeNull();
  });
  it('keeps the V/U ratio while locked and leaves the other axis free when unlocked', () => {
    const prev = { ...IDENTITY_UV, scaleU: 2, scaleV: 4 };
    expect(lockedScale(prev, 'u', 4, true)).toMatchObject({ scaleU: 4, scaleV: 8 });
    expect(lockedScale(prev, 'v', 2, true)).toMatchObject({ scaleU: 1, scaleV: 2 });
    expect(lockedScale(prev, 'u', 4, false)).toMatchObject({ scaleU: 4, scaleV: 4 });
    expect(lockedScale(prev, 'u', NaN, true)).toBe(prev);
  });
});

describe('baked/atlas heuristic (unit)', () => {
  const plain = { isOcclusionOrLightmapSet: false };
  it('flags packed, non-overlapping 0-1 sets', () => expect(bakedMappingReason({ allInUnitRange: true, hasOverlap: false }, plain)).toBe('packed-0-1'));
  it('flags occlusion/lightmap sets inside 0-1', () => expect(bakedMappingReason({ allInUnitRange: true, hasOverlap: true }, { isOcclusionOrLightmapSet: true })).toBe('second-set-occlusion'));
  it('does not flag overlapping repeated 0-1 sets', () => expect(bakedMappingReason({ allInUnitRange: true, hasOverlap: true }, plain)).toBeNull());
  it('never flags a set with UVs outside 0-1', () => expect(bakedMappingReason({ allInUnitRange: false, hasOverlap: false }, { isOcclusionOrLightmapSet: true })).toBeNull());
});

describe('material slots and accessor kind (unit)', () => {
  it('accepts slots that share the set', () => {
    expect(checkMaterialSlots({ slots: [{ slot: 'baseColorTexture', texCoord: 0, hasTextureTransform: false }] }, 0)).toEqual({ ok: true, uvSet: 0 });
  });
  it('names slots and sets for a mismatch', () => {
    const r = checkMaterialSlots({ slots: [{ slot: 'baseColorTexture', texCoord: 0, hasTextureTransform: false }, { slot: 'occlusionTexture', texCoord: 1, hasTextureTransform: false }] }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('occlusionTexture (set 1)');
  });
  it('blocks on an existing KHR_texture_transform and names it', () => {
    const r = checkMaterialSlots({ slots: [{ slot: 'normalTexture', texCoord: 0, hasTextureTransform: true }] }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/KHR_texture_transform.*normalTexture/);
  });
  it('classifies accessor kinds and names them in the refusal', () => {
    expect(uvAccessorKind({ componentType: 5126 })).toBe('plain-float');
    expect(uvAccessorKind({ componentType: 5123, normalized: true })).toBe('normalized-integer');
    expect(uvAccessorKind({ sparse: true })).toBe('sparse');
    expect(uvAccessorKind({}, { compression: 'draco' })).toBe('draco');
    expect(uvAccessorKind({}, { compression: 'meshopt' })).toBe('meshopt');
    expect(checkUvAccessor('plain-float')).toEqual({ ok: true });
    const q = checkUvAccessor('normalized-integer');
    expect(!q.ok && q.reason).toContain('quantized');
    const d = checkUvAccessor('draco');
    expect(!d.ok && d.reason).toContain('Draco-compressed');
    expect(q).toEqual({ ok: false, reason: 'This UV set is quantized (normalized integers); UV editing works only on plain float UVs.' });
  });
  it('builds facts from glTF JSON for each kind', () => {
    const make = (acc: object, prim: object = {}, views: object[] = [{}]) => ({
      meshes: [{ primitives: [{ attributes: { TEXCOORD_0: 0 }, ...prim }] }],
      accessors: [{ bufferView: 0, count: 3, type: 'VEC2', ...acc }],
      bufferViews: views,
    });
    const kind = (j: unknown) => {
      const f = uvFactsFromJson(j, 0, 0, 0);
      return uvAccessorKind(f.accessor, f.primitive);
    };
    expect(kind(make({ componentType: 5126 }))).toBe('plain-float');
    expect(kind(make({ componentType: 5123, normalized: true }))).toBe('normalized-integer');
    expect(kind(make({ componentType: 5126, sparse: { count: 1 } }))).toBe('sparse');
    expect(kind(make({ componentType: 5126 }, { extensions: { KHR_draco_mesh_compression: {} } }))).toBe('draco');
    expect(kind(make({ componentType: 5126 }, {}, [{ extensions: { EXT_meshopt_compression: {} } }]))).toBe('meshopt');
    expect(checkUvAccessorInJson(make({ componentType: 5126 }), 0, 0, 0)).toEqual({ ok: true });
    const r = checkUvAccessorInJson(make({ componentType: 5121, normalized: true }), 0, 0, 0);
    expect(!r.ok && r.reason).toContain('quantized');
    expect(uvFactsFromJson({}, 0, 0, 0)).toEqual({ accessor: {}, primitive: { compression: null } });
  });
});

describe('UV properties', () => {
  // **Validates: Requirements 7.1, 7.5**
  it('the inverse matrix undoes the transform', () => {
    fc.assert(fc.property(transform, coord, coord, (t, u, v) => {
      const m = uvMatrix(t);
      const [x, y] = applyMatrix(m, u, v);
      const [bu, bv] = applyMatrix(invertMatrix(m)!, x, y);
      return close(bu, u, 1e-6) && close(bv, v, 1e-6);
    }));
  });
  // **Validates: Requirements 7.1**
  it('pure rotation fixes the centre and preserves distance from it', () => {
    fc.assert(fc.property(fc.double({ min: -360, max: 360, noNaN: true }), coord, coord, (deg, u, v) => {
      const t = { ...IDENTITY_UV, rotationDeg: deg };
      const [cx, cy] = applyUv(t, 0.5, 0.5);
      const [x, y] = applyUv(t, u, v);
      return close(cx, 0.5) && close(cy, 0.5) && close(Math.hypot(x - 0.5, y - 0.5), Math.hypot(u - 0.5, v - 0.5), 1e-6);
    }));
  });
  // **Validates: Requirements 7.1**
  it('rotation about a chosen centre fixes that centre', () => {
    fc.assert(fc.property(fc.double({ min: -360, max: 360, noNaN: true }), coord, coord, (deg, cx, cy) => {
      const [x, y] = applyUv({ ...IDENTITY_UV, rotationDeg: deg }, cx, cy, [cx, cy]);
      return close(x, cx) && close(y, cy);
    }));
  });
  // **Validates: Requirements 7.2**
  it('lock proportions preserves the scale ratio', () => {
    fc.assert(fc.property(scale, scale, scale, fc.constantFrom('u' as const, 'v' as const), (su, sv, value, axis) => {
      const prev = { ...IDENTITY_UV, scaleU: su, scaleV: sv };
      const next = lockedScale(prev, axis, value, true);
      return close(next.scaleV / next.scaleU, sv / su, 1e-9);
    }));
  });
  // **Validates: Requirements 7.3, 7.4**
  it('repeat size round-trips through the scale, and density scales with it', () => {
    const size = fc.double({ min: 0.01, max: 50, noNaN: true });
    fc.assert(fc.property(size, size, size, size, scale, (ru, rv, wu, wv, k) => {
      const s = scaleForRepeatSize({ u: ru, v: rv }, { u: wu, v: wv })!;
      const t = { ...IDENTITY_UV, ...s };
      const back = repeatSizeOf(t, { u: wu, v: wv });
      const d1 = texelDensityOf(t, { u: 100, v: 100 });
      const d2 = texelDensityOf({ ...t, scaleU: t.scaleU * k, scaleV: t.scaleV * k }, { u: 100, v: 100 });
      return close(back.u, ru) && close(back.v, rv) && close(d2.u, d1.u * k) && close(d2.v, d1.v * k);
    }));
  });
  // **Validates: Requirements 7.10, 7.11**
  it('UVs outside 0-1 always win over the heuristic', () => {
    fc.assert(fc.property(fc.boolean(), fc.boolean(), (hasOverlap, occ) => bakedMappingReason({ allInUnitRange: false, hasOverlap }, { isOcclusionOrLightmapSet: occ }) === null));
  });
  // **Validates: Requirements 7.6, 7.7, 7.9**
  it('slots pass exactly when all share the set and none has a transform', () => {
    const slot = fc.record({ slot: fc.constantFrom('a', 'b', 'c'), texCoord: fc.integer({ min: 0, max: 2 }), hasTextureTransform: fc.boolean() });
    fc.assert(fc.property(fc.array(slot, { maxLength: 5 }), fc.integer({ min: 0, max: 2 }), (slots, set) => {
      const expected = slots.every((s) => s.texCoord === set && !s.hasTextureTransform);
      return checkMaterialSlots({ slots }, set).ok === expected;
    }));
  });
});
