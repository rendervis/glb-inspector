import draco3d from "draco3dgltf";
import { describe, expect, it } from "vitest";
import { loadMeshopt } from "./meshopt";

describe("codecs", () => {
  it("loads meshoptimizer and simplifies a small grid", async () => {
    const { MeshoptSimplifier } = await loadMeshopt();
    const n = 9;
    const pos = new Float32Array(n * n * 3);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) pos.set([x, y, 0], (y * n + x) * 3);
    const idx: number[] = [];
    for (let y = 0; y < n - 1; y++)
      for (let x = 0; x < n - 1; x++) {
        const a = y * n + x;
        idx.push(a, a + 1, a + n, a + 1, a + n + 1, a + n);
      }
    const [out] = MeshoptSimplifier.simplify(new Uint32Array(idx), pos, 3, 24, 0.5);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThan(idx.length);
  });

  it("creates the Draco decoder and encoder modules in Node", async () => {
    const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
    const decoder = (await draco3d.createDecoderModule({ locateFile })) as { Decoder: unknown };
    const encoder = (await draco3d.createEncoderModule({ locateFile })) as { Encoder: unknown };
    expect(typeof decoder.Decoder).toBe("function");
    expect(typeof encoder.Encoder).toBe("function");
  }, 20000);
});