// A requested compression is kept only when it makes the file smaller. Found in the browser run of 0.6.0: on the lounge chair
// sample (120 triangles) Draco and Meshopt made the copy about 1 KB LARGER, and the tool kept it.
import draco3d from 'draco3dgltf';
import { describe, expect, it } from 'vitest';
import { buildCentimetreTableGlb, buildLoungeChairGlb, buildOptimizeFixtureGlb } from '../../scripts/fixtures.mjs';
import { loadMeshopt } from '../codecs/meshopt';
import { explainResult } from './reduce';
import { optimizeGlb } from './transform';
import { readGlbJson } from './transform/glbIO';
import type { CompressionCodecs } from './transform/types';

const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
const codecs: CompressionCodecs = {
  draco: () => draco3d.createEncoderModule({ locateFile }),
  meshopt: async () => (await loadMeshopt()).MeshoptEncoder,
};
const fixtures: Array<[string, () => ArrayBuffer | Uint8Array]> = [['centimetre table', buildCentimetreTableGlb], ['lounge chair', buildLoungeChairGlb], ['optimize fixture', buildOptimizeFixtureGlb]];

describe('a compression is kept only when it makes the file smaller', () => {
  it('kept: smaller than the same copy uncompressed; skipped: exactly the uncompressed bytes, no codec extension, and a reason', async () => {
    let skips = 0;
    for (const [name, build] of fixtures) {
      const input = new Uint8Array(build());
      const plain = await optimizeGlb(input, { dedup: true, prune: true });
      expect(plain.ok, name).toBe(true);
      if (!plain.ok) continue;
      for (const codec of ['draco', 'meshopt'] as const) {
        const packed = await optimizeGlb(input, { dedup: true, prune: true, compression: codec, codecs });
        expect(packed.ok, `${name} ${codec}`).toBe(true);
        if (!packed.ok) continue;
        if (packed.report.compression) {
          expect(packed.output.byteLength, `${name} ${codec}`).toBeLessThan(plain.output.byteLength);
          expect(packed.report.compressionSkipped ?? null).toBeNull();
        } else {
          skips++;
          expect(packed.report.applied).not.toContain('compression');
          expect(packed.report.compressionSkipped).toMatch(/did not make this file smaller/);
          expect(packed.output.byteLength).toBe(plain.output.byteLength);
          const json = readGlbJson(packed.output);
          expect(json.ok && JSON.stringify(json.json.extensionsUsed ?? [])).not.toMatch(/draco|meshopt/i);
        }
      }
    }
    expect(skips, 'at least one fixture exercises the "not smaller" path').toBeGreaterThan(0);
  });
  it('"What was done" names the skipped compression', () => {
    const lines = explainResult({ applied: ['prune'], removed: null, images: [], budget: null, floor: null, breakdown: null, smaller: true, compressionSkipped: 'Draco compression did not make this file smaller (2 bytes compressed, 1 without), so the geometry was written uncompressed.' });
    expect(lines.join('\n')).toMatch(/Draco compression did not make this file smaller/);
  });
});