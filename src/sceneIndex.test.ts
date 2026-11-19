import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { buildCleanTexturedGlb, buildCorruptTextureGlb, buildDefectsDemoGlb, buildMissingUvGlb } from '../scripts/fixtures.mjs';
import { readSourceModel } from './analysis/source';
import { parseGlbContainer } from './glb';
import { createGltfParser } from './gltfParse';
import { objectsForTarget } from './sceneIndex';
import { stubImageDecoding } from './testUtils';

beforeEach(() => stubImageDecoding());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const sourceOf = (glb: Uint8Array) => {
  const parsed = parseGlbContainer(toArrayBuffer(glb));
  if (!parsed.ok) throw new Error('fixture is not a GLB');
  return readSourceModel(parsed.container.json);
};
const names = (objects: Object3D[]) => objects.map((o) => o.name).sort();

describe('scene index: source associations', () => {
  it('maps glTF node, primitive and material indices to the right objects', async () => {
    const glb = buildSideTableGlb();
    const { index } = await createGltfParser()(toArrayBuffer(glb));
    const source = sourceOf(glb);
    // node 1 = TableTop, node 3 = "Legs" group, node 4 = Leg_FrontLeft
    expect(index.nodeObjects.get(4)!.name).toBe('Leg_FrontLeft');
    expect(names(objectsForTarget({ kind: 'node', node: 3, label: '' }, index, source))).toEqual(['Leg_BackLeft', 'Leg_BackRight', 'Leg_FrontLeft', 'Leg_FrontRight']);
    expect(names(objectsForTarget({ kind: 'primitive', node: 1, mesh: 0, primitive: 0, label: '' }, index, source))).toEqual(['TableTop']);
    expect(names(objectsForTarget({ kind: 'material', material: 0, label: '' }, index, source))).toEqual(['LowerShelf', 'TableTop']);
    expect(objectsForTarget({ kind: 'material', material: 1, label: '' }, index, source)).toHaveLength(4);
    expect(objectsForTarget({ kind: 'file', label: '' }, index, source)).toEqual([]);
    expect(index.droppedTextures).toEqual([]);
  });

  it('resolves texture and image targets through the materials that use them', async () => {
    const glb = buildMissingUvGlb();
    const { index } = await createGltfParser()(toArrayBuffer(glb));
    const source = sourceOf(glb);
    expect(names(objectsForTarget({ kind: 'texture', texture: 0, label: '' }, index, source))).toEqual(['SeatCushion']);
    expect(names(objectsForTarget({ kind: 'image', image: 0, label: '' }, index, source))).toEqual(['SeatCushion']);
  });

  it('a clean textured model has no dropped textures and no loader errors', async () => {
    const parsed = await createGltfParser()(toArrayBuffer(buildCleanTexturedGlb()));
    expect(parsed.index.droppedTextures).toEqual([]);
    expect(parsed.loaderErrors).toEqual([]);
  });
});

describe('the loader silently drops textures that fail to decode', () => {
  it('still returns a scene, but the index reports the missing slot and the loader error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const parsed = await createGltfParser()(toArrayBuffer(buildCorruptTextureGlb()));
    expect(parsed.scene.children.length).toBeGreaterThan(0); // a scene came back...
    expect(parsed.index.droppedTextures).toEqual([{ material: 0, slot: 'pbrMetallicRoughness.baseColorTexture', texture: 0, property: 'map' }]);
    expect(parsed.loaderErrors).toHaveLength(1); // ...and the failure is visible
    expect(consoleError).toHaveBeenCalled();
  });

  it('identifies which of several materials lost its texture', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const parsed = await createGltfParser()(toArrayBuffer(buildDefectsDemoGlb()));
    // Fabric (material 1, truncated image) loses its map; Upholstery (0) and Trim (2) keep theirs
    expect(parsed.index.droppedTextures.map((d) => d.material)).toEqual([1]);
  });
});