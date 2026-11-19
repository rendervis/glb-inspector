import { Texture, type Material, type Object3D } from 'three';

interface Disposable {
  dispose(): void;
}

function texturesOf(material: Material): Texture[] {
  const found: Texture[] = [];
  for (const value of Object.values(material)) {
    if (value instanceof Texture) found.push(value);
  }
  // ShaderMaterial-style uniforms hold textures as { value }.
  const uniforms = (material as Material & { uniforms?: Record<string, { value?: unknown }> }).uniforms;
  if (uniforms) {
    for (const uniform of Object.values(uniforms)) {
      if (uniform?.value instanceof Texture) found.push(uniform.value);
    }
  }
  return found;
}

/**
 * Release the GPU-side resources (geometries, materials, textures, skeletons, instance buffers) of an
 * object tree. Resources shared by several meshes are disposed exactly once per call.
 *
 * This function does not decide WHO may dispose; the InspectorController is the single owner of
 * loaded models and is the only caller in the application.
 */
export function disposeObject3D(root: Object3D): void {
  const unique = new Set<Disposable>();
  root.traverse((object) => {
    const item = object as Object3D & {
      geometry?: Disposable;
      material?: Material | Material[];
      skeleton?: Disposable;
      isInstancedMesh?: boolean;
    };
    if (item.geometry) unique.add(item.geometry);
    if (item.skeleton) unique.add(item.skeleton);
    if (item.isInstancedMesh) unique.add(item as unknown as Disposable);
    const materials = Array.isArray(item.material) ? item.material : item.material ? [item.material] : [];
    for (const material of materials) {
      unique.add(material);
      for (const texture of texturesOf(material)) unique.add(texture);
    }
  });
  // Decoded ImageBitmaps hold memory outside the JS heap and are not freed by Texture.dispose().
  const bitmaps = new Set<{ close(): void }>();
  for (const resource of unique) {
    if (resource instanceof Texture) {
      for (const data of [resource.image, resource.source?.data]) {
        if (data && typeof (data as { close?: unknown }).close === 'function') bitmaps.add(data as { close(): void });
      }
    }
  }
  for (const resource of unique) resource.dispose();
  for (const bitmap of bitmaps) bitmap.close();
}

/**
 * Free the GPU-side copies of a model that is hidden but must be shown again later. Geometries, materials, textures and
 * skeletons are disposed (three.js re-uploads them on the next render), but ImageBitmaps are NOT closed, so the
 * model stays displayable. Permanent release is disposeObject3D, which only the controller calls.
 */
export function releaseGpuResources(root: Object3D): void {
  const unique = new Set<Disposable>();
  root.traverse((object) => {
    const item = object as Object3D & { geometry?: Disposable; material?: Material | Material[]; skeleton?: Disposable };
    if (item.geometry) unique.add(item.geometry);
    if (item.skeleton) unique.add(item.skeleton);
    const materials = Array.isArray(item.material) ? item.material : item.material ? [item.material] : [];
    for (const material of materials) {
      unique.add(material);
      for (const texture of texturesOf(material)) unique.add(texture);
    }
  });
  for (const resource of unique) resource.dispose();
}