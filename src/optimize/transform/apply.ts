// The only module code that touches @gltf-transform. Order is fixed: replace resized images, dedup, prune.
import { Document, ImageUtils, Logger, PropertyType, WebIO } from '@gltf-transform/core';
import {
  KHRLightsPunctual, KHRMaterialsClearcoat, KHRMaterialsEmissiveStrength, KHRMaterialsIOR, KHRMaterialsSheen, KHRMaterialsSpecular,
  KHRMaterialsTransmission, KHRMaterialsUnlit, KHRMaterialsVariants, KHRMaterialsVolume, KHRMeshQuantization, KHRTextureTransform,
} from '@gltf-transform/extensions';
import { dedup, prune } from '@gltf-transform/functions';
import type { PropertyCounts, ResizedImage, TransformName } from './types';

/** Pinned in package.json; a test asserts the two agree. */
export const LIBRARY_VERSION = '4.5.1';

/** One class per entry of SUPPORTED_EXTENSIONS. */
export const EXTENSION_CLASSES = [
  KHRMaterialsUnlit, KHRMaterialsEmissiveStrength, KHRMaterialsIOR, KHRMaterialsSpecular, KHRMaterialsClearcoat, KHRMaterialsSheen,
  KHRMaterialsTransmission, KHRMaterialsVolume, KHRMaterialsVariants, KHRTextureTransform, KHRLightsPunctual, KHRMeshQuantization,
];

export function createIO(): WebIO {
  // Silent: the library otherwise prints progress ("prune: Removed ...") to the console.
  return new WebIO().registerExtensions(EXTENSION_CLASSES).setLogger(new Logger(Logger.Verbosity.SILENT));
}

export function countProperties(doc: Document): PropertyCounts {
  const root = doc.getRoot();
  return {
    nodes: root.listNodes().length,
    meshes: root.listMeshes().length,
    primitives: root.listMeshes().reduce((n, m) => n + m.listPrimitives().length, 0),
    materials: root.listMaterials().length,
    textures: root.listTextures().length,
    accessors: root.listAccessors().length,
    animations: root.listAnimations().length,
  };
}

/** Put the resized bytes into the document's textures (a glTF-Transform Texture is a glTF image). */
export function applyResizedImages(doc: Document, images: ReadonlyMap<number, ResizedImage>): void {
  const textures = doc.getRoot().listTextures();
  for (const [index, resized] of [...images].sort(([a], [b]) => a - b)) {
    const texture = textures[index];
    if (!texture) throw new Error(`Image ${index} does not exist in the file.`);
    const current = texture.getImage();
    // Guards the assumption that the library lists textures in image order.
    if (!current || current.byteLength !== resized.fromBytes) throw new Error(`Image ${index} is not the image that was resized (its size differs), so it was not replaced.`);
    const size = ImageUtils.getSize(resized.bytes, resized.mimeType);
    if (!size || size[0] !== resized.width || size[1] !== resized.height) throw new Error(`Image ${index} does not have the size it was reported to have.`);
    texture.setImage(resized.bytes.slice()).setMimeType(resized.mimeType);
  }
}

/** The conservative cleanup steps, built in the fixed order. */
export function cleanupSteps(options: { dedup: boolean; prune: boolean }) {
  const steps: Array<{ name: TransformName; run: ReturnType<typeof dedup> }> = [];
  if (options.dedup) {
    steps.push({
      name: 'dedup',
      run: dedup({
        // Only binary payloads are shared: accessor data and image data. MATERIAL is deliberately absent: two material slots
        // with equal values (even an equal name, or no name) are separate identities that a configurator may change
        // independently. MESH is absent for the same reason (a mesh is a logical part). Skins, nodes and animations are
        // never merged either.
        propertyTypes: [PropertyType.ACCESSOR, PropertyType.TEXTURE],
        // Identical content under different names is NOT merged: names are identities.
        keepUniqueNames: true,
      }),
    });
  }
  if (options.prune) {
    steps.push({
      name: 'prune',
      run: prune({
        // Only data nothing refers to. Never nodes, skins, cameras or animations. PRIMITIVE and PRIMITIVE_TARGET are listed
        // only so that the orphaned primitives of a removed mesh stop keeping its material alive; a primitive of a live
        // mesh has a parent and is never touched.
        propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.PRIMITIVE, PropertyType.PRIMITIVE_TARGET, PropertyType.MATERIAL, PropertyType.TEXTURE],
        keepLeaves: true, // no node is removed: hierarchy and names stay
        keepAttributes: true, // UV sets, tangents and colours stay even if no material uses them
        keepIndices: true,
        keepSolidTextures: true, // textures are not replaced by factors
        keepExtras: true,
      }),
    });
  }
  return steps;
}