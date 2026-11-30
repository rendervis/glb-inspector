// Measures what the UV panel needs for one part (glTF mesh) from the PLAIN glTF JSON and its buffers: which primitives and UV
// sets an edit would touch, why an edit is refused, whether the set looks baked, and metres / texels per UV unit.
// Pure: no DOM, no Three.js. Nothing here changes the document.
import { readFloatAccessor, readIndexAccessor, type Buffers } from '../analysis/accessors';
import { transformPoint, IDENTITY } from '../analysis/mat4';
import type { SourceModel, TextureRef } from '../analysis/source';
import { uvOverlapOf } from '../analysis/surfaces';
import { axisWorldPerUv, type UvTriangle } from './texelMatch';
import { bakedMappingReason, checkMaterialSlots, checkUvAccessorInJson, IDENTITY_UV, texelDensityFromArea, type BakedReason, type UvTransform } from './uvEdit';

export interface UvTargetPrimitive { prim: number; uvSet: number }
export interface UvTargetFacts {
  /** The primitives (and the UV set of each) an edit of this part changes. Empty when the part cannot be edited. */
  prims: UvTargetPrimitive[];
  worldPerUv: { u: number; v: number } | null;
  baseDensity: { u: number; v: number } | null;
  baked: BakedReason;
  /** Why no edit is possible (other UV set, KHR_texture_transform, accessor kind, no UVs), or null. */
  blockReason: string | null;
  /** The mapping the readouts describe (an earlier applied edit), or the identity. */
  start: UvTransform;
  /** Pixel size of the base-colour texture, or null when there is none or it cannot be decoded. */
  textureSizePx: { w: number; h: number } | null;
  /** Why Auto-match leaves this part alone (Requirements 14.8, 14.9, 14.11), or null. A 'baked' skip is lifted by Edit anyway; see autoMatchSkip. */
  skip: UvSkip | null;
}

export type UvSkipKind = 'baked' | 'no-base-texture' | 'size-undecodable' | 'blocked';
export interface UvSkip { kind: UvSkipKind; reason: string }

export const UV_SKIP_NO_BASE_TEXTURE = 'This part has no base-colour texture, so there is no texture scale to match.';
export const UV_SKIP_SIZE_UNDECODABLE = 'The size of the base-colour texture could not be read, so its texture scale cannot be matched.';
export const UV_SKIP_BAKED = 'The UV mapping looks baked or an atlas, so it was left alone.';

/** The skip that applies now: a baked skip is lifted once the user chose Edit anyway. */
export function autoMatchSkip(facts: Pick<UvTargetFacts, 'skip'>, editAnyway: boolean): UvSkip | null {
  return facts.skip && facts.skip.kind === 'baked' && editAnyway ? null : facts.skip;
}

type Json = Record<string, unknown>;
const rec = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const BASE_COLOR = 'pbrMetallicRoughness.baseColorTexture';
const OVERLAP_VISITS = 10_000_000;
export const UV_NO_UVS_TEXT = 'This part has no UV mapping (no TEXCOORD data), so there is nothing to adjust.';

function hasTextureTransform(json: Json, material: number, slot: string): boolean {
  let node: unknown = Array.isArray(json.materials) ? json.materials[material] : null;
  for (const key of slot.split('.')) node = rec(node)?.[key];
  return rec(rec(rec(node)?.extensions)?.KHR_texture_transform) !== null;
}

export function measureUvTarget(input: {
  model: SourceModel;
  buffers: Buffers;
  mesh: number;
  /** Pixel size of a texture (by glTF texture index), or null when unknown. */
  textureSize(texture: number): { w: number; h: number } | null;
  /** The mapping an earlier Apply already put on this part; the readouts then describe that mapping. */
  start?: UvTransform;
}): UvTargetFacts {
  const { model, buffers, mesh } = input;
  const start = input.start ?? IDENTITY_UV;
  const prims: UvTargetPrimitive[] = [];
  const reasons: string[] = [];
  const note = (r: string) => { if (!reasons.includes(r)) reasons.push(r); };
  const world = model.world.get(model.nodesByMesh.get(mesh)?.[0] ?? -1) ?? (model.nodesByMesh.has(mesh) ? IDENTITY : null);
  let uvArea = 0, worldArea = 0, size: { w: number; h: number } | null = null, sawBase = false;
  const tris: UvTriangle[] = [];
  let baked: BakedReason = null;

  for (const p of model.meshes[mesh]?.primitives ?? []) {
    const material = p.material === null ? null : model.materials[p.material] ?? null;
    const refs: TextureRef[] = material?.textureRefs ?? [];
    const base = refs.find((r) => r.slot === BASE_COLOR);
    const uvSet = (base ?? refs[0])?.texCoord ?? 0;
    const accessor = p.attributes[`TEXCOORD_${uvSet}`];
    if (accessor === undefined) { if (refs.length > 0) note(`Primitive ${p.index} samples UV set ${uvSet}, which it does not have.`); continue; }
    // Refusals that name their cause (Requirements 7.6, 7.7, 7.9, 7.17), before anything is measured.
    const slots = material ? checkMaterialSlots({ slots: refs.map((r) => ({ slot: r.slot, texCoord: r.texCoord, hasTextureTransform: hasTextureTransform(model.json, material.index, r.slot) })) }, uvSet) : { ok: true as const, uvSet };
    if (!slots.ok) note(slots.reason);
    const kind = checkUvAccessorInJson(model.json, mesh, p.index, uvSet);
    if (!kind.ok) note(kind.reason);
    prims.push({ prim: p.index, uvSet });
    if (base) sawBase = true;
    if (!slots.ok || !kind.ok) continue;

    const uv = readFloatAccessor(model.json, buffers, accessor);
    if (!uv.ok || uv.components !== 2) { note(`The UV data of primitive ${p.index} cannot be read${uv.ok ? '' : ` (${uv.reason})`}.`); continue; }
    const pos = p.attributes.POSITION === undefined ? null : readFloatAccessor(model.json, buffers, p.attributes.POSITION);
    const idx = p.indices === null ? null : readIndexAccessor(model.json, buffers, p.indices);
    if (!pos || !pos.ok || pos.count !== uv.count || (idx !== null && !idx.ok) || p.mode !== 4) continue; // area and baked checks need triangles
    const tri = idx && idx.ok ? idx.data : Uint32Array.from({ length: pos.count }, (_, i) => i);
    if (tri.some((i) => i >= pos.count)) continue;
    const r = uvOverlapOf(uv.data, tri, undefined, OVERLAP_VISITS);
    if (r) {
      const overlap = !r.outsideUnit && r.overlapCells >= 4 && r.overlapCells / Math.max(1, r.coveredCells) > 0.005;
      const only = refs.length > 0 && uvSet > 0 && refs.every((x) => x.texCoord === uvSet && x.slot.endsWith('occlusionTexture'));
      baked ??= bakedMappingReason({ allInUnitRange: !r.outsideUnit, hasOverlap: overlap }, { isOcclusionOrLightmapSet: only });
    }
    if (!world) continue;
    const a: [number, number, number] = [0, 0, 0], b: [number, number, number] = [0, 0, 0], c: [number, number, number] = [0, 0, 0];
    for (let t = 0; t + 2 < tri.length; t += 3) {
      const i = tri[t]!, j = tri[t + 1]!, k = tri[t + 2]!;
      transformPoint(world, pos.data[i * 3]!, pos.data[i * 3 + 1]!, pos.data[i * 3 + 2]!, a);
      transformPoint(world, pos.data[j * 3]!, pos.data[j * 3 + 1]!, pos.data[j * 3 + 2]!, b);
      transformPoint(world, pos.data[k * 3]!, pos.data[k * 3 + 1]!, pos.data[k * 3 + 2]!, c);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      tris.push({ a: [a[0], a[1], a[2]], b: [b[0], b[1], b[2]], c: [c[0], c[1], c[2]], uva: [uv.data[i * 2]!, uv.data[i * 2 + 1]!], uvb: [uv.data[j * 2]!, uv.data[j * 2 + 1]!], uvc: [uv.data[k * 2]!, uv.data[k * 2 + 1]!] });
      worldArea += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      uvArea += Math.abs((uv.data[j * 2]! - uv.data[i * 2]!) * (uv.data[k * 2 + 1]! - uv.data[i * 2 + 1]!) - (uv.data[j * 2 + 1]! - uv.data[i * 2 + 1]!) * (uv.data[k * 2]! - uv.data[i * 2]!)) / 2;
    }
    if (!size && base) size = input.textureSize(base.texture);
  }

  if (prims.length === 0 && reasons.length === 0) reasons.push(UV_NO_UVS_TEXT);
  const axis = axisWorldPerUv(tris);
  const blockReason = reasons.length > 0 ? reasons.join(' ') : null;
  const skip: UvSkip | null = blockReason ? { kind: 'blocked', reason: blockReason }
    : !sawBase ? { kind: 'no-base-texture', reason: UV_SKIP_NO_BASE_TEXTURE }
    : !size ? { kind: 'size-undecodable', reason: UV_SKIP_SIZE_UNDECODABLE }
    : baked ? { kind: 'baked', reason: UV_SKIP_BAKED }
    : null;
  // Texels per metre along each axis: texture width over the metres one U unit covers, height over the metres one V unit covers
  // (a 2 x 1 m surface with UV 0-1 and a 4 x 4 texture: U = 2, V = 4 px/m). The isotropic area formula is the fallback only.
  const iso = size ? texelDensityFromArea(uvArea, worldArea, size) : null;
  const d = size && axis && axis.u > 0 && axis.v > 0 ? { u: size.w / axis.u, v: size.h / axis.v } : iso === null ? null : { u: iso, v: iso };
  // The measured numbers describe the original mapping; an earlier edit scales them.
  const sU = Math.abs(start.scaleU) || 1, sV = Math.abs(start.scaleV) || 1;
  return {
    prims,
    worldPerUv: axis === null ? null : { u: axis.u / sU, v: axis.v / sV },
    baseDensity: d === null ? null : { u: d.u * sU, v: d.v * sV },
    baked,
    blockReason,
    start,
    textureSizePx: size,
    skip,
  };
}
