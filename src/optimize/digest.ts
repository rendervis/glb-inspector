/** A fast 64-bit (two-lane FNV-1a) digest of bytes, as hex. For detecting accidental change, not for security. */
export function digestBytes(bytes: Uint8Array): string {
  let a = 0x811c9dc5 >>> 0;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i]!;
    a = Math.imul(a ^ v, 16777619) >>> 0;
    b = Math.imul(b ^ v, 0x5bd1e995) >>> 0;
    b ^= b >>> 15;
  }
  return `${bytes.length.toString(16)}:${a.toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
}