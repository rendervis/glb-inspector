// A simplified copy that drops a small disconnected part of a primitive must not verify (the shape check alone can read 0 mm).
import { describe, expect, it } from 'vitest';
import { packGlb } from '../../scripts/glbBuilder.mjs';
import { canDownload } from './compare';
import { compareBuffers, NO_CHANGES, type ExpectedChanges, type SemanticReport } from './semantics';
import { shapeDeviation } from './shapeDeviation';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const LIMIT_M = 0.001;

/** A 40x40 grid (1 m) plus a tiny closed tetrahedron (2 mm) at `offset`, in ONE primitive; `dropSmall` writes the copy without it. */
function glb(offset: [number, number, number], dropSmall: boolean, e = 0.002): ArrayBuffer {
  const N = 40, pos: number[] = [], idx: number[] = [];
  for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) pos.push(i / N - 0.5, 0, j / N - 0.5);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const a = j * (N + 1) + i; idx.push(a, a + N + 1, a + 1, a + 1, a + N + 1, a + N + 2); }
  const base = pos.length / 3, [ox, oy, oz] = offset;
  pos.push(ox, oy, oz, ox + e, oy, oz, ox, oy + e, oz, ox, oy, oz + e);
  const small = [base, base + 2, base + 1, base, base + 1, base + 3, base, base + 3, base + 2, base + 1, base + 2, base + 3];
  const all = dropSmall ? idx : [...idx, ...small];
  const p = Float32Array.from(pos), ix = Uint32Array.from(all);
  const bin = new Uint8Array(p.byteLength + ix.byteLength);
  bin.set(new Uint8Array(p.buffer), 0); bin.set(new Uint8Array(ix.buffer), p.byteLength);
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) { mn[i % 3] = Math.min(mn[i % 3]!, p[i]!); mx[i % 3] = Math.max(mx[i % 3]!, p[i]!); }
  const json: J = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Part', mesh: 0 }],
    meshes: [{ name: 'PartMesh', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: p.length / 3, type: 'VEC3', min: mn, max: mx }, { bufferView: 1, componentType: 5125, count: ix.length, type: 'SCALAR' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: p.byteLength, target: 34962 }, { buffer: 0, byteOffset: p.byteLength, byteLength: ix.byteLength, target: 34963 }],
    buffers: [{ byteLength: bin.length }],
  };
  const out = new Uint8Array(packGlb(json, bin));
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}
const simplified: ExpectedChanges = { ...NO_CHANGES, geometry: new Map([['0/0', { kind: 'simplified', toleranceM: LIMIT_M }]]) } as ExpectedChanges;
const geometry = (r: SemanticReport) => r.checks.find((c) => c.id === 'geometry')!;
const allowed = (semantics: SemanticReport) => canDownload({ originalErrors: 0, optimizedErrors: 0, newErrorIds: [], semantics, outputValid: true }).allowed;

describe('a removed small disconnected component blocks the copy', () => {
  it('far from the rest (0.2 m): changed, download blocked', () => {
    const r = compareBuffers(glb([0, 0.2, 0], false), glb([0, 0.2, 0], true), simplified);
    expect(geometry(r).status).toBe('changed');
    expect(allowed(r)).toBe(false);
  });

  it('within the shape limit of the rest (0.3 mm above the grid): still changed, download blocked', () => {
    // a 0.4 mm part 0.3 mm above the grid: every point of it is within 1 mm of the grid, so distance alone cannot see the loss
    const r = compareBuffers(glb([0.013, 0.0003, 0.013], false, 0.0004), glb([0.013, 0.0003, 0.013], true, 0.0004), simplified);
    expect(geometry(r).status).toBe('changed');
    expect(geometry(r).details.join(' ')).toMatch(/disconnected part .* missing in the copy/);
    expect(allowed(r)).toBe(false);
  });

  it('the shape deviation itself no longer reads 0 mm for the far case', () => {
    const surf = (b: ArrayBuffer, drop: boolean) => {
      const N = 40, pos: number[] = [], idx: number[] = [];
      for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) pos.push(i / N - 0.5, 0, j / N - 0.5);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const a = j * (N + 1) + i; idx.push(a, a + N + 1, a + 1, a + 1, a + N + 1, a + N + 2); }
      const s = pos.length / 3; pos.push(0, 0.2, 0, 0.002, 0.2, 0, 0, 0.202, 0, 0, 0.2, 0.002);
      if (!drop) idx.push(s, s + 2, s + 1, s, s + 1, s + 3, s, s + 3, s + 2, s + 1, s + 2, s + 3);
      void b;
      return { positions: Float32Array.from(pos), indices: Uint32Array.from(idx) };
    };
    const d = shapeDeviation(surf(new ArrayBuffer(0), false), surf(new ArrayBuffer(0), true));
    expect(d.maxM).toBeGreaterThan(0.19);
  });

  it('the same primitive unchanged still verifies (control)', () => {
    const r = compareBuffers(glb([0, 0.2, 0], false), glb([0, 0.2, 0], false), simplified);
    expect(geometry(r).status).toBe('preserved');
  });
});