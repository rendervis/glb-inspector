// Main thread: reads the geometry the Edit mode worker needs from the PLAIN original GLB (JSON + BIN), without Three.js.
import { accessorCount, readFloatAccessor, readIndexAccessor, resolveBuffers } from '../analysis/accessors';
import { trianglesForMode } from '../analysis/geometry';
import type { Mat4 } from '../analysis/mat4';
import { readSourceModel, type SourcePrimitive } from '../analysis/source';
import { formatLimit, limitValue } from '../safety/limits';
import type { SimplifyLoad, SimplifyLoadMesh, SimplifyLoadPrimitive } from './simplifyProtocol';

type Json = Record<string, unknown>;
const MODE_TRIANGLES = 4;
const FLOAT = 5126;

/** Largest axis scale of a column-major world matrix. */
export function worldScaleOfMatrix(m: Mat4): number {
  return Math.max(Math.hypot(m[0]!, m[1]!, m[2]!), Math.hypot(m[4]!, m[5]!, m[6]!), Math.hypot(m[8]!, m[9]!, m[10]!));
}

export type ExtractResult = { ok: true; load: SimplifyLoad } | { ok: false; reason: string };

function skipReason(json: Json, p: SourcePrimitive, meshReason: string | null): string | null {
  if (meshReason) return meshReason;
  if (p.mode !== MODE_TRIANGLES) return 'it is not a triangle list';
  if (p.compression) return `its geometry is ${p.compression}-compressed`;
  const position = p.attributes.POSITION;
  const accessor = position === undefined ? undefined : (json.accessors as Json[] | undefined)?.[position];
  if (!accessor || accessor.type !== 'VEC3' || accessor.componentType !== FLOAT || accessor.sparse !== undefined) return 'its positions are not plain floats';
  return null;
}

/**
 * Eligibility follows simplifyPlan / collectSimplifyInput: skinned meshes, meshes with morph targets and primitives that are not
 * plain float triangles are reported with a reason and not offered. The hard limit is checked from the declared counts before any
 * data is read.
 */
export function extractSimplifyLoad(json: Json, bin: Uint8Array | null, maxTriangles: number = limitValue('editModeMaxTriangles')): ExtractResult {
  const model = readSourceModel(json);
  const buffers = resolveBuffers(json, bin);
  const nodes = (json.nodes as Array<Json> | undefined) ?? [];

  interface Plan { mesh: number; drawCount: number; worldScale: number; prims: Array<{ p: SourcePrimitive; reason: string | null }> }
  const plans: Plan[] = [];
  let declared = 0;
  for (const [mi, drawers] of [...model.nodesByMesh].sort(([a], [b]) => a - b)) {
    const mesh = model.meshes[mi];
    if (!mesh || drawers.length === 0) continue;
    const meshReason = drawers.some((n) => nodes[n]?.skin !== undefined) ? 'it is skinned (its shape follows a skeleton)'
      : mesh.primitives.some((p) => p.morphTargets > 0) ? 'it has morph targets' : null;
    const prims = mesh.primitives.map((p) => ({ p, reason: skipReason(json, p, meshReason) }));
    for (const { p, reason } of prims) {
      if (reason) continue;
      declared += Math.floor((accessorCount(json, p.indices ?? undefined) ?? accessorCount(json, p.attributes.POSITION) ?? 0) / 3);
    }
    plans.push({ mesh: mi, drawCount: drawers.length, worldScale: Math.max(...drawers.map((n) => worldScaleOfMatrix(model.world.get(n) ?? []))), prims });
  }
  if (declared > maxTriangles) {
    return { ok: false, reason: `Edit detail is not available: this model has ${declared.toLocaleString('en-US')} triangles to simplify, more than the limit of ${formatLimit('editModeMaxTriangles', maxTriangles)} (editModeMaxTriangles).` };
  }

  const meshes: SimplifyLoadMesh[] = [];
  let fixedTriangles = 0;
  for (const plan of plans) {
    const primitives: SimplifyLoadPrimitive[] = [];
    for (const { p, reason } of plan.prims) {
      const skip = (why: string): void => {
        const elements = accessorCount(json, p.indices ?? undefined) ?? accessorCount(json, p.attributes.POSITION) ?? 0;
        fixedTriangles += trianglesForMode(p.mode, elements) * plan.drawCount;
        primitives.push({ prim: p.index, positions: new Float32Array(0), indices: new Uint32Array(0), skipped: why });
      };
      if (reason) { skip(reason); continue; }
      const pos = readFloatAccessor(json, buffers, p.attributes.POSITION!);
      if (!pos.ok) { skip(pos.reason); continue; }
      const vertices = pos.count;
      let indices: Uint32Array;
      if (p.indices !== null) {
        const r = readIndexAccessor(json, buffers, p.indices);
        if (!r.ok) { skip(r.reason); continue; }
        indices = r.data;
      } else {
        indices = Uint32Array.from({ length: vertices - (vertices % 3) }, (_, i) => i);
      }
      if (indices.length % 3 !== 0) indices = indices.subarray(0, indices.length - (indices.length % 3));
      let bad = false;
      for (let i = 0; i < indices.length; i++) if (indices[i]! >= vertices) { bad = true; break; }
      if (bad) { skip('its indices point outside its vertices'); continue; }
      const out: SimplifyLoadPrimitive = { prim: p.index, positions: pos.data, indices: indices.slice() };
      const normal = p.attributes.NORMAL !== undefined ? readFloatAccessor(json, buffers, p.attributes.NORMAL) : null;
      if (normal?.ok && normal.count === vertices && normal.components === 3) out.normals = normal.data;
      const uv = p.attributes.TEXCOORD_0 !== undefined ? readFloatAccessor(json, buffers, p.attributes.TEXCOORD_0) : null;
      if (uv?.ok && uv.count === vertices && uv.components === 2) out.uv0 = uv.data;
      primitives.push(out);
    }
    meshes.push({ mesh: plan.mesh, worldScale: plan.worldScale, drawCount: plan.drawCount, primitives });
  }
  return { ok: true, load: { type: 'load', meshes, fixedTriangles } };
}
