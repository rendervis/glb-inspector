// GLB 2.0 container validation: header, version, declared length, chunk bounds/alignment, JSON chunk.
// This is NOT full glTF schema validation (that is a later stage); it only guarantees the container
// is well formed enough to read the JSON chunk safely.

export const GLB_MAGIC = 0x46546c67; // "glTF"
export const CHUNK_JSON = 0x4e4f534a; // "JSON"
export const CHUNK_BIN = 0x004e4942; // "BIN\0"

export interface GlbChunk {
  type: number;
  /** Byte offset of the chunk payload (after the 8-byte chunk header). */
  offset: number;
  length: number;
}

import { limitValue } from './safety/limits';
import type { Violation } from './safety/violation';

export interface GlbContainer {
  declaredLength: number;
  json: Record<string, unknown>;
  chunks: GlbChunk[];
  binChunk: GlbChunk | null;
}

export type GlbParseResult =
  | { ok: true; container: GlbContainer }
  | { ok: false; errors: string[]; /** Present when the container was refused by a hard safety limit rather than being malformed. */ violations?: Violation[] };

export interface GlbParseOptions {
  /** Maximum JSON chunk size; defaults to the hard limit. Tests may lower it, nothing may raise it. */
  maxJsonBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function chunkLabel(type: number): string {
  if (type === CHUNK_JSON) return 'JSON';
  if (type === CHUNK_BIN) return 'BIN';
  return `0x${type.toString(16).padStart(8, '0')}`;
}

/** Validate a GLB container. Never throws; returns a clear error list instead. */
export function parseGlbContainer(buffer: ArrayBuffer, opts: GlbParseOptions = {}): GlbParseResult {
  const fail = (message: string): GlbParseResult => ({ ok: false, errors: [message] });
  const total = buffer.byteLength;

  if (total < 12) {
    return fail(`The file is only ${total} byte(s); a GLB needs at least a 12-byte header.`);
  }
  const view = new DataView(buffer);

  if (view.getUint32(0, true) !== GLB_MAGIC) {
    return fail('Missing the "glTF" magic bytes at the start of the file, so this is not a binary glTF (.glb) file.');
  }
  const version = view.getUint32(4, true);
  if (version !== 2) {
    return fail(`Unsupported GLB container version ${version}; only version 2 is supported.`);
  }
  const declared = view.getUint32(8, true);
  if (declared > total) {
    return fail(`The header declares ${declared} bytes but the file has only ${total}; the file looks truncated.`);
  }
  if (declared < total) {
    return fail(`The header declares ${declared} bytes but the file has ${total}; there is unexpected data after the GLB.`);
  }
  if (declared % 4 !== 0) {
    return fail(`The declared length ${declared} is not a multiple of 4.`);
  }

  const chunks: GlbChunk[] = [];
  let offset = 12;
  while (offset < declared) {
    if (declared - offset < 8) {
      return fail(`Incomplete chunk header at byte ${offset}: ${declared - offset} byte(s) remain but 8 are required.`);
    }
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const label = `Chunk ${chunks.length} (${chunkLabel(type)})`;
    if (length % 4 !== 0) {
      return fail(`${label} has length ${length}, which is not a multiple of 4; GLB chunks must be 4-byte aligned.`);
    }
    if (start + length > declared) {
      return fail(`${label} needs ${length} bytes at offset ${start} but only ${declared - start} remain in the file.`);
    }
    chunks.push({ type, offset: start, length });
    offset = start + length;
  }

  if (chunks.length === 0) return fail('The GLB contains no chunks; a JSON chunk is required.');
  const first = chunks[0]!;
  if (first.type !== CHUNK_JSON) {
    return fail(`The first chunk is ${chunkLabel(first.type)} but it must be the JSON chunk.`);
  }
  const binChunks = chunks.filter((c) => c.type === CHUNK_BIN);
  if (binChunks.length > 1) return fail('The GLB contains more than one BIN chunk.');
  const binChunk = binChunks[0] ?? null;
  if (binChunk && chunks.indexOf(binChunk) !== 1) {
    return fail('The BIN chunk must come directly after the JSON chunk.');
  }

  const maxJson = Math.min(opts.maxJsonBytes ?? Infinity, limitValue('maxJsonBytes'));
  if (first.length > maxJson) {
    const violation: Violation = { kind: 'exceeds', limit: 'maxJsonBytes', value: first.length, max: maxJson, detail: 'The JSON chunk was not decoded or parsed.' };
    return { ok: false, errors: [`The JSON chunk is ${first.length} bytes, above the hard limit of ${maxJson} bytes; it was not parsed.`], violations: [violation] };
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(buffer, first.offset, first.length));
  } catch {
    return fail('The JSON chunk is not valid UTF-8 text.');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`The JSON chunk is not valid JSON: ${detail}`);
  }
  if (!isRecord(json)) return fail('The JSON chunk must contain a JSON object.');
  const asset = json.asset;
  if (!isRecord(asset) || typeof asset.version !== 'string') {
    return fail('The JSON chunk has no asset.version string, which glTF 2.0 requires.');
  }
  if (!/^2(\.|$)/.test(asset.version)) {
    return fail(`The glTF asset version is "${asset.version}"; version 2.x is required.`);
  }

  return { ok: true, container: { declaredLength: declared, json, chunks, binChunk } };
}
