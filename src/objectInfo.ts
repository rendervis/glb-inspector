// Object info: what the inspector shows for the selected part, next to the whole-file totals.
// Pure. Everything is read from the shown version's source model, metrics and inspection, so the numbers always
// describe the same version as the rest of the panel.
//
// Triangle rule for a node: the node's OWN mesh is counted once for that node (times its EXT_mesh_gpu_instancing
// count, as the whole-file figure does). Children are not folded in; `trianglesWithChildren` gives the subtree total.
import { accessorCount } from './analysis/accessors';
import { trianglesForMode } from './analysis/geometry';
import type { SourceModel, SourcePrimitive } from './analysis/source';
import type { CheckResult, Finding, Metrics, Target } from './analysis/types';
import type { Summary } from './inspection';

export const NOT_IN_VERSION = 'This item is not in the shown version.';
export const FILE_IS_NOT_AN_OBJECT = 'The whole file is shown under Whole file.';

/** The part of an Inspection this module reads. A full Inspection satisfies it. */
export interface InspectionLike {
  checks: Array<Pick<CheckResult, 'findings'>>;
  summary: Summary;
}

export interface ObjectTexture { texture: number | null; name: string; width: number | null; height: number | null }
export interface ObjectMaterial { material: number; name: string }

export interface ObjectInfo {
  scope: 'object';
  label: string;
  /** Rendered triangles of this object only; null when the object has no triangle count of its own (texture, image). */
  triangles: number | null;
  /** Nodes only: this node plus all descendants. Equals `triangles` for other targets. */
  trianglesWithChildren: number | null;
  materials: ObjectMaterial[];
  textures: ObjectTexture[];
  /** Ids of findings that target this object, its materials or its textures. */
  issues: string[];
  /** How many of issues the Issues tab counts (errors, warnings and review items; information findings are listed but not counted). */
  issueCount: number;
}

export interface ObjectInfoResult { info: ObjectInfo | null; reason: string | null }

export interface WholeFileTotals {
  scope: 'file';
  triangles: number | null;
  materials: number;
  textures: number;
  issues: { errors: number; warnings: number; review: number; info: number; total: number };
}

export function wholeFileTotals(metrics: Metrics | null, inspection: Pick<InspectionLike, 'summary'> | null): WholeFileTotals {
  const s = inspection?.summary;
  const errors = s?.errors ?? 0, warnings = s?.warnings ?? 0, review = s?.review ?? 0, info = s?.info ?? 0;
  return {
    scope: 'file',
    triangles: metrics ? metrics.triangles.rendered : null,
    materials: metrics ? metrics.counts.materials : 0,
    textures: metrics ? metrics.counts.textures : 0,
    issues: { errors, warnings, review, info, total: errors + warnings + review + info },
  };
}

const none = (reason: string): ObjectInfoResult => ({ info: null, reason });

function primitiveTriangles(model: SourceModel, p: SourcePrimitive): number {
  const elements = p.indices !== null ? accessorCount(model.json, p.indices) : accessorCount(model.json, p.attributes.POSITION);
  return elements === null ? 0 : trianglesForMode(p.mode, elements);
}

/** Rendered triangles of one primitive as drawn by one node (instancing multiplies). */
function drawn(model: SourceModel, node: number, p: SourcePrimitive): number {
  const inst = model.nodes[node]?.instancing;
  return primitiveTriangles(model, p) * (inst ? inst.count : 1);
}

function ownTriangles(model: SourceModel, node: number): number {
  const mesh = model.nodes[node]?.mesh;
  if (mesh === null || mesh === undefined) return 0;
  return (model.meshes[mesh]?.primitives ?? []).reduce((sum, p) => sum + drawn(model, node, p), 0);
}

function subtreeTriangles(model: SourceModel, node: number): number {
  let total = 0;
  const seen = new Set<number>();
  const stack = [node];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (seen.has(n) || !model.world.has(n)) continue;
    seen.add(n);
    total += ownTriangles(model, n);
    stack.push(...(model.nodes[n]?.children ?? []));
  }
  return total;
}

const materialName = (model: SourceModel, m: number) => model.materials[m]?.name ?? `Material ${m}`;
const nodeName = (model: SourceModel, n: number) => model.nodes[n]?.name ?? (model.nodes[n]?.mesh != null ? model.meshes[model.nodes[n]!.mesh!]?.name : null) ?? `Node ${n}`;

function texturesOf(model: SourceModel, metrics: Metrics | null, materials: number[]): ObjectTexture[] {
  const wanted = new Set<number>();
  for (const m of materials) for (const t of model.texturesByMaterial.get(m) ?? []) wanted.add(t);
  return texturesByIndex(model, metrics, [...wanted].sort((a, b) => a - b));
}

function texturesByIndex(model: SourceModel, metrics: Metrics | null, textures: number[]): ObjectTexture[] {
  return textures.map((t) => {
    const metric = metrics?.textures.find((x) => x.texture === t);
    const name = model.textures[t]?.name ?? metric?.name ?? `Texture ${t}`;
    return { texture: t, name, width: metric?.width ?? null, height: metric?.height ?? null };
  });
}

function targetsObject(f: Finding, node: number | null, materials: Set<number>, textures: Set<number>, images: Set<number>, own: Target): boolean {
  return f.targets.some((t) => {
    switch (t.kind) {
      case 'file': return false;
      case 'node': return own.kind === 'node' && node !== null && t.node === node;
      case 'primitive':
        if (own.kind === 'node') return t.node === node;
        return own.kind === 'primitive' && t.node === own.node && t.mesh === own.mesh && t.primitive === own.primitive;
      case 'material': return materials.has(t.material);
      case 'texture': return textures.has(t.texture);
      case 'image': return images.has(t.image);
    }
  });
}

export function objectInfoFor(target: Target | null, source: SourceModel | null, metrics: Metrics | null, inspection: InspectionLike | null): ObjectInfoResult {
  if (!target || !source) return none(NOT_IN_VERSION);
  if (target.kind === 'file') return none(FILE_IS_NOT_AN_OBJECT);

  let label: string;
  let triangles: number | null;
  let withChildren: number | null;
  let materials: number[];
  let textureIndexes: number[] | null = null; // set only when textures are not simply those of `materials`
  let node: number | null = null;

  switch (target.kind) {
    case 'node': {
      if (!source.nodes[target.node] || !source.world.has(target.node)) return none(NOT_IN_VERSION);
      node = target.node;
      label = nodeName(source, node);
      triangles = ownTriangles(source, node);
      withChildren = subtreeTriangles(source, node);
      const mesh = source.nodes[node]!.mesh;
      const prims = mesh === null ? [] : source.meshes[mesh]?.primitives ?? [];
      materials = [...new Set(prims.flatMap((p) => [...(p.material !== null ? [p.material] : []), ...p.variantMaterials]))];
      break;
    }
    case 'primitive': {
      const p = source.meshes[target.mesh]?.primitives[target.primitive];
      if (!p || !source.world.has(target.node) || source.nodes[target.node]?.mesh !== target.mesh) return none(NOT_IN_VERSION);
      node = target.node;
      label = `${nodeName(source, node)} \u00b7 primitive ${target.primitive}`;
      triangles = withChildren = drawn(source, node, p);
      materials = [...new Set([...(p.material !== null ? [p.material] : []), ...p.variantMaterials])];
      break;
    }
    case 'material': {
      if (!source.materials[target.material]) return none(NOT_IN_VERSION);
      label = materialName(source, target.material);
      const metric = metrics?.materials.find((m) => m.material === target.material);
      triangles = withChildren = metric?.triangles ?? null;
      materials = [target.material];
      break;
    }
    case 'texture': {
      if (!source.textures[target.texture]) return none(NOT_IN_VERSION);
      label = source.textures[target.texture]!.name ?? `Texture ${target.texture}`;
      triangles = withChildren = null;
      materials = source.materialsByTexture.get(target.texture) ?? [];
      textureIndexes = [target.texture];
      break;
    }
    case 'image': {
      if (!source.images[target.image]) return none(NOT_IN_VERSION);
      label = source.images[target.image]!.name ?? `Image ${target.image}`;
      triangles = withChildren = null;
      materials = source.materialsByImage.get(target.image) ?? [];
      textureIndexes = source.textures.filter((t) => t.images.includes(target.image)).map((t) => t.index);
      break;
    }
  }

  const textures = textureIndexes ? texturesByIndex(source, metrics, textureIndexes) : texturesOf(source, metrics, materials);
  const matSet = new Set(textureIndexes ? [] : materials);
  const texSet = new Set(textures.map((t) => t.texture).filter((t): t is number => t !== null));
  const imgSet = new Set(textures.flatMap((t) => (t.texture !== null ? source.textures[t.texture]?.images ?? [] : [])));
  // For a texture or image target the issue scope is the texture/image itself; the materials using it are listed but their issues are not.
  if (textureIndexes && target.kind === 'image') imgSet.add(target.image);

  const seen = new Set<string>();
  const issues: string[] = [];
  let issueCount = 0;
  for (const check of inspection?.checks ?? []) {
    for (const f of check.findings) {
      if (seen.has(f.id) || !targetsObject(f, node, matSet, texSet, imgSet, target)) continue;
      seen.add(f.id);
      issues.push(f.id);
      if (f.severity !== 'info') issueCount++;
    }
  }

  return {
    info: {
      scope: 'object',
      label,
      triangles,
      trianglesWithChildren: withChildren,
      materials: materials.map((m) => ({ material: m, name: materialName(source, m) })),
      textures,
      issues,
      issueCount,
    },
    reason: null,
  };
}
