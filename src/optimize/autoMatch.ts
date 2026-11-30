// Auto-match texture scale (Requirement 14) over every tiled part of the model: each texture group has ONE reference density (the median of all
// its non-skipped members, else the default), and every member gets the per-axis scale that reaches it on both axes. Pure: reads the Shown_Source facts only, changes nothing.
import type { Buffers } from '../analysis/accessors';
import type { SourceModel } from '../analysis/source';
import type { AutoMatchResult } from '../ui/editDetailModel';
import { groupTargetDensity, scaleForTargetDensity } from './texelMatch';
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
  /** The part the user is editing: it picks the reference shown in the panel, and Edit anyway applies to it only. */
  mesh: number;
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
  const references = new Map<number, AutoMatchResult['reference']>();
  // One reference per texture group, computed once from the current densities of all its members.
  const groups = new Map<string, Part[]>();
  for (const p of parts) groups.set(p.key, [...(groups.get(p.key) ?? []), p]);
  const groupRef = new Map<string, AutoMatchResult['reference']>();
  for (const [key, members] of groups) {
    const target = groupTargetDensity(members.map((o) => ({ partId: `mesh:${o.mesh}`, densityPxM: iso(o) })));
    if (target.source === 'default') { groupRef.set(key, { densityPxM: target.density, source: 'default' }); continue; }
    const given = target.sourceIds.map((id) => partName(model, Number(id.slice(5))));
    groupRef.set(key, { densityPxM: target.density, source: 'parts', sourcePart: given[0]!, sourceParts: given });
  }
  for (const p of parts) {
    const reference = groupRef.get(p.key)!;
    const target = { density: reference.densityPxM };
    references.set(p.mesh, reference);
    const u = scaleForTargetDensity(p.facts.worldPerUv!, p.density.u, target.density);
    const v = scaleForTargetDensity(p.facts.worldPerUv!, p.density.v, target.density);
    if (!u || !v) continue;
    if (Math.abs(u.scaleU - 1) <= UNCHANGED_EPS && Math.abs(v.scaleU - 1) <= UNCHANGED_EPS) continue;
    changed.push({
      mesh: p.mesh, name: p.name, scaleU: u.scaleU, scaleV: v.scaleU, referenceDensityPxM: target.density,
      repeatSize: { u: p.facts.worldPerUv!.u / u.scaleU, v: p.facts.worldPerUv!.v / v.scaleU },
    });
  }

  // The panel shows one reference: the selected part's, else the first changed part's, else the default.
  const reference = references.get(mesh) ?? (changed[0] ? references.get(changed[0].mesh) : undefined) ?? { densityPxM: 512, source: 'default' as const };
  return { reference, changed, skipped };
}
