import type { SourceModel } from './source';
import type { Target } from './types';

const quote = (name: string | null) => (name ? ` \u201c${name}\u201d` : '');

export function nodeLabel(model: SourceModel, node: number): string {
  const name = model.nodes[node]?.name ?? null;
  return name ? `Node ${node} \u201c${name}\u201d` : `Node ${node} (unnamed)`;
}

export const nodeTarget = (model: SourceModel, node: number): Target => ({ kind: 'node', node, label: nodeLabel(model, node) });
export const materialTarget = (model: SourceModel, material: number): Target => ({ kind: 'material', material, label: `Material ${material}${quote(model.materials[material]?.name ?? null)}` });
export const textureTarget = (model: SourceModel, texture: number): Target => ({ kind: 'texture', texture, label: `Texture ${texture}${quote(model.textures[texture]?.name ?? model.images[model.textures[texture]?.images[0] ?? -1]?.name ?? null)}` });
export const imageTarget = (model: SourceModel, image: number): Target => ({ kind: 'image', image, label: `Image ${image}${quote(model.images[image]?.name ?? null)}` });
export const fileTarget = (): Target => ({ kind: 'file', label: 'Whole file' });

/** One primitive target per node that uses the mesh (capped, so a widely reused mesh stays readable). */
export function primitiveTargets(model: SourceModel, mesh: number, primitive: number, cap = 8): Target[] {
  return (model.nodesByMesh.get(mesh) ?? []).slice(0, cap).map((node) => ({
    kind: 'primitive' as const,
    node,
    mesh,
    primitive,
    label: `${nodeLabel(model, node)} \u00b7 primitive ${primitive}`,
  }));
}

/** Source index key used to compare targets. */
export function targetKey(t: Target): string {
  switch (t.kind) {
    case 'file': return 'file';
    case 'node': return `node:${t.node}`;
    case 'primitive': return `primitive:${t.node}:${t.mesh}:${t.primitive}`;
    case 'material': return `material:${t.material}`;
    case 'texture': return `texture:${t.texture}`;
    case 'image': return `image:${t.image}`;
  }
}