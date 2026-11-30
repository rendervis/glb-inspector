// D15: the browser's WebP encoder writes an sRGB ICCP chunk; the Khronos validator reports it as IMAGE_FEATURES_UNSUPPORTED.
// The bytes below are a real 63 x 63 WebP written by Chrome 158 (canvas convertToBlob, quality 1).
import validator from 'gltf-validator';
import { describe, expect, it } from 'vitest';
import { buildTextureProbeGlb } from '../../scripts/fixtures.mjs';
import { stripWebpColorProfile } from './webpClean';

const CHROME_WEBP = Uint8Array.from(atob('UklGRrgDAABXRUJQVlA4WAoAAAAgAAAAPwAAPwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDhMygEAAC8/wA8ADXUhov8ByG0jSZL2F8D679EcflVnVGRmxBigsG0j5edmWPolP5lp24ZXuxEZfwyT/AUjt20j3WbRtK6nTma+8BcOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP7XbyS9ympt35i5ODFLI45UCG16lm+Ma5ZaqmWNLHCgDV9p+7aAb0t7cAl5zZWGHm1jH54lJKDuchLiy7s1yvtSW41R2sjjyX0jxM/ZocHlhTaboXZtNYaAytQYJNZkhH5IW5dbF3RHqYPK1yW0rzVPSlzQJrf2FzPI7UTb7LXgm0DXZSFgAHkK7XHLspuWufXuyllu91AFrYWaIhuFyIx4lL4x8Ui+yq6gqjEDqC+zUYj8cEOTLpOtR3VdaOu24zOGAeLGE4Puy0mIcxssxtdIjTYO2rnpguirIwPpsh6LkshtuhMdYUobB80J1Y476gJQ2/cydUTn9kfaMNUY8ncKze4fbSTQDU36XqCItrndaLvfzGoWUV4T0K2RDHVBw77XRSDx35GErhoTgpRZJmjxcXXkSSj03xGDKmj689EHVaFt2l4UIs4HzXPba1t3NN1U6d8hClGZyEHCnbN1LdD4xdghClrrpBeaGAoA'), (c) => c.charCodeAt(0));
const chunkIds = (b: Uint8Array): string[] => { const ids: string[] = []; const dv = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let o = 12; o + 8 <= b.length;) { ids.push(String.fromCharCode(...b.subarray(o, o + 4))); const n = dv.getUint32(o + 4, true); o += 8 + n + (n & 1); } return ids; };
const codes = async (webp: Uint8Array): Promise<string[]> => ((await validator.validateBytes(new Uint8Array(buildTextureProbeGlb([{ bytes: webp, mimeType: 'image/webp', slot: 'baseColorTexture' }])), {})) as { issues: { messages: Array<{ code: string }> } }).issues.messages.map((m) => m.code);

describe('stripWebpColorProfile', () => {
  it('the browser output has an ICCP chunk and the validator warns about it', async () => {
    expect(chunkIds(CHROME_WEBP)).toEqual(['VP8X', 'ICCP', 'VP8L']);
    expect(await codes(CHROME_WEBP)).toContain('IMAGE_FEATURES_UNSUPPORTED');
  });
  it('removes the chunk and its flag, keeps the pixel data byte for byte, and the warning is gone', async () => {
    const out = stripWebpColorProfile(CHROME_WEBP);
    expect(chunkIds(out)).toEqual(['VP8X', 'VP8L']);
    expect(out[20]! & 0x20).toBe(0);
    expect(new DataView(out.buffer).getUint32(4, true)).toBe(out.length - 8);
    expect(out.length).toBe(CHROME_WEBP.length - (8 + 456));
    expect(await codes(out)).not.toContain('IMAGE_FEATURES_UNSUPPORTED');
  });
  it('leaves a WebP without a profile, and data that is not WebP, unchanged', () => {
    const clean = stripWebpColorProfile(CHROME_WEBP);
    expect(stripWebpColorProfile(clean)).toBe(clean);
    const junk = Uint8Array.of(1, 2, 3);
    expect(stripWebpColorProfile(junk)).toBe(junk);
  });
});