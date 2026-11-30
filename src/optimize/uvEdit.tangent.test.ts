import { describe, expect, it } from 'vitest';
import { deriveTangents, handednessConvention, keepsTangents } from './transform/tangentFrame';
import { IDENTITY_MATRIX, checkTangentAccessor, expectedTangentsAfterUvEdit, tangentAccessorKind, type UvMatrix } from './uvEdit';

// A W x H plane in the XY plane (normal +Z), 4 x 4 quads, with UV 0..1 in both directions and tangent +X (w = 1).
function plane(W: number, H: number) {
  const n = 4, positions: number[] = [], normals: number[] = [], uvs: number[] = [], tangents: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push((i / n) * W, (j / n) * H, 0); normals.push(0, 0, 1); uvs.push(i / n, j / n); tangents.push(1, 0, 0, 1); }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  return { geometry: { positions: Float32Array.from(positions), positionStride: 3, normals: Float32Array.from(normals), normalStride: 3, uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), vertexCount: positions.length / 3 }, tangents: Float32Array.from(tangents) };
}
const rotation = (deg: number): UvMatrix => { const r = (deg * Math.PI) / 180; return { a: Math.cos(r), b: Math.sin(r), c: -Math.sin(r), d: Math.cos(r), tx: 0.2, ty: -0.1 }; };
/** Independent reference: P(u, v) = (W u, H v, 0), so dP/du' = (W, H) * (column 0 of the inverse linear map), normalised. */
function reference(W: number, H: number, m: UvMatrix): [number, number] {
  const det = m.a * m.d - m.b * m.c;
  const du = [m.d / det, -m.b / det]; // d(u, v)/du'
  const x = W * du[0]!, y = H * du[1]!, len = Math.hypot(x, y);
  return [x / len, y / len];
}

describe('tangents after a UV edit follow the geometry and the edited UVs', () => {
  it('2 x 1 m plane, UV 0-1, rotated 30 degrees: (0.961, -0.277), not the rotated old tangent (0.866, -0.500)', () => {
    const { geometry, tangents } = plane(2, 1);
    const t = expectedTangentsAfterUvEdit(rotation(30), geometry, tangents)!;
    const [rx, ry] = reference(2, 1, rotation(30));
    expect(rx).toBeCloseTo(0.961, 3);
    expect(ry).toBeCloseTo(-0.277, 3);
    for (let v = 0; v < geometry.vertexCount; v++) {
      expect(t[v * 4]).toBeCloseTo(rx, 5);
      expect(t[v * 4 + 1]).toBeCloseTo(ry, 5);
      expect(t[v * 4 + 3]).toBe(1);
    }
  });

  it('matches the reference for several rotations and an anisotropic scale with rotation', () => {
    const { geometry, tangents } = plane(3, 0.5);
    for (const m of [rotation(15), rotation(90), rotation(135), { ...rotation(40), a: rotation(40).a * 2, b: rotation(40).b * 2 }]) {
      const t = expectedTangentsAfterUvEdit(m, geometry, tangents)!;
      const [rx, ry] = reference(3, 0.5, m);
      expect(t[0]).toBeCloseTo(rx, 5);
      expect(t[1]).toBeCloseTo(ry, 5);
    }
  });

  it('a mirrored map flips w; mirroring U also turns the tangent around', () => {
    const { geometry, tangents } = plane(2, 1);
    const v = expectedTangentsAfterUvEdit({ ...IDENTITY_MATRIX, d: -1 }, geometry, tangents)!;
    expect([v[0], v[1], v[3]]).toEqual([1, 0, -1]);
    const u = expectedTangentsAfterUvEdit({ ...IDENTITY_MATRIX, a: -1 }, geometry, tangents)!;
    expect(u[0]).toBeCloseTo(-1, 6);
    expect(u[3]).toBe(-1);
  });

  it('offsets and positive per-axis scales keep the original values exactly', () => {
    const { geometry, tangents } = plane(2, 1);
    for (const m of [IDENTITY_MATRIX, { ...IDENTITY_MATRIX, tx: 0.3, ty: -0.7 }, { ...IDENTITY_MATRIX, a: 3, d: 0.5 }]) {
      expect(keepsTangents(m)).toBe(true);
      expect(Array.from(expectedTangentsAfterUvEdit(m, geometry, tangents)!)).toEqual(Array.from(tangents));
    }
  });

  it('keeps the asset handedness convention (an asset storing w = -1 for the same frame keeps -1)', () => {
    const { geometry, tangents } = plane(2, 1);
    const negated = tangents.map((x, i) => (i % 4 === 3 ? -x : x));
    expect(handednessConvention(geometry, tangents)).toBe(1);
    expect(handednessConvention(geometry, negated)).toBe(-1);
    const t = expectedTangentsAfterUvEdit(rotation(30), geometry, negated)!;
    expect(t[3]).toBe(-1);
  });

  it('a vertex no triangle reaches keeps its old value', () => {
    const { geometry, tangents } = plane(2, 1);
    const out = deriveTangents({ ...geometry, indices: Uint32Array.from([0, 1, 5]) }, 1, tangents.map((x) => x * 0.5));
    expect(Array.from(out.slice(8, 12))).toEqual([0.5, 0, 0, 0.5]);
  });
});

describe('TANGENT accessor refusal', () => {
  it('accepts plain float and names TANGENT and the kind otherwise', () => {
    expect(checkTangentAccessor(tangentAccessorKind({ componentType: 5126 }))).toEqual({ ok: true });
    const r = checkTangentAccessor(tangentAccessorKind({ componentType: 5122, normalized: true }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/TANGENT.*quantized/);
    const d = checkTangentAccessor(tangentAccessorKind({}, { compression: 'draco' }));
    if (!d.ok) expect(d.reason).toMatch(/TANGENT.*Draco/);
  });
});