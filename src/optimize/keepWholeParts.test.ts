import { describe, expect, it } from 'vitest';
import { keepWholeParts } from './simplify';

describe('simplification never removes a whole disconnected part', () => {
  // a quad (two triangles, vertices 0-3) and a separate small tetrahedron (vertices 4-7)
  const positions = Float32Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 5, 5, 5, 5.01, 5, 5, 5, 5.01, 5, 5, 5, 5.01]);
  const tetra = [4, 6, 5, 4, 5, 7, 4, 7, 6, 5, 6, 7];
  const original = Uint32Array.from([0, 1, 2, 0, 2, 3, ...tetra]);
  it('puts the original triangles of a dropped part back', () => {
    const out = keepWholeParts(original, positions, Uint32Array.from([0, 1, 2]));
    expect(Array.from(out)).toEqual([0, 1, 2, ...tetra]);
  });
  it('leaves a result that kept every part unchanged', () => {
    const simplified = Uint32Array.from([0, 1, 2, 4, 6, 5]);
    expect(keepWholeParts(original, positions, simplified)).toBe(simplified);
  });
  it('a seam (same position, two vertices) does not split a part', () => {
    const seam = Float32Array.from([...positions, 1, 1, 0]); // vertex 8 duplicates vertex 2
    const orig = Uint32Array.from([0, 1, 2, 0, 8, 3, ...tetra]);
    expect(Array.from(keepWholeParts(orig, seam, Uint32Array.from([0, 1, 2, ...tetra])))).toEqual([0, 1, 2, ...tetra]);
  });
});