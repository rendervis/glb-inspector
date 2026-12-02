// Transform_Module: conservative, reusable GLB cleanup. Pure: bytes in, bytes out. No DOM, no Inspector imports.
//
//   optimizeGlb(bytes, { dedup, prune, resizedImages })  ->  { ok: true, output, report } | { ok: false, error }
//
// Allowed transforms: replace resized or re-encoded images (done by the caller's worker; PNG, JPEG or WebP), dedup, prune, and\n// (last) Draco or Meshopt geometry compression. Nothing else.
import { applyPlacement, applyResizedImages, applyUvEdit, orientFaces, uvEditProblem, applySimplification, collectSimplifyInput, cleanupSteps, countProperties, createIO, LIBRARY_VERSION, placementProblem, prepareCompression, quantizationFor } from './apply';
import { scanGlb } from './scan';
import { readGlbJson } from './glbIO';
import { markerKeyFor, markMaterials, recordTextureIdentities, repackGlb, restoreTextureIdentities } from './textureIdentity';
import type { TransformName, TransformOptions, TransformReport, TransformResult } from './types';

export { scanGlb } from './scan';
export { SUPPORTED_EXTENSIONS, SUPPORTED_IMAGE_MIME_TYPES } from './supported';
export { LIBRARY_VERSION } from './apply';
export type * from './types';

export async function optimizeGlb(input: Uint8Array, options: TransformOptions): Promise<TransformResult> {
  // 1. Refuse unsupported content BEFORE the library sees the bytes.
  const scan = scanGlb(input);
  if (!scan.ok) return { ok: false, error: scan.error };
  const resized = options.resizedImages ?? new Map();
  const compression = options.compression ?? 'none';
  if (!options.dedup && !options.prune && resized.size === 0 && compression === 'none' && !options.placement && !options.simplify && !(options.uvEdits && options.uvEdits.length > 0) && !options.orientFaces) {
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
    const markerKey = inputJson.ok ? markerKeyFor(inputJson.json) : '';
    markMaterials(doc, identities, markerKey);
    const applied: TransformName[] = [];
    let replaced: Array<{ index: number; fromMime: string; toMime: string }> = [];
    if (resized.size > 0) {
      replaced = applyResizedImages(doc, resized);
      applied.push('textureResize');
    }
    // Simplification: the injected function picks new indices; unused vertices are dropped; cleanup then tidies what is left.
    let simplified: TransformReport['simplified'] = null;
    if (options.simplify) {
      const input = collectSimplifyInput(doc);
      const outcome = options.simplify(input.meshes, input.context);
      if (outcome.replacements.size > 0) {
        applySimplification(doc, outcome.replacements);
        applied.push('simplify');
      }
      simplified = { ...outcome.report, skipped: [...input.skipped, ...outcome.report.skipped].sort((a, b) => a.mesh - b.mesh) };
    }
    // Flipped faces: after simplify (it works on the final triangles), before cleanup (indices are still the input file's).
    let oriented: NonNullable<TransformReport['oriented']> = [];
    if (options.orientFaces) { oriented = orientFaces(doc); if (oriented.length > 0) applied.push('orientFaces'); }
    // UV edit: after simplify (which rewrites the vertices), before cleanup and compression (which would encode the UVs).
    let uvEdited: NonNullable<TransformReport['uvEdited']> = [];
    if (options.uvEdits && options.uvEdits.length > 0) {
      const problem = inputJson.ok ? uvEditProblem(inputJson.json, options.uvEdits) : 'The file could not be read to check the UV edit.';
      if (problem) return { ok: false, error: { kind: 'transform-failed', message: problem } };
      uvEdited = applyUvEdit(doc, inputJson.ok ? inputJson.json : {}, options.uvEdits);
      if (uvEdited.length > 0) applied.push('uvEdit');
    }
    const steps = cleanupSteps(options);
    if (steps.length > 0) {
      await doc.transform(...steps.map((s) => s.run));
      applied.push(...steps.map((s) => s.name));
    }
    // Placement: after cleanup, before compression (the quantizer must see the final transforms).
    if (options.placement) {
      const problem = placementProblem(doc);
      if (problem) return { ok: false, error: { kind: 'transform-failed', message: problem } };
      applyPlacement(doc, options.placement);
      applied.push('placement');
    }
    // Compression runs LAST: it sees the document after resize/encode and cleanup.
    // A compression that does not make the file smaller is not kept: a small mesh can grow by the codec's own overhead.
    // The uncompressed bytes are written first, because preparing Meshopt quantizes the document in place.
    let output = await io.writeBinary(doc);
    let compressionSkipped: string | null = null;
    let compressed = false;
    if (compression !== 'none') {
      const plainBytes = output.byteLength;
      const packed = await (await prepareCompression(doc, compression, options.codecs)).io.writeBinary(doc);
      const name = compression === 'draco' ? 'Draco' : 'Meshopt';
      if (packed.byteLength < plainBytes) { output = packed; compressed = true; applied.push('compression'); }
      else compressionSkipped = `${name} compression did not make this file smaller (${packed.byteLength.toLocaleString('en-US')} bytes compressed, ${plainBytes.toLocaleString('en-US')} without), so the geometry was written uncompressed.`;
    }
    if (identities.size > 0 && inputJson.ok) {
      const written = readGlbJson(output);
      if (!written.ok) return { ok: false, error: { kind: 'transform-failed', message: `The optimizer wrote an unreadable file: ${written.message}. No output was produced.` } };
      const restored = restoreTextureIdentities(written.json, inputJson.json, identities, markerKey);
      if (!restored.ok) return { ok: false, error: { kind: 'transform-failed', message: restored.message } };
      output = repackGlb(output, written.json);
    }
    // Count from what was actually written, not from the working document.
    // (A compressed file would need the decoders to be read back; the document that was just written has the same properties.)
    const after = compressed ? countProperties(doc) : countProperties(await createIO().readBinary(output.slice()));
    const declared = compressed ? readGlbJson(output) : null;
    const used = declared && declared.ok && Array.isArray(declared.json.extensionsUsed) ? declared.json.extensionsUsed : [];
    const writtenKind = compression === 'draco' && used.includes('KHR_draco_mesh_compression') ? 'draco' : compression === 'meshopt' && used.includes('EXT_meshopt_compression') ? 'meshopt' : null;
    return {
      ok: true,
      output,
      report: {
        applied,
        inputBytes: input.byteLength,
        outputBytes: output.byteLength,
        before,
        after,
        resizedImages: [...resized].sort(([a], [b]) => a - b).map(([index, r]) => ({ index, fromBytes: r.fromBytes, toBytes: r.bytes.byteLength, toSize: [r.width, r.height] as [number, number], fromMime: replaced.find((x) => x.index === index)?.fromMime ?? 'unknown', toMime: r.mimeType })),
        compression: writtenKind,
        compressionSkipped,
        quantization: writtenKind ? quantizationFor(writtenKind) : null,
        placement: options.placement ? { factor: options.placement.factor, offset: [...options.placement.offset] as [number, number, number] } : null,
        simplified, ...(oriented.length > 0 ? { oriented } : {}),
        uvEdited,
        library: { name: '@gltf-transform', version: LIBRARY_VERSION },
      },
    };
  } catch (error) {
    return { ok: false, error: { kind: 'transform-failed', message: `The optimizer failed: ${error instanceof Error ? error.message : String(error)}. No output was produced.` } };
  }
}