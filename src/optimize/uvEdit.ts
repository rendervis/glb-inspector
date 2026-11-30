// Pure UV-edit maths and rules (Requirement 7). No DOM, no Three.js, no glTF-Transform.
// The transform is baked into TEXCOORD data: scale about (0,0), then rotate about the chosen centre (default 0.5, 0.5),
// then offset. This is the order KHR_texture_transform uses, so texel-density arithmetic stays familiar.
import { tangentsAfterUvEdit, type TangentGeometry } from './transform/tangentFrame';

export interface UvTransform { scaleU: number; scaleV: number; rotationDeg: number; offsetU: number; offsetV: number }
export const IDENTITY_UV: UvTransform = { scaleU: 1, scaleV: 1, rotationDeg: 0, offsetU: 0, offsetV: 0 };
export const UV_CENTRE: readonly [number, number] = [0.5, 0.5];

/** Affine map (u, v) -> (a*u + c*v + tx, b*u + d*v + ty). */
export interface UvMatrix { a: number; b: number; c: number; d: number; tx: number; ty: number }
export const IDENTITY_MATRIX: UvMatrix = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

/** Requirement 7.15: every field must be a finite number. */
export function isFiniteTransform(t: UvTransform): boolean {
  return [t.scaleU, t.scaleV, t.rotationDeg, t.offsetU, t.offsetV].every((x) => typeof x === 'number' && Number.isFinite(x));
}

export function isIdentityTransform(t: UvTransform): boolean {
  return t.scaleU === 1 && t.scaleV === 1 && t.rotationDeg === 0 && t.offsetU === 0 && t.offsetV === 0;
}

/** The affine matrix of `t`: p' = R(p*S - centre) + centre + offset. */
export function uvMatrix(t: UvTransform, centre: readonly [number, number] = UV_CENTRE): UvMatrix {
  const r = (t.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const a = cos * t.scaleU;
  const b = sin * t.scaleU;
  const c = -sin * t.scaleV;
  const d = cos * t.scaleV;
  return { a, b, c, d, tx: centre[0] - (cos * centre[0] - sin * centre[1]) + t.offsetU, ty: centre[1] - (sin * centre[0] + cos * centre[1]) + t.offsetV };
}

/** `outer` applied after `inner`. */
export function composeMatrix(outer: UvMatrix, inner: UvMatrix): UvMatrix {
  return {
    a: outer.a * inner.a + outer.c * inner.b, b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d, d: outer.b * inner.c + outer.d * inner.d,
    tx: outer.a * inner.tx + outer.c * inner.ty + outer.tx, ty: outer.b * inner.tx + outer.d * inner.ty + outer.ty,
  };
}

/** Inverse matrix, or null when the matrix is singular or not finite. */
export function invertMatrix(m: UvMatrix): UvMatrix | null {
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || det === 0) return null;
  const a = m.d / det, b = -m.b / det, c = -m.c / det, d = m.a / det;
  return { a, b, c, d, tx: -(a * m.tx + c * m.ty), ty: -(b * m.tx + d * m.ty) };
}

export function isIdentityMatrix(m: UvMatrix, tolerance = 1e-9): boolean {
  return Math.abs(m.a - 1) <= tolerance && Math.abs(m.d - 1) <= tolerance && [m.b, m.c, m.tx, m.ty].every((x) => Math.abs(x) <= tolerance);
}

export function applyMatrix(m: UvMatrix, u: number, v: number): [number, number] {
  return [m.a * u + m.c * v + m.tx, m.b * u + m.d * v + m.ty];
}

/** Applies `t` to one UV pair. */
export function applyUv(t: UvTransform, u: number, v: number, centre: readonly [number, number] = UV_CENTRE): [number, number] {
  return applyMatrix(uvMatrix(t, centre), u, v);
}

/** Applies the affine `m` to interleaved (u, v) pairs and returns a new array (Float64 until the caller narrows it). Null when any result is not finite. */
export function applyMatrixToArray(m: UvMatrix, uvs: ArrayLike<number>): Float32Array | null {
  const out = new Float32Array(uvs.length);
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    const [u, v] = applyMatrix(m, uvs[i]!, uvs[i + 1]!);
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    out[i] = u;
    out[i + 1] = v;
  }
  return out;
}

/** The 3x3 column-major array [a, b, 0, c, d, 0, tx, ty, 1] of a matrix (the UvEditOp form the transform takes). */
export const matrixToColumnMajor = (m: UvMatrix): number[] => [m.a, m.b, 0, m.c, m.d, 0, m.tx, m.ty, 1];
/** The inverse of matrixToColumnMajor. Null when the array is not a finite 3x3 affine matrix. */
export function matrixFromColumnMajor(m: readonly number[]): UvMatrix | null {
  if (m.length !== 9 || !m.every((x) => Number.isFinite(x)) || m[2] !== 0 || m[5] !== 0 || m[8] !== 1) return null;
  return { a: m[0]!, b: m[1]!, c: m[3]!, d: m[4]!, tx: m[6]!, ty: m[7]! };
}

/** Applies `t` to interleaved (u, v) pairs and returns a new array; the input is not changed. Null when `t` or any result is not finite. */
export function applyUvToArray(t: UvTransform, uvs: ArrayLike<number>, centre: readonly [number, number] = UV_CENTRE): Float32Array | null {
  if (!isFiniteTransform(t)) return null;
  const m = uvMatrix(t, centre);
  const out = new Float32Array(uvs.length);
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    const [u, v] = applyMatrix(m, uvs[i]!, uvs[i + 1]!);
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
    out[i] = u;
    out[i + 1] = v;
  }
  return out;
}

/** Requirement 7.2: with the lock on, changing one scale axis moves the other so that scaleV/scaleU stays the same. */
export function lockedScale(prev: UvTransform, axis: 'u' | 'v', value: number, locked: boolean): UvTransform {
  if (!Number.isFinite(value)) return prev;
  const own = axis === 'u' ? prev.scaleU : prev.scaleV;
  const other = axis === 'u' ? prev.scaleV : prev.scaleU;
  const nextOther = locked && own !== 0 && Number.isFinite(own) ? (other * value) / own : other;
  return axis === 'u' ? { ...prev, scaleU: value, scaleV: nextOther } : { ...prev, scaleV: value, scaleU: nextOther };
}

/** Metres of surface covered by one UV unit, from the summed UV area and world area of the part (isotropic estimate). Null when unusable. */
export function worldPerUvUnit(uvArea: number, worldArea: number): number | null {
  if (!(uvArea > 0) || !(worldArea > 0) || !Number.isFinite(uvArea) || !Number.isFinite(worldArea)) return null;
  return Math.sqrt(worldArea / uvArea);
}

/** Base-colour texels per metre, matching the inspection's formula sqrt(uvArea * w * h / worldArea). Null when unusable. */
export function texelDensityFromArea(uvArea: number, worldArea: number, texturePx: { w: number; h: number }): number | null {
  if (!(uvArea > 0) || !(worldArea > 0) || !(texturePx.w > 0) || !(texturePx.h > 0)) return null;
  const d = Math.sqrt((uvArea * texturePx.w * texturePx.h) / worldArea);
  return Number.isFinite(d) ? d : null;
}

/** Repeat size in metres per axis for `t`, given metres per UV unit (before the edit). Infinity when a scale is 0. */
export function repeatSizeOf(t: UvTransform, worldPerUv: { u: number; v: number }): { u: number; v: number } {
  return { u: worldPerUv.u / Math.abs(t.scaleU), v: worldPerUv.v / Math.abs(t.scaleV) };
}

/** Requirement 7.4: the scale that makes one repeat `repeatM` metres long, given metres per UV unit. Null for a non-positive or non-finite size. */
export function scaleForRepeatSize(repeatM: { u: number; v: number }, worldPerUv: { u: number; v: number }): { scaleU: number; scaleV: number } | null {
  const ok = (x: number) => Number.isFinite(x) && x > 0;
  if (!ok(repeatM.u) || !ok(repeatM.v) || !ok(worldPerUv.u) || !ok(worldPerUv.v)) return null;
  return { scaleU: worldPerUv.u / repeatM.u, scaleV: worldPerUv.v / repeatM.v };
}

/** Requirement 7.3: texel density per axis after `t`. Scaling UVs by s multiplies the texels per metre by |s|; rotation and offset change nothing. */
export function texelDensityOf(t: UvTransform, baseDensity: { u: number; v: number }): { u: number; v: number } {
  return { u: baseDensity.u * Math.abs(t.scaleU), v: baseDensity.v * Math.abs(t.scaleV) };
}

export type BakedReason = 'packed-0-1' | 'second-set-occlusion' | null;
/**
 * Requirement 7.10-7.11: any UV outside [0,1] means tiled, so never flagged. Otherwise a set used only for occlusion or
 * lightmap is flagged, and so is a set whose islands do not overlap.
 */
export function bakedMappingReason(uv: { allInUnitRange: boolean; hasOverlap: boolean }, usage: { isOcclusionOrLightmapSet: boolean }): BakedReason {
  if (!uv.allInUnitRange) return null;
  if (usage.isOcclusionOrLightmapSet) return 'second-set-occlusion';
  if (!uv.hasOverlap) return 'packed-0-1';
  return null;
}

export interface UvSlotFact { slot: string; texCoord: number; hasTextureTransform: boolean }
export interface UvMaterialFact { slots: UvSlotFact[] }
export type SlotCheck = { ok: true; uvSet: number } | { ok: false; reason: string };

/** Requirement 7.6, 7.7, 7.9: every slot must use the edited UV set and none may carry KHR_texture_transform. */
export function checkMaterialSlots(material: UvMaterialFact, targetUvSet: number): SlotCheck {
  const reasons: string[] = [];
  const wrong = material.slots.filter((s) => s.texCoord !== targetUvSet);
  if (wrong.length > 0) {
    reasons.push(`These texture slots use a different UV set than the edited set ${targetUvSet}: ${wrong.map((s) => `${s.slot} (set ${s.texCoord})`).join(', ')}. Editing one set would misalign them.`);
  }
  const transformed = material.slots.filter((s) => s.hasTextureTransform);
  if (transformed.length > 0) {
    reasons.push(`KHR_texture_transform is already set on ${transformed.map((s) => s.slot).join(', ')}. It is not combined with a baked UV change.`);
  }
  return reasons.length > 0 ? { ok: false, reason: reasons.join(' ') } : { ok: true, uvSet: targetUvSet };
}

export type UvAccessorKind = 'plain-float' | 'normalized-integer' | 'sparse' | 'draco' | 'meshopt';
export interface UvAccessorFact { componentType?: number; normalized?: boolean; sparse?: boolean }
export interface UvPrimitiveFact { compression?: 'draco' | 'meshopt' | null }

const FLOAT = 5126;
/** Requirement 7.17: classifies the TEXCOORD accessor. Only 'plain-float' can be edited. */
export function uvAccessorKind(accessor: UvAccessorFact, primitive: UvPrimitiveFact = {}): UvAccessorKind {
  if (primitive.compression === 'draco') return 'draco';
  if (primitive.compression === 'meshopt') return 'meshopt';
  if (accessor.sparse === true) return 'sparse';
  if (accessor.normalized === true || (accessor.componentType !== undefined && accessor.componentType !== FLOAT)) return 'normalized-integer';
  return 'plain-float';
}

const KIND_WORDS: Record<Exclude<UvAccessorKind, 'plain-float'>, string> = {
  'normalized-integer': 'quantized (normalized integers)', sparse: 'sparse', draco: 'Draco-compressed', meshopt: 'Meshopt-compressed',
};

/** Requirement 7.17, 7.18: refusal that names the accessor kind. */
export function checkUvAccessor(kind: UvAccessorKind): { ok: true } | { ok: false; reason: string } {
  if (kind === 'plain-float') return { ok: true };
  return { ok: false, reason: `This UV set is ${KIND_WORDS[kind]}; UV editing works only on plain float UVs.` };
}

/** Requirement 15.7: the TANGENT accessor is classified with the same rules as a TEXCOORD accessor. */
export const tangentAccessorKind = uvAccessorKind;

/** Requirement 15.7: refusal for a TANGENT accessor that is not plain float; the reason names TANGENT and the kind. */
export function checkTangentAccessor(kind: UvAccessorKind): { ok: true } | { ok: false; reason: string } {
  if (kind === 'plain-float') return { ok: true };
  return { ok: false, reason: `The TANGENT accessor is ${KIND_WORDS[kind]}; a UV edit cannot rewrite it, so the edit is refused.` };
}


/**
 * Requirement 15.1: the TANGENT array (VEC4) expected after the UV map `m` on a primitive with this geometry (`uvs` = the UVs
 * BEFORE the edit). Derived from the positions, normals, triangles and edited UVs (transform/tangentFrame.ts), so it follows the
 * real UV density per axis; the existing values when the map keeps every tangent direction. Null when the inputs do not line up.
 */
export function expectedTangentsAfterUvEdit(m: UvMatrix, geometry: TangentGeometry, tangent: ArrayLike<number>): Float32Array | null {
  if (tangent.length !== geometry.vertexCount * 4 || geometry.uvs.length < geometry.vertexCount * 2 || geometry.normalStride < 3 || geometry.positionStride < 3) return null;
  const edited = applyMatrixToArray(m, geometry.uvs);
  if (!edited) return null;
  return tangentsAfterUvEdit(m, geometry, edited, tangent) ?? Float32Array.from(tangent);
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);

/**
 * Builds the classification inputs from real glTF JSON for one primitive's TEXCOORD_n attribute.
 * Call it on the plain (decoded) or original JSON. Missing or malformed data yields empty facts.
 */
export function uvFactsFromJson(json: unknown, meshIndex: number, primitiveIndex: number, uvSet: number): { accessor: UvAccessorFact; primitive: UvPrimitiveFact } {
  const root = obj(json);
  const prim = obj((obj((Array.isArray(root?.meshes) ? root!.meshes[meshIndex] : null))?.primitives as unknown[] | undefined)?.[primitiveIndex]);
  const accessors = Array.isArray(root?.accessors) ? (root!.accessors as unknown[]) : [];
  const accIndex = obj(prim?.attributes)?.[`TEXCOORD_${uvSet}`];
  const acc = typeof accIndex === 'number' ? obj(accessors[accIndex]) : null;
  const accessor: UvAccessorFact = {};
  if (acc) {
    if (typeof acc.componentType === 'number') accessor.componentType = acc.componentType;
    if (acc.normalized === true) accessor.normalized = true;
    if (obj(acc.sparse)) accessor.sparse = true;
  }
  let compression: UvPrimitiveFact['compression'] = null;
  if (obj(obj(prim?.extensions)?.KHR_draco_mesh_compression)) compression = 'draco';
  else if (acc && typeof acc.bufferView === 'number') {
    const views = Array.isArray(root?.bufferViews) ? (root!.bufferViews as unknown[]) : [];
    if (obj(obj(obj(views[acc.bufferView])?.extensions)?.EXT_meshopt_compression)) compression = 'meshopt';
  }
  return { accessor, primitive: { compression } };
}

/** Classifies and checks one primitive's TEXCOORD_n in glTF JSON. */
export function checkUvAccessorInJson(json: unknown, meshIndex: number, primitiveIndex: number, uvSet: number): { ok: true } | { ok: false; reason: string } {
  const f = uvFactsFromJson(json, meshIndex, primitiveIndex, uvSet);
  return checkUvAccessor(uvAccessorKind(f.accessor, f.primitive));
}
