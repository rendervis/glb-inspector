import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildOptimizeFixtureGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { imageBytes } from '../analysis/images';
import { resolveBuffers } from '../analysis/accessors';
import { parseGlbContainer } from '../glb';
import { effectiveMaxDimensions, groupImages, listTextureRows, type TextureRow } from './textureUsage';

function rowsOfFixture() {
  const buffer = toArrayBuffer(buildOptimizeFixtureGlb());
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad fixture');
  const { json, binChunk } = parsed.container;
  const buffers = resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null);
  const images = (json.images as Array<{ index: number; bufferView: number | null; uri: string | null; mimeType: string | null; name: string | null }>);
  return listTextureRows(json, (i) => imageBytes(json, buffers, { index: i, name: null, mimeType: null, bufferView: images[i]!.bufferView, uri: null }));
}

describe('listTextureRows', () => {
  const rows = rowsOfFixture();
  it('lists every texture with its image size read from the header', () => {
    expect(rows.map((r) => [r.textureIndex, r.imageIndex, r.width, r.height])).toEqual([[0, 0, 64, 64], [1, 0, 64, 64], [2, 1, 32, 32], [3, 2, 16, 16]]);
    expect(rows.every((r) => r.resizable && r.mimeType === 'image/png')).toBe(true);
  });
  it('shows which materials use each texture and in which slot', () => {
    expect(rows[0]!.materials).toEqual([{ material: 2, name: 'Leather', slots: ['pbrMetallicRoughness.baseColorTexture'] }]);
    expect(rows[1]!.materials).toEqual([{ material: 3, name: 'Shared', slots: ['pbrMetallicRoughness.baseColorTexture'] }]);
    expect(rows[2]!.materials).toEqual([{ material: 2, name: 'Leather', slots: ['normalTexture'] }]);
    expect(rows[3]!.materials).toEqual([]);
  });
  it('marks textures that share an image', () => {
    expect(rows[0]!.sharedWith).toEqual([1]);
    expect(rows[1]!.sharedWith).toEqual([0]);
    expect(rows[2]!.sharedWith).toEqual([]);
  });
  it('classifies colour and data maps (an unused image counts as data)', () => {
    expect(rows.map((r) => r.role)).toEqual(['color', 'color', 'data', 'data']);
  });
  it('groups textures by image, with all affected materials', () => {
    const groups = groupImages(rows);
    expect(groups.map((g) => [g.imageIndex, g.textureIndices])).toEqual([[0, [0, 1]], [1, [2]], [2, [3]]]);
    expect(groups[0]!.materials.map((m) => m.name).sort()).toEqual(['Leather', 'Shared']);
    expect(groups[1]!.mode).toBe('data');
  });
  it('an image used by both a colour and a data slot is treated as data', () => {
    const json = {
      textures: [{ source: 0 }, { source: 0 }], images: [{ bufferView: 0 }],
      materials: [{ name: 'A', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }, { name: 'B', normalTexture: { index: 1 } }],
    };
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 6, 0, 0, 0]);
    const r = listTextureRows(json, () => png);
    expect(r.map((x) => x.role)).toEqual(['data', 'data']);
  });
  it('D9: a texture whose image is named only by EXT_texture_webp still has its image and byte count', () => {
    const json = { textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }], images: [{ bufferView: 0, mimeType: 'image/webp' }] };
    const webp = new TextEncoder().encode('RIFF....WEBPVP8 ........................');
    const [row] = listTextureRows(json, () => webp);
    expect(row).toMatchObject({ imageIndex: 0, byteLength: webp.byteLength, mimeType: 'image/webp' });
    expect(groupImages([row!])).toHaveLength(1);
  });
  it('explains why a texture cannot be resized', () => {
    const json = { textures: [{ source: 0 }, { source: 5 }], images: [{ bufferView: 0, mimeType: 'image/webp' }] };
    const webp = new TextEncoder().encode('RIFF....WEBPVP8 ........................');
    const r = listTextureRows(json, (i) => (i === 0 ? webp : null));
    expect(r[0]!.reason).toMatch(/PNG and JPEG/);
    expect(r[1]!.reason).toMatch(/no embedded image/);
    expect(r.every((x) => !x.resizable)).toBe(true);
  });
});

describe('effectiveMaxDimensions', () => {
  const rows = rowsOfFixture();
  it('applies the smallest requested value to a shared image and leaves unset images out (property)', () => {
    fc.assert(fc.property(fc.option(fc.integer({ min: 1, max: 4096 })), fc.option(fc.integer({ min: 1, max: 4096 })), fc.option(fc.integer({ min: 1, max: 4096 })), (a, b, c) => {
      const per = new Map<number, number>();
      if (a !== null) per.set(0, a);
      if (b !== null) per.set(1, b);
      if (c !== null) per.set(2, c);
      const eff = effectiveMaxDimensions(rows as TextureRow[], per);
      const shared = [a, b].filter((v): v is number => v !== null);
      expect(eff.get(0)).toBe(shared.length ? Math.min(...shared) : undefined);
      expect(eff.get(1)).toBe(c ?? undefined);
      expect(eff.has(2)).toBe(false);
    }));
  });
});