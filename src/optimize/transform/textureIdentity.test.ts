// Found while verifying a real furniture model (SheenChair, CC0): glTF-Transform drops a glTF texture's own name and extras
// on every rewrite, so a resized or cleaned copy lost them and (correctly) failed verification. The transform now carries them
// over; these tests pin that down on fixtures, with the real verification of the copy.
import { describe, expect, it } from 'vitest';
import { buildOptimizeFixtureGlb } from '../../../scripts/fixtures.mjs';
import { encodePng } from '../../../scripts/pngTools.mjs';
import { compareBuffers } from '../semantics';
import { digestBytes } from '../digest';
import { optimizeGlb } from './index';
import { imageBytesOf, jsonOf, patchGlb, validatorErrors } from './testKit';
import { sniffImage } from '../../analysis/images';
import type { Json } from './glbIO';
import { MARKER, restoreTextureIdentities } from './textureIdentity';

const named = () => patchGlb(new Uint8Array(buildOptimizeFixtureGlb()), (j) => {
  (j.textures as Json[]).forEach((t, i) => { t.name = `tex_${i}.png`; if (i === 0) t.extras = { source: 'scan', version: 3 }; });
  (j.materials as Json[])[0]!.extras = { sku: 'OAK-1' };
});
const ab = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
const texNames = (bytes: Uint8Array) => ((jsonOf(bytes).textures as Json[]) ?? []).map((t) => t.name ?? null);

describe('texture names and extras survive a rewrite', () => {
  it('cleanup (dedup + prune): every referenced texture keeps its name and extras, material extras are exactly the input\'s, and verification passes', async () => {
    const input = named();
    const r = await optimizeGlb(input, { dedup: true, prune: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = jsonOf(r.output);
    expect((out.textures as Json[]).every((t) => typeof t.name === 'string' && /^tex_\d\.png$/.test(t.name as string))).toBe(true);
    expect((out.textures as Json[]).find((t) => t.name === 'tex_0.png')?.extras).toEqual({ source: 'scan', version: 3 });
    expect(JSON.stringify(out)).not.toContain(MARKER); // the temporary marker never reaches the file
    expect((out.materials as Json[])[0]!.extras).toEqual({ sku: 'OAK-1' });
    expect((out.materials as Json[]).slice(1).every((m) => m.extras === undefined || JSON.stringify(m.extras) !== '{}')).toBe(true);
    const rep = compareBuffers(ab(input), ab(r.output));
    expect(rep.checks.filter((c) => c.status !== 'preserved').map((c) => c.id)).toEqual([]);
    expect(await validatorErrors(r.output)).toBe(0);
  });
  it('a resize alone (cleanup off) keeps the names too, and the copy passes the comparison with its manifest', async () => {
    const input = named();
    const src = imageBytesOf(input, 1);
    const size = sniffImage(src);
    const w = Math.max(1, (size.width ?? 2) >> 1), h = Math.max(1, (size.height ?? 2) >> 1);
    const png = encodePng(w, h, new Uint8Array(w * h * 4).fill(150));
    const resizedImages = new Map([[1, { bytes: png, mimeType: 'image/png' as const, width: w, height: h, fromBytes: src.byteLength }]]);
    const r = await optimizeGlb(input, { dedup: false, prune: false, resizedImages });
    expect(r.ok ? 'ok' : r.error.message).toBe('ok');
    if (!r.ok) return;
    expect(texNames(r.output).every((n) => typeof n === 'string')).toBe(true);
    const manifest = [{ imageIndex: 1, digest: digestBytes(png), width: w, height: h, byteLength: png.byteLength }];
    const rep = compareBuffers(ab(input), ab(r.output), manifest);
    expect(rep.checks.filter((c) => c.status !== 'preserved').map((c) => `${c.id}: ${c.details[0]}`)).toEqual([]);
  });
  it('a file whose textures have no name is written without adding any (nothing invented)', async () => {
    const r = await optimizeGlb(new Uint8Array(buildOptimizeFixtureGlb()), { dedup: true, prune: true });
    expect(r.ok && texNames(r.output).every((n) => n === null)).toBe(true);
  });
  it('two differently named textures that the output would have to merge are reported, never resolved by picking one', () => {
    const input: Json = { materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }, { pbrMetallicRoughness: { baseColorTexture: { index: 1 } } }], textures: [{ source: 0, name: 'a' }, { source: 0, name: 'b' }] };
    const output: Json = { materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extras: { [MARKER]: 0 } }, { pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extras: { [MARKER]: 1 } }], textures: [{ source: 0 }] };
    const ids = new Map([[0, new Map([['pbrMetallicRoughness.baseColorTexture', { name: 'a' }]])], [1, new Map([['pbrMetallicRoughness.baseColorTexture', { name: 'b' }]])]]);
    const r = restoreTextureIdentities(output, input, ids);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/would be merged into one/);
  });
});