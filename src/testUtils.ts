// Test helpers only; never imported by application code.
import { vi } from 'vitest';
import { decodePng } from '../scripts/pngTools.mjs';
import { InspectorController } from './controller';
import { emptySceneIndex, type ParsedModel } from './sceneIndex';
import {
  BoxGeometry,
  Bone,
  Group,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  Skeleton,
  SkinnedMesh,
  Texture,
  type Material,
  type Object3D,
} from 'three';

export const parsedOf = (scene: Object3D): ParsedModel => ({ scene, index: emptySceneIndex(), loaderErrors: [] });

/** A controller whose parser returns plain scenes (wrapped as ParsedModel). */
export function makeController(parse: (buffer: ArrayBuffer) => Promise<Object3D>): InspectorController {
  return new InspectorController(async (buffer) => parsedOf(await parse(buffer)));
}

export interface Resource {
  dispose(): void;
}

/** Counts how many times each unique resource under `root` is disposed. */
export function trackResources(root: Object3D) {
  const counts = new Map<Resource, number>();
  const watch = (resource: Resource): void => {
    if (counts.has(resource)) return;
    counts.set(resource, 0);
    const bump = () => counts.set(resource, counts.get(resource)! + 1);
    const dispatcher = resource as Resource & { addEventListener?: (type: string, listener: () => void) => void };
    if (typeof dispatcher.addEventListener === 'function') {
      dispatcher.addEventListener('dispose', bump);
    } else {
      const original = resource.dispose.bind(resource);
      resource.dispose = () => { bump(); original(); };
    }
  };
  root.traverse((object) => {
    const item = object as Object3D & { geometry?: Resource; material?: Material | Material[]; skeleton?: Resource; isInstancedMesh?: boolean };
    if (item.geometry) watch(item.geometry);
    if (item.skeleton) watch(item.skeleton);
    if (item.isInstancedMesh) watch(item as unknown as Resource);
    for (const material of Array.isArray(item.material) ? item.material : item.material ? [item.material] : []) {
      watch(material);
      for (const value of Object.values(material)) if (value instanceof Texture) watch(value);
    }
  });
  return {
    resources: [...counts.keys()],
    count: (resource: Resource) => counts.get(resource) ?? 0,
    /** Disposal count of every unique resource, in discovery order. */
    all: () => [...counts.values()],
  };
}

/**
 * A scene in which resources are deliberately shared: one geometry on three meshes, one material on two
 * meshes, one texture in two slots and in two materials, a material array, and one skeleton on two skinned meshes.
 */
export function makeSharedScene(): Group {
  const geometry = new BoxGeometry();
  const texture = new Texture();
  const otherTexture = new Texture();
  const shared = new MeshStandardMaterial({ map: texture, emissiveMap: texture, aoMap: otherTexture });
  const second = new MeshStandardMaterial({ map: texture });
  const third = new MeshStandardMaterial();

  const scene = new Group();
  scene.add(new Mesh(geometry, shared), new Mesh(geometry, shared), new Mesh(geometry, [second, third]));
  scene.add(new Mesh(new BoxGeometry(), second));

  const skeleton = new Skeleton([new Bone()]);
  const skinnedA = new SkinnedMesh(geometry, third);
  const skinnedB = new SkinnedMesh(geometry, third);
  skinnedA.bind(skeleton);
  skinnedB.bind(skeleton);
  scene.add(skinnedA, skinnedB, new InstancedMesh(geometry, third, 2));
  return scene;
}

/**
 * Node has no image decoder and no `self`. This stubs both for GLTFLoader: createImageBitmap really decodes PNGs
 * (so a truncated PNG rejects, exactly like a browser) and `self` is the global object. Call vi.unstubAllGlobals() after.
 */
export function stubImageDecoding(): void {
  vi.stubGlobal('self', globalThis);
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => {
    const { width, height } = decodePng(new Uint8Array(await blob.arrayBuffer()));
    return { width, height, close() {} };
  });
}