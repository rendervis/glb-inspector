// Transform_Module: conservative, reusable GLB cleanup. Pure: bytes in, bytes out. No DOM, no Inspector imports.
//
//   optimizeGlb(bytes, { dedup, prune, resizedImages })  ->  { ok: true, output, report } | { ok: false, error }
//
// Allowed transforms: replace resized images (done by the caller's resize worker), dedup, prune. Nothing else.
import { applyResizedImages, cleanupSteps, countProperties, createIO, LIBRARY_VERSION } from './apply';
import { scanGlb } from './scan';
import { readGlbJson } from './glbIO';
import { markMaterials, recordTextureIdentities, repackGlb, restoreTextureIdentities } from './textureIdentity';
import type { TransformName, TransformOptions, TransformResult } from './types';

export { scanGlb } from './scan';
export { SUPPORTED_EXTENSIONS, SUPPORTED_IMAGE_MIME_TYPES } from './supported';
export { LIBRARY_VERSION } from './apply';
export type * from './types';

export async function optimizeGlb(input: Uint8Array, options: TransformOptions): Promise<TransformResult> {
  // 1. Refuse unsupported content BEFORE the library sees the bytes.
  const scan = scanGlb(input);
  if (!scan.ok) return { ok: false, error: scan.error };
  const resized = options.resizedImages ?? new Map();
  if (!options.dedup && !options.prune && resized.size === 0) {
    return { ok: false, error: { kind: 'no-operations', message: 'No operation was selected, so there is nothing to do.' } };
  }
  try {
    const io = createIO();
    const copy = input.slice(); // a private copy: the library can never alias the caller's bytes
    const doc = await io.readBinary(copy);
    const before = countProperties(doc);
    // texture names and extras are not modelled by the library: record them, and mark materials to find them again
    const inputJson = readGlbJson(input);
    const identities = inputJson.ok ? recordTextureIdentities(inputJson.json) : new Map();
    markMaterials(doc, identities);
    const applied: TransformName[] = [];
    if (resized.size > 0) {
      applyResizedImages(doc, resized);
      applied.push('textureResize');
    }
    const steps = cleanupSteps(options);
    if (steps.length > 0) {
      await doc.transform(...steps.map((s) => s.run));
      applied.push(...steps.map((s) => s.name));
    }
    let output = await io.writeBinary(doc);
    if (identities.size > 0 && inputJson.ok) {
      const written = readGlbJson(output);
      if (!written.ok) return { ok: false, error: { kind: 'transform-failed', message: `The optimizer wrote an unreadable file: ${written.message}. No output was produced.` } };
      const restored = restoreTextureIdentities(written.json, inputJson.json, identities);
      if (!restored.ok) return { ok: false, error: { kind: 'transform-failed', message: restored.message } };
      output = repackGlb(output, written.json);
    }
    // Count from what was actually written, not from the working document.
    const after = countProperties(await createIO().readBinary(output.slice()));
    return {
      ok: true,
      output,
      report: {
        applied,
        inputBytes: input.byteLength,
        outputBytes: output.byteLength,
        before,
        after,
        resizedImages: [...resized].sort(([a], [b]) => a - b).map(([index, r]) => ({ index, fromBytes: r.fromBytes, toBytes: r.bytes.byteLength, toSize: [r.width, r.height] as [number, number] })),
        library: { name: '@gltf-transform', version: LIBRARY_VERSION },
      },
    };
  } catch (error) {
    return { ok: false, error: { kind: 'transform-failed', message: `The optimizer failed: ${error instanceof Error ? error.message : String(error)}. No output was produced.` } };
  }
}