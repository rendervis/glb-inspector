// The glTF *source* model: nodes, meshes, materials, textures and images exactly as authored, with their
// associations (which node uses which mesh, which material uses which texture ...). Pure; no Three.js.
import { IDENTITY, composeTRS, isFiniteMatrix, multiply, type Mat4 } from './mat4';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const nums = (v: unknown, n: number): number[] | null => (Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number') ? (v as number[]) : null);
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

export interface TextureRef {
  /** Where in the material the texture is used, e.g. `pbrMetallicRoughness.baseColorTexture`. */
  slot: string;
  texture: number;
  /** The UV set the texture is sampled with (KHR_texture_transform may override texCoord). */
  texCoord: number;
  /**
   * Factor by which KHR_texture_transform changes UV AREA: |scale[0] * scale[1]|. Rotation and offset do not change area.
   * 1 without the extension or without `scale`. null when a `scale` is present but cannot be used (not two finite
   * numbers, or zero), in which case `uvTransformIssue` says why.
   */
  uvAreaScale: number | null;
  uvTransformIssue: string | null;
}

export interface SourceNode {
  index: number;
  name: string | null;
  parent: number | null;
  children: number[];
  mesh: number | null;
  local: Mat4;
  invalidTransform: boolean;
  /** EXT_mesh_gpu_instancing attribute accessors, when present. */
  instancing: { TRANSLATION?: number; ROTATION?: number; SCALE?: number; count: number } | null;
}

export interface SourcePrimitive {
  mesh: number;
  index: number;
  mode: number;
  material: number | null;
  attributes: Record<string, number>;
  indices: number | null;
  compression: 'draco' | 'meshopt' | null;
  morphTargets: number;
  /** Materials this primitive can show through KHR_materials_variants mappings (in mapping order, deduplicated). */
  variantMaterials: number[];
}

export interface SourceMesh {
  index: number;
  name: string | null;
  primitives: SourcePrimitive[];
}

export interface SourceMaterial {
  index: number;
  name: string | null;
  textureRefs: TextureRef[];
  doubleSided: boolean;
  alphaMode: string;
}

export interface SourceTexture {
  index: number;
  name: string | null;
  /** Candidate images: the core `source` plus extension sources (webp, basisu, avif). */
  images: number[];
}

export interface SourceImage {
  index: number;
  name: string | null;
  mimeType: string | null;
  bufferView: number | null;
  uri: string | null;
}

export interface SourceModel {
  json: Json;
  nodes: SourceNode[];
  meshes: SourceMesh[];
  materials: SourceMaterial[];
  textures: SourceTexture[];
  images: SourceImage[];
  /** Root node indices of the default scene. */
  roots: number[];
  /** Nodes reachable from the scene, parents before children. */
  order: number[];
  /** World matrix per reachable node. */
  world: Map<number, Mat4>;
  depth: Map<number, number>;
  /** mesh index -> reachable nodes that use it. */
  nodesByMesh: Map<number, number[]>;
  texturesByMaterial: Map<number, number[]>;
  materialsByTexture: Map<number, number[]>;
  materialsByImage: Map<number, number[]>;
  skins: number;
  extensionsUsed: string[];
  extensionsRequired: string[];
}

function collectTextureRefs(value: unknown, path: string, out: TextureRef[], depth = 0): void {
  if (!isRecord(value) || depth > 4) return;
  for (const [key, child] of Object.entries(value)) {
    if (!isRecord(child)) continue;
    if (key.endsWith('Texture') && index(child.index) !== null) {
      const transform = isRecord(child.extensions) && isRecord(child.extensions.KHR_texture_transform) ? child.extensions.KHR_texture_transform : null;
      const override = transform ? index(transform.texCoord) : null;
      let uvAreaScale: number | null = 1;
      let uvTransformIssue: string | null = null;
      if (transform && transform.scale !== undefined) {
        const s = Array.isArray(transform.scale) && transform.scale.length === 2 && transform.scale.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (transform.scale as number[]) : null;
        const area = s ? Math.abs(s[0]! * s[1]!) : 0;
        if (!s) { uvAreaScale = null; uvTransformIssue = 'KHR_texture_transform.scale is not two finite numbers'; }
        else if (area === 0) { uvAreaScale = null; uvTransformIssue = 'KHR_texture_transform.scale is zero on one axis'; }
        else uvAreaScale = area;
      }
      out.push({ slot: path ? `${path}.${key}` : key, texture: child.index as number, texCoord: override ?? index(child.texCoord) ?? 0, uvAreaScale, uvTransformIssue });
    } else if (key === 'pbrMetallicRoughness' || key === 'extensions' || (path.startsWith('extensions') && !key.endsWith('Texture'))) {
      collectTextureRefs(child, path ? `${path}.${key}` : key, out, depth + 1);
    }
  }
}

function variantMaterialsOf(primitive: Json): number[] {
  const ext = isRecord(primitive.extensions) && isRecord(primitive.extensions.KHR_materials_variants) ? primitive.extensions.KHR_materials_variants : null;
  const out: number[] = [];
  if (ext) for (const m of list(ext.mappings)) { const material = isRecord(m) ? index(m.material) : null; if (material !== null && !out.includes(material)) out.push(material); }
  return out;
}

function compressionOf(primitive: Json, json: Json): 'draco' | 'meshopt' | null {
  if (isRecord(primitive.extensions) && 'KHR_draco_mesh_compression' in primitive.extensions) return 'draco';
  const views = list(json.bufferViews);
  const used = [...Object.values(isRecord(primitive.attributes) ? primitive.attributes : {}), primitive.indices];
  for (const accessorIndex of used) {
    const accessor = list(json.accessors)[index(accessorIndex) ?? -1];
    const view = isRecord(accessor) ? views[index(accessor.bufferView) ?? -1] : undefined;
    if (isRecord(view) && isRecord(view.extensions) && 'EXT_meshopt_compression' in view.extensions) return 'meshopt';
  }
  return null;
}

export function readSourceModel(json: Json): SourceModel {
  const rawNodes = list(json.nodes);
  const nodes: SourceNode[] = rawNodes.map((raw, i) => {
    const n = isRecord(raw) ? raw : {};
    const matrix = nums(n.matrix, 16);
    const t = nums(n.translation, 3) ?? [0, 0, 0];
    const r = nums(n.rotation, 4) ?? [0, 0, 0, 1];
    const s = nums(n.scale, 3) ?? [1, 1, 1];
    let local: Mat4 = matrix ?? composeTRS(t, r, s);
    let invalidTransform = false;
    if (!isFiniteMatrix(local)) { local = IDENTITY; invalidTransform = true; }
    const inst = isRecord(n.extensions) && isRecord(n.extensions.EXT_mesh_gpu_instancing) ? n.extensions.EXT_mesh_gpu_instancing : null;
    let instancing: SourceNode['instancing'] = null;
    if (inst && isRecord(inst.attributes)) {
      const a = inst.attributes;
      const accessors = list(json.accessors);
      const first = [a.TRANSLATION, a.ROTATION, a.SCALE].map(index).find((x) => x !== null);
      const def = first === undefined || first === null ? null : accessors[first];
      instancing = {
        ...(index(a.TRANSLATION) !== null ? { TRANSLATION: index(a.TRANSLATION)! } : {}),
        ...(index(a.ROTATION) !== null ? { ROTATION: index(a.ROTATION)! } : {}),
        ...(index(a.SCALE) !== null ? { SCALE: index(a.SCALE)! } : {}),
        count: isRecord(def) && index(def.count) !== null ? (def.count as number) : 0,
      };
    }
    return {
      index: i,
      name: text(n.name),
      parent: null,
      children: list(n.children).map(index).filter((c): c is number => c !== null && c < rawNodes.length && c !== i),
      mesh: index(n.mesh),
      local,
      invalidTransform,
      instancing,
    };
  });
  for (const node of nodes) for (const child of node.children) if (nodes[child]!.parent === null) nodes[child]!.parent = node.index;

  const meshes: SourceMesh[] = list(json.meshes).map((raw, i) => {
    const m = isRecord(raw) ? raw : {};
    return {
      index: i,
      name: text(m.name),
      primitives: list(m.primitives).map((p, j): SourcePrimitive => {
        const prim = isRecord(p) ? p : {};
        const attributes: Record<string, number> = {};
        if (isRecord(prim.attributes)) for (const [k, v] of Object.entries(prim.attributes)) if (index(v) !== null) attributes[k] = v as number;
        return {
          mesh: i,
          index: j,
          mode: typeof prim.mode === 'number' ? prim.mode : 4,
          material: index(prim.material),
          attributes,
          indices: index(prim.indices),
          compression: compressionOf(prim, json),
          morphTargets: list(prim.targets).length,
          variantMaterials: variantMaterialsOf(prim),
        };
      }),
    };
  });

  const materials: SourceMaterial[] = list(json.materials).map((raw, i) => {
    const m = isRecord(raw) ? raw : {};
    const textureRefs: TextureRef[] = [];
    collectTextureRefs(m, '', textureRefs);
    return { index: i, name: text(m.name), textureRefs, doubleSided: m.doubleSided === true, alphaMode: typeof m.alphaMode === 'string' ? m.alphaMode : 'OPAQUE' };
  });

  const textures: SourceTexture[] = list(json.textures).map((raw, i) => {
    const t = isRecord(raw) ? raw : {};
    const images: number[] = [];
    const add = (v: unknown) => { const n = index(v); if (n !== null && !images.includes(n)) images.push(n); };
    add(t.source);
    if (isRecord(t.extensions)) for (const ext of Object.values(t.extensions)) if (isRecord(ext)) add(ext.source);
    return { index: i, name: text(t.name), images };
  });

  const images: SourceImage[] = list(json.images).map((raw, i) => {
    const im = isRecord(raw) ? raw : {};
    return { index: i, name: text(im.name), mimeType: text(im.mimeType), bufferView: index(im.bufferView), uri: typeof im.uri === 'string' ? im.uri : null };
  });

  // Scene graph: default scene roots, depth-first, guarded against cycles and bad indices.
  const scenes = list(json.scenes);
  const defaultScene = scenes[index(json.scene) ?? 0];
  const roots = (isRecord(defaultScene) ? list(defaultScene.nodes).map(index).filter((n): n is number => n !== null && n < nodes.length) : nodes.filter((n) => n.parent === null).map((n) => n.index));
  const order: number[] = [];
  const world = new Map<number, Mat4>();
  const depth = new Map<number, number>();
  const stack: Array<{ node: number; parent: Mat4; depth: number }> = roots.slice().reverse().map((node) => ({ node, parent: IDENTITY, depth: 0 }));
  while (stack.length > 0) {
    const { node, parent, depth: d } = stack.pop()!;
    if (world.has(node)) continue;
    const m = multiply(parent, nodes[node]!.local);
    world.set(node, m);
    depth.set(node, d);
    order.push(node);
    for (const child of nodes[node]!.children.slice().reverse()) stack.push({ node: child, parent: m, depth: d + 1 });
  }

  const nodesByMesh = new Map<number, number[]>();
  for (const n of order) {
    const mesh = nodes[n]!.mesh;
    if (mesh !== null) nodesByMesh.set(mesh, [...(nodesByMesh.get(mesh) ?? []), n]);
  }
  const texturesByMaterial = new Map<number, number[]>();
  const materialsByTexture = new Map<number, number[]>();
  const materialsByImage = new Map<number, number[]>();
  for (const material of materials) {
    for (const ref of material.textureRefs) {
      texturesByMaterial.set(material.index, [...new Set([...(texturesByMaterial.get(material.index) ?? []), ref.texture])]);
      materialsByTexture.set(ref.texture, [...new Set([...(materialsByTexture.get(ref.texture) ?? []), material.index])]);
      for (const image of textures[ref.texture]?.images ?? []) {
        materialsByImage.set(image, [...new Set([...(materialsByImage.get(image) ?? []), material.index])]);
      }
    }
  }

  return {
    json, nodes, meshes, materials, textures, images, roots, order, world, depth, nodesByMesh,
    texturesByMaterial, materialsByTexture, materialsByImage,
    skins: list(json.skins).length,
    extensionsUsed: list(json.extensionsUsed).filter((x): x is string => typeof x === 'string'),
    extensionsRequired: list(json.extensionsRequired).filter((x): x is string => typeof x === 'string'),
  };
}

export function nodeName(model: SourceModel, node: number): string {
  const n = model.nodes[node];
  return n?.name ?? `Node ${node}`;
}