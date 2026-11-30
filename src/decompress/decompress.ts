// Decodes Draco and Meshopt compressed geometry into a plain GLB, so the preview, the analysis and the comparison only ever
// see plain data. Bytes in, bytes out. No DOM, no Inspector imports: it runs in a worker and in Node tests. The caller keeps the
// original bytes for identity and download.
import { Logger, WebIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRDracoMeshCompression } from '@gltf-transform/extensions';
import { EXTENSION_CLASSES } from '../optimize/transform/apply';
import { readGlbJson, type Json } from '../optimize/transform/glbIO';
import { markerKeyFor, markMaterials, recordTextureIdentities, repackGlb, restoreTextureIdentities } from '../optimize/transform/textureIdentity';

export type Compression = 'draco' | 'meshopt' | 'both';

/** Loaders for the decoders; each is called only when the file needs that codec. In the app they load the bundled WebAssembly. */
export interface DecompressCodecs {
  draco(): Promise<unknown>;
  meshopt(): Promise<unknown>;
}

export type DecompressResult = { ok: true; bytes: Uint8Array<ArrayBuffer>; codec: Compression } | { ok: false; message: string };

const DRACO = 'KHR_draco_mesh_compression';
const MESHOPT = 'EXT_meshopt_compression';
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const hasKey = (extensions: unknown, key: string) => isRecord(extensions) && key in extensions;

/** Which codecs the JSON uses: declared in extensionsUsed or extensionsRequired, or present on a primitive or buffer view. */
export function compressionOf(json: unknown): Compression | null {
  if (!isRecord(json)) return null;
  const declared = [...list(json.extensionsUsed), ...list(json.extensionsRequired)];
  let draco = declared.includes(DRACO);
  let meshopt = declared.includes(MESHOPT);
  if (!draco) {
    draco = list(json.meshes).some((m) => isRecord(m) && list(m.primitives).some((p) => isRecord(p) && hasKey(p.extensions, DRACO)));
  }
  if (!meshopt) {
    meshopt = list(json.bufferViews).some((v) => isRecord(v) && hasKey(v.extensions, MESHOPT));
  }
  return draco && meshopt ? 'both' : draco ? 'draco' : meshopt ? 'meshopt' : null;
}

/** True when the JSON uses KHR_draco_mesh_compression or EXT_meshopt_compression. */
export function needsDecompression(json: unknown): boolean {
  return compressionOf(json) !== null;
}

export async function decompressGlb(input: Uint8Array, codecs: DecompressCodecs): Promise<DecompressResult> {
  const inputJson = readGlbJson(input);
  if (!inputJson.ok) return { ok: false, message: inputJson.message };
  const codec = compressionOf(inputJson.json);
  if (codec === null) return { ok: false, message: 'The file has no compressed geometry to decode.' };
  try {
    const io = new WebIO().registerExtensions([...EXTENSION_CLASSES, KHRDracoMeshCompression, EXTMeshoptCompression]).setLogger(new Logger(Logger.Verbosity.SILENT));
    const dependencies: Record<string, unknown> = {};
    if (codec !== 'meshopt') dependencies['draco3d.decoder'] = await codecs.draco();
    if (codec !== 'draco') dependencies['meshopt.decoder'] = await codecs.meshopt();
    io.registerDependencies(dependencies);
    const doc = await io.readBinary(input.slice()); // a private copy: the library can never alias the caller's bytes
    // texture names and extras are not modelled by the library: record them and mark materials to find them again
    const identities = recordTextureIdentities(inputJson.json);
    const markerKey = markerKeyFor(inputJson.json);
    markMaterials(doc, identities, markerKey);
    // Without the compression extensions the writer stores plain accessors (and needs no encoder).
    for (const ext of doc.getRoot().listExtensionsUsed()) if (ext.extensionName === DRACO || ext.extensionName === MESHOPT) ext.dispose();
    let output = await io.writeBinary(doc);
    if (identities.size > 0) {
      const written = readGlbJson(output);
      if (!written.ok) return { ok: false, message: `The decoded file could not be read back: ${written.message}` };
      const restored = restoreTextureIdentities(written.json, inputJson.json, identities, markerKey);
      if (!restored.ok) return { ok: false, message: restored.message };
      output = repackGlb(output, written.json);
    }
    const check = readGlbJson(output);
    if (!check.ok) return { ok: false, message: `The decoded file could not be read back: ${check.message}` };
    if (compressionOf(check.json) !== null) return { ok: false, message: 'The decoded file still declares compressed geometry.' };
    return { ok: true, bytes: output as Uint8Array<ArrayBuffer>, codec };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
