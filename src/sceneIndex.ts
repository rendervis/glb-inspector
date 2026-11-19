// Connects the loaded Three.js scene back to the glTF source (node / mesh / primitive / material indices) using the
// associations GLTFLoader records, so findings can point at objects by their authored identity, not by generated names.
import type { Material, Object3D } from 'three';
import { readSourceModel, type SourceModel } from './analysis/source';
import type { Target } from './analysis/types';

interface Association { nodes?: number; meshes?: number; primitives?: number; materials?: number; textures?: number }

export interface PrimitiveObject {
  object: Object3D;
  /** The glTF node this drawable belongs to (nearest ancestor with a node association). */
  node: number | null;
  mesh: number;
  primitive: number;
  material: number | null;
}

/** A texture the source material declares but the loaded Three.js material does not have. */
export interface DroppedTexture {
  material: number;
  slot: string;
  texture: number;
  property: string;
}

export interface SceneIndex {
  nodeObjects: Map<number, Object3D>;
  primitives: PrimitiveObject[];
  droppedTextures: DroppedTexture[];
}

export interface ParsedModel {
  scene: Object3D;
  index: SceneIndex;
  /** Resources the loader itself reported as failed (it may still return a scene). */
  loaderErrors: string[];
}

export const emptySceneIndex = (): SceneIndex => ({ nodeObjects: new Map(), primitives: [], droppedTextures: [] });

/** Core material slots and the Three.js property GLTFLoader fills for each. */
const SLOT_PROPERTIES: Record<string, string> = {
  'pbrMetallicRoughness.baseColorTexture': 'map',
  'pbrMetallicRoughness.metallicRoughnessTexture': 'metalnessMap',
  normalTexture: 'normalMap',
  occlusionTexture: 'aoMap',
  emissiveTexture: 'emissiveMap',
};

/**
 * 
odeObjects must come from the loader's node cache: GLTFLoader's ssociations cannot be trusted for node indices when a mesh
 * is reused (its clones share one association record, so the last node index wins). Mesh, primitive and material
 * associations are not affected and are used as recorded.
 */
export function buildSceneIndex(scene: Object3D, associations: Map<unknown, Association>, json: Record<string, unknown>, nodeObjects: Map<number, Object3D>): SceneIndex {
  const source = readSourceModel(json);
  const index = emptySceneIndex();
  index.nodeObjects = new Map(nodeObjects);
  const seenMaterials = new Set<number>();
  const nodeIndexOf = new Map<Object3D, number>();
  for (const [node, object] of nodeObjects) nodeIndexOf.set(object, node);

  const nodeOf = (object: Object3D | null): number | null => {
    for (let o: Object3D | null = object; o; o = o.parent) {
      const node = nodeIndexOf.get(o);
      if (node !== undefined) return node;
    }
    return null;
  };

  scene.traverse((object) => {
    const assoc = associations.get(object);
    const mesh = object as Object3D & { isMesh?: boolean; material?: Material | Material[] };
    if (!mesh.isMesh || !assoc || typeof assoc.meshes !== 'number') return;
    const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const materialIndex = material ? (associations.get(material)?.materials ?? null) : null;
    index.primitives.push({ object, node: nodeOf(object), mesh: assoc.meshes, primitive: assoc.primitives ?? 0, material: typeof materialIndex === 'number' ? materialIndex : null });
    if (material && typeof materialIndex === 'number' && !seenMaterials.has(materialIndex)) {
      seenMaterials.add(materialIndex);
      for (const ref of source.materials[materialIndex]?.textureRefs ?? []) {
        const property = SLOT_PROPERTIES[ref.slot];
        if (property && (material as unknown as Record<string, unknown>)[property] == null) {
          index.droppedTextures.push({ material: materialIndex, slot: ref.slot, texture: ref.texture, property });
        }
      }
    }
  });
  return index;
}

function meshesUnder(root: Object3D): Object3D[] {
  const out: Object3D[] = [];
  root.traverse((o) => { if ((o as Object3D & { isMesh?: boolean }).isMesh) out.push(o); });
  return out;
}

/** The Three.js objects a target refers to (empty when it has no drawable, e.g. a whole-file finding). */
export function objectsForTarget(target: Target, index: SceneIndex, source: SourceModel | null): Object3D[] {
  switch (target.kind) {
    case 'file': return [];
    case 'node': {
      const root = index.nodeObjects.get(target.node);
      if (!root) return [];
      const meshes = meshesUnder(root);
      return meshes.length > 0 ? meshes : [root];
    }
    case 'primitive':
      return index.primitives.filter((p) => p.node === target.node && p.mesh === target.mesh && p.primitive === target.primitive).map((p) => p.object);
    case 'material':
      return index.primitives.filter((p) => p.material === target.material).map((p) => p.object);
    case 'texture':
      return (source?.materialsByTexture.get(target.texture) ?? []).flatMap((m) => objectsForTarget({ kind: 'material', material: m, label: '' }, index, source));
    case 'image':
      return (source?.materialsByImage.get(target.image) ?? []).flatMap((m) => objectsForTarget({ kind: 'material', material: m, label: '' }, index, source));
  }
}