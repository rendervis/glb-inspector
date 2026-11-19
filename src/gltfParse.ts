import { LoadingManager, type Object3D } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { analyzeGlb } from './analysis';
import { preflightContainer } from './safety/preflight';
import { formatViolation } from './safety/violation';
import { describeCategory } from './externalRefs';
import { buildSceneIndex, type ParsedModel } from './sceneIndex';

/** Node index -> final Object3D, from the loader's own node cache (already settled once parse has finished). */
async function collectNodeObjects(parser: unknown): Promise<Map<number, Object3D>> {
  const cache = (parser as { nodeCache?: Record<string, Promise<Object3D>> }).nodeCache ?? {};
  const entries = await Promise.all(Object.entries(cache).map(async ([key, pending]) => [Number(key), await pending] as const));
  return new Map(entries);
}

export type GltfParser = (buffer: ArrayBuffer) => Promise<ParsedModel>;

export function isLocalUrl(url: string): boolean {
  return /^(data|blob):/i.test(url);
}

/**
 * Layer 3 of the request guard. Every URL the loader resolves must be a data: or blob: URL;
 * anything else throws before a request object exists. (An empty base path does NOT stop
 * absolute URLs, which is why this exists.) `onItemError` receives resources the loader failed to load.
 */
export function createBlockingManager(onBlockedRequest?: (url: string) => void, onItemError?: (url: string) => void): LoadingManager {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (isLocalUrl(url)) return url;
    onBlockedRequest?.(url);
    throw new Error(`Blocked request to a non-embedded resource: ${url}`);
  });
  if (onItemError) manager.onError = onItemError;
  return manager;
}

/**
 * Parse a GLB with Three's GLTFLoader.
 *
 * Layer 1: the controller inspects the JSON and never calls this for files with external references.
 * Layer 2: this function re-inspects the buffer itself and refuses before GLTFLoader is created.
 * Layer 3: the loader runs with a blocking LoadingManager (see above).
 * The page's Content-Security-Policy is an additional, browser-enforced backstop.
 *
 * GLTFLoader resolves a texture that fails to decode to `null` and carries on, so a returned scene does NOT mean every
 * texture loaded. The result therefore includes the source associations and the list of texture slots the loaded
 * materials are missing (`index.droppedTextures`), plus any resource errors the loader reported (`loaderErrors`).
 */
export function createGltfParser(onBlockedRequest?: (url: string) => void): GltfParser {
  return (buffer) =>
    new Promise<ParsedModel>((resolve, reject) => {
      const analysis = analyzeGlb(buffer);
      if (analysis.kind === 'invalid') {
        reject(new Error(analysis.errors.join(' ')));
        return;
      }
      if (analysis.kind === 'rejected') {
        reject(new Error(analysis.errors.join(' ')));
        return;
      }
      const preflight = preflightContainer(buffer, analysis.container);
      if (preflight.violations.length > 0) {
        reject(new Error(preflight.violations.map(formatViolation).join(' ')));
        return;
      }
      if (analysis.kind === 'blocked') {
        const first = analysis.references[0]!;
        reject(new Error(`${analysis.references.length} external reference(s) refused, for example ${first.kind}[${first.index}] (${describeCategory(first.category)}).`));
        return;
      }
      const loaderErrors: string[] = [];
      const loader = new GLTFLoader(createBlockingManager(onBlockedRequest, (url) => loaderErrors.push(url)));
      try {
        loader.parse(
          buffer,
          '',
          (gltf) => {
            collectNodeObjects(gltf.parser)
              .then((nodes) => {
                const associations = gltf.parser.associations as unknown as Map<unknown, never>;
                resolve({ scene: gltf.scene, index: buildSceneIndex(gltf.scene, associations, gltf.parser.json as Record<string, unknown>, nodes), loaderErrors });
              })
              .catch((error: unknown) => reject(error instanceof Error ? error : new Error(String(error))));
          },
          (error) => {
            const message = error instanceof Error ? error.message : (error as { message?: string })?.message;
            reject(new Error(message || 'The glTF loader could not parse this model.'));
          },
        );
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
}