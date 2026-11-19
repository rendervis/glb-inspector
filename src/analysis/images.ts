// Image bytes and cheap header sniffing. Header sizes are a fallback; real decoding is done by the caller.
import type { Buffers } from './accessors';
import { isEmbeddedDataUri } from '../externalRefs';
import type { SourceImage } from './source';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface Sniffed {
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/ktx2' | null;
  width: number | null;
  height: number | null;
}

export function imageBytes(json: Json, buffers: Buffers, image: SourceImage): Uint8Array | null {
  if (image.bufferView !== null) {
    const view = Array.isArray(json.bufferViews) ? json.bufferViews[image.bufferView] : undefined;
    if (!isRecord(view) || typeof view.buffer !== 'number') return null;
    const chunk = buffers.chunks[view.buffer];
    const offset = typeof view.byteOffset === 'number' ? view.byteOffset : 0;
    const length = typeof view.byteLength === 'number' ? view.byteLength : 0;
    return chunk && offset >= 0 && offset + length <= chunk.length ? chunk.subarray(offset, offset + length) : null;
  }
  if (image.uri !== null && isEmbeddedDataUri(image.uri)) {
    try {
      const binary = atob(image.uri.slice(image.uri.indexOf(';base64,') + 8));
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

export function sniffImage(b: Uint8Array): Sniffed {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ascii = (o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 3) === 'PNG') {
    const ok = b.length >= 24 && ascii(12, 4) === 'IHDR';
    return { mime: 'image/png', width: ok ? dv.getUint32(16) : null, height: ok ? dv.getUint32(20) : null };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) { o++; continue; }
      const marker = b[o + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', height: dv.getUint16(o + 5), width: dv.getUint16(o + 7) };
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
      o += 2 + dv.getUint16(o + 2);
    }
    return { mime: 'image/jpeg', width: null, height: null };
  }
  if (b.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const kind = ascii(12, 4);
    if (kind === 'VP8X' && b.length >= 30) return { mime: 'image/webp', width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (kind === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
      return { mime: 'image/webp', width: 1 + (b[21]! | ((b[22]! & 0x3f) << 8)), height: 1 + ((b[22]! >> 6) | (b[23]! << 2) | ((b[24]! & 0x0f) << 10)) };
    }
    if (kind === 'VP8 ' && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { mime: 'image/webp', width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    return { mime: 'image/webp', width: null, height: null };
  }
  if (b.length >= 28 && b[0] === 0xab && ascii(1, 3) === 'KTX' && ascii(4, 4) === ' 20\u00bb') {
    return { mime: 'image/ktx2', width: dv.getUint32(20, true), height: dv.getUint32(24, true) };
  }
  return { mime: null, width: null, height: null };
}