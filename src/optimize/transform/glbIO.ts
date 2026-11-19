// A minimal GLB container reader. Reads only the header and the JSON chunk; it never decodes binary data.

export type Json = Record<string, unknown>;
export type GlbJson = { ok: true; json: Json; jsonLength: number } | { ok: false; message: string };

const MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;

export function readGlbJson(bytes: Uint8Array): GlbJson {
  if (bytes.byteLength < 20) return { ok: false, message: `The data is only ${bytes.byteLength} byte(s); a GLB needs at least a 12-byte header and a chunk header.` };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return { ok: false, message: 'Missing the "glTF" magic bytes, so this is not a binary glTF (.glb) file.' };
  const version = view.getUint32(4, true);
  if (version !== 2) return { ok: false, message: `Unsupported GLB container version ${version}; only version 2 is supported.` };
  const declared = view.getUint32(8, true);
  if (declared !== bytes.byteLength) return { ok: false, message: `The header declares ${declared} bytes but the data has ${bytes.byteLength}.` };
  const length = view.getUint32(12, true);
  const type = view.getUint32(16, true);
  if (type !== JSON_CHUNK) return { ok: false, message: 'The first chunk is not the JSON chunk.' };
  if (20 + length > bytes.byteLength) return { ok: false, message: 'The JSON chunk is longer than the file.' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + length));
  } catch {
    return { ok: false, message: 'The JSON chunk is not valid UTF-8.' };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, message: `The JSON chunk is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return { ok: false, message: 'The JSON chunk must contain an object.' };
  const asset = (json as Json).asset;
  const v = typeof asset === 'object' && asset !== null ? (asset as Json).version : undefined;
  if (typeof v !== 'string' || !/^2(\.|$)/.test(v)) return { ok: false, message: 'The file has no glTF 2.x asset.version.' };
  return { ok: true, json: json as Json, jsonLength: length };
}