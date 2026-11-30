// Auto-match texture scale (Requirement 14). The selection is the scope: with a part selected only that part changes, matched to the median
// texel density of the other tiled parts; with nothing selected every tiled part gets the median of all of them. Each changed part gets the
// per-axis scale that reaches the reference on both axes. Baked/atlas parts are never changed. Pure: reads the Shown_Source facts only.
import type { Buffers } from '../analysis/accessors';
import type { SourceModel } from '../analysis/source';
import type { AutoMatchResult } from '../ui/editDetailModel';
import { DEFAULT_TARGET_DENSITY_PX_M, scaleForTargetDensity } from './texelMatch';
import { autoMatchSkip, measureUvTarget, UV_SKIP_NO_BASE_TEXTURE, type UvTargetFacts } from './uvFacts';

const BASE_COLOR = 'pbrMetallicRoughness.baseColorTexture';
const UNCHANGED_EPS = 1e-6;

/** Identity of a mesh's base-colour texture (its image when known, so two texture slots on one image count as shared), or null. */
function baseTextureKey(model: SourceModel, mesh: number): string | null {
  for (const p of model.meshes[mesh]?.primitives ?? []) {
    const ref = (p.material === null ? undefined : model.materials[p.material])?.textureRefs.find((r) => r.slot === BASE_COLOR);
    if (ref) { const image = model.textures[ref.texture]?.images[0]; return image === undefined ? `texture:${ref.texture}` : `image:${image}`; }
  }
  return null;
}

function partName(model: SourceModel, mesh: number): string {
  const node = model.nodesByMesh.get(mesh)?.[0];
  return (node === undefined ? null : model.nodes[node]?.name) ?? model.meshes[mesh]?.name ?? `Part ${mesh}`;
}

/** Texels per metre per axis of a measured part, or null when it cannot be derived. */
function densityOf(f: UvTargetFacts): { u: number; v: number } | null {
  if (!f.worldPerUv || !f.textureSizePx) return null;
  const u = f.textureSizePx.w / f.worldPerUv.u, v = f.textureSizePx.h / f.worldPerUv.v;
  return Number.isFinite(u) && Number.isFinite(v) && u > 0 && v > 0 ? { u, v } : null;
}

interface Part { mesh: number; name: string; key: string; facts: UvTargetFacts; density: { u: number; v: number } }

export function computeAutoMatch(input: {
  model: SourceModel;
  buffers: Buffers;
  /** The selected part (only it is changed, matched to the other parts), or null for the whole model (every tiled part). */
  mesh: number | null;
  textureSize(texture: number): { w: number; h: number } | null;
  /** The user chose Edit anyway for the selected part (lifts its baked skip). */
  editAnyway?: boolean;
}): AutoMatchResult {
  const { model, buffers, mesh } = input;
  const skipped: AutoMatchResult['skipped'] = [];
  const parts: Part[] = [];

  for (let m = 0; m < model.meshes.length; m++) {
    const name = partName(model, m);
    const key = baseTextureKey(model, m);
    if (key === null) { if ((model.meshes[m]?.primitives.length ?? 0) > 0) skipped.push({ mesh: m, name, reason: UV_SKIP_NO_BASE_TEXTURE }); continue; }
    const facts = measureUvTarget({ model, buffers, mesh: m, textureSize: input.textureSize });
    const skip = autoMatchSkip(facts, m === mesh && input.editAnyway === true);
    if (skip) { skipped.push({ mesh: m, name, reason: skip.reason }); continue; }
    const density = densityOf(facts);
    if (density && facts.worldPerUv) parts.push({ mesh: m, name, key, facts, density });
  }

  const iso = (p: Part) => Math.sqrt(p.density.u * p.density.v);
  const changed: AutoMatchResult['changed'] = [];
  // Scope: a selected part is matched to the rest of the model (the median texel density of every OTHER tiled part); with no
  // part selected, every tiled part gets the median of all of them, so all parts end with the same texels per metre.
  const pool = mesh === null ? parts : parts.filter((p) => p.mesh !== mesh);
  const sorted = [...pool].sort((x, y) => iso(x) - iso(y));
  let reference: AutoMatchResult['reference'];
  if (sorted.length === 0) reference = { densityPxM: DEFAULT_TARGET_DENSITY_PX_M, source: 'default' };
  else {
    const mid = sorted.length >> 1;
    const given = sorted.length % 2 ? [sorted[mid]!] : [sorted[mid - 1]!, sorted[mid]!];
    const density = given.reduce((n, p) => n + iso(p), 0) / given.length;
    reference = { densityPxM: density, source: 'parts', sourcePart: given[0]!.name, sourceParts: given.map((p) => p.name) };
  }
  for (const p of mesh === null ? parts : parts.filter((x) => x.mesh === mesh)) {
    const u = scaleForTargetDensity(p.facts.worldPerUv!, p.density.u, reference.densityPxM);
    const v = scaleForTargetDensity(p.facts.worldPerUv!, p.density.v, reference.densityPxM);
    if (!u || !v) continue;
    if (Math.abs(u.scaleU - 1) <= UNCHANGED_EPS && Math.abs(v.scaleU - 1) <= UNCHANGED_EPS) continue;
    changed.push({
      mesh: p.mesh, name: p.name, scaleU: u.scaleU, scaleV: v.scaleU, referenceDensityPxM: reference.densityPxM,
      repeatSize: { u: p.facts.worldPerUv!.u / u.scaleU, v: p.facts.worldPerUv!.v / v.scaleU },
    });
  }
  return { reference, changed, skipped };
}
