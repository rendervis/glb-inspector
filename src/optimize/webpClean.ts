// D15: Chrome's WebP encoder (canvas) writes an ICCP chunk with an sRGB profile into every image. glTF defines textures as sRGB colour
// or linear data and ignores embedded profiles, and the Khronos validator reports any profile as IMAGE_FEATURES_UNSUPPORTED
// ("non-default colorspace information"). The profile carries no information glTF uses, so it is removed: the pixels are untouched.

const ICC_FLAG = 0x20;
const fourcc = (b: Uint8Array, o: number): string => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);

/** The WebP file without its ICCP chunk (and without the ICC flag of the VP8X header). Returns the input when there is none. */
export function stripWebpColorProfile(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 20 || fourcc(bytes, 0) !== 'RIFF' || fourcc(bytes, 8) !== 'WEBP') return bytes;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Array<{ start: number; end: number; id: string }> = [];
  for (let o = 12; o + 8 <= bytes.length;) {
    const size = dv.getUint32(o + 4, true);
    const end = o + 8 + size + (size & 1);
    if (end > bytes.length + 1) return bytes; // truncated or malformed: leave it alone
    chunks.push({ start: o, end: Math.min(end, bytes.length), id: fourcc(bytes, o) });
    o = end;
  }
  if (!chunks.some((c) => c.id === 'ICCP')) return bytes;
  const kept = chunks.filter((c) => c.id !== 'ICCP');
  const out = new Uint8Array(12 + kept.reduce((n, c) => n + (c.end - c.start), 0));
  out.set(bytes.subarray(0, 12), 0);
  let at = 12;
  for (const c of kept) { out.set(bytes.subarray(c.start, c.end), at); if (c.id === 'VP8X') out[at + 8] = out[at + 8]! & ~ICC_FLAG; at += c.end - c.start; }
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}
