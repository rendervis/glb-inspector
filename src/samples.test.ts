import { describe, expect, it } from 'vitest';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { buildCentimetreTableGlb, buildLoungeChairGlb, buildTiledTableGlb } from '../scripts/fixtures.mjs';
import { measureGlb } from './analysis/measure';

const noImages = async () => ({ width: 1, height: 1 });

describe('sample: table in centimetres, lifted', () => {
  it('measures 60 x 74 x 60 with its lowest point at Y = 30 (read as metres)', async () => {
    const m = await measureGlb(toArrayBuffer(buildCentimetreTableGlb()), { decodeImage: noImages });
    const b = m.metrics!.bounds!;
    const size = b.max.map((v, i) => v - b.min[i]);
    expect(size[0]).toBeCloseTo(60, 3);
    expect(size[1]).toBeCloseTo(74, 3);
    expect(size[2]).toBeCloseTo(60, 3);
    expect(b.min[1]).toBeCloseTo(30, 3);
    expect(m.metrics!.triangles.authored).toBe(2 * 12);
  });

  it('is deterministic and leaves the other samples alone', () => {
    expect(Array.from(buildCentimetreTableGlb())).toEqual(Array.from(buildCentimetreTableGlb()));
    expect(buildLoungeChairGlb().length).toBeGreaterThan(0);
  });
});
describe('sample: table with a tiled wood texture', () => {
  it('has a repeating textured top with UVs beyond 0-1, plain parts with UVs inside 0-1, and is deterministic', () => {
    const bytes = buildTiledTableGlb();
    expect(Array.from(buildTiledTableGlb())).toEqual(Array.from(bytes));
    const buf = new Uint8Array(bytes);
    const jsonLen = new DataView(buf.buffer, buf.byteOffset).getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(buf.subarray(20, 20 + jsonLen)));
    expect(json.samplers[0].wrapS).toBe(10497);
    expect(json.nodes.map((n: { name: string }) => n.name)).toContain('TableTop');
    const maxUv = (meshIndex: number) => {
      const acc = json.accessors[json.meshes[meshIndex].primitives[0].attributes.TEXCOORD_0];
      const view = json.bufferViews[acc.bufferView];
      const binStart = 20 + jsonLen + 8;
      const f = new Float32Array(buf.buffer.slice(buf.byteOffset + binStart + view.byteOffset, buf.byteOffset + binStart + view.byteOffset + view.byteLength));
      return [Math.max(...f.filter((_, i) => i % 2 === 0)), Math.max(...f.filter((_, i) => i % 2 === 1))];
    };
    expect(maxUv(0)[0]).toBeCloseTo(3, 4);
    expect(maxUv(0)[1]).toBeCloseTo(3, 4);
    expect(maxUv(1)).toEqual([1, 1]);
  });
});