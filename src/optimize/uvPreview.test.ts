import { describe, expect, it } from 'vitest';
import { BufferAttribute, BufferGeometry, Mesh } from 'three';
import { createUvPreview } from './uvPreview';
import { applyUvToArray, IDENTITY_UV, uvMatrix } from './uvEdit';

const T = { ...IDENTITY_UV, scaleU: 2, scaleV: 3, rotationDeg: 30, offsetU: 0.1, offsetV: -0.2 };

function meshWith(uv: BufferAttribute): Mesh {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(uv.count * 3), 3));
  g.setAttribute('uv', uv);
  return new Mesh(g);
}

describe('uvPreview', () => {
  it('writes transformed UVs, flags the upload, and restores the original attribute', () => {
    const uv = new BufferAttribute(new Float32Array([0, 0, 1, 0, 0.5, 1]), 2);
    const before = Array.from(uv.array);
    const mesh = meshWith(uv);
    const p = createUvPreview();
    expect(p.begin([mesh])).toBe(1);
    expect(p.update(T)).toBe(true);
    const got = mesh.geometry.getAttribute('uv') as BufferAttribute;
    const want = applyUvToArray(T, before)!;
    got.array.forEach((x, i) => expect(x).toBeCloseTo(want[i]!, 5));
    expect(got.version).toBeGreaterThan(0);
    expect(Array.from(uv.array)).toEqual(before);
    p.restore();
    expect(mesh.geometry.getAttribute('uv')).toBe(uv);
    expect(p.active).toBe(false);
  });

  it('leaves meshes that share the attribute (but are not targets) unchanged', () => {
    const shared = new BufferAttribute(new Float32Array([0, 0, 1, 1]), 2);
    const target = meshWith(shared);
    const other = meshWith(shared);
    const p = createUvPreview();
    p.begin([target]);
    p.update(T);
    expect(other.geometry.getAttribute('uv')).toBe(shared);
    expect(Array.from(shared.array)).toEqual([0, 0, 1, 1]);
    expect(target.geometry.getAttribute('uv')).not.toBe(shared);
  });

  it('keeps the previous preview for a non-finite transform and restores on retarget', () => {
    const a = meshWith(new BufferAttribute(new Float32Array([0, 0, 1, 1]), 2));
    const b = meshWith(new BufferAttribute(new Float32Array([0, 0, 1, 1]), 2));
    const origA = a.geometry.getAttribute('uv');
    const p = createUvPreview();
    p.begin([a]);
    p.update(T);
    const snapshot = Array.from((a.geometry.getAttribute('uv') as BufferAttribute).array);
    expect(p.update({ ...T, scaleU: NaN })).toBe(false);
    expect(Array.from((a.geometry.getAttribute('uv') as BufferAttribute).array)).toEqual(snapshot);
    p.begin([b]);
    expect(a.geometry.getAttribute('uv')).toBe(origA);
  });

  it('updates a 100k-vertex part quickly', () => {
    const n = 100_000;
    const arr = new Float32Array(n * 2);
    for (let i = 0; i < arr.length; i++) arr[i] = (i % 1000) / 1000;
    const mesh = meshWith(new BufferAttribute(arr, 2));
    const p = createUvPreview();
    p.begin([mesh]);
    p.update(T);
    const t0 = performance.now();
    p.update(T);
    const ms = performance.now() - t0;
    console.log(`uvPreview 100k update: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(50);
  });

  describe('tangents', () => {
    function tangentMesh(withTangent: boolean): Mesh {
      const mesh = meshWith(new BufferAttribute(new Float32Array([0, 0, 1, 0, 0.5, 1]), 2));
      mesh.geometry.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
      // positions equal to the UVs (P = (u, v, 0)), so the expected frame is known independently
      mesh.geometry.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0]), 3));
      if (withTangent) mesh.geometry.setAttribute('tangent', new BufferAttribute(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), 4));
      return mesh;
    }
    const rot90 = { ...IDENTITY_UV, rotationDeg: 90 };

    it('rewrites a present tangent to the direction of increasing edited U, and restores it', () => {
      const mesh = tangentMesh(true);
      const orig = mesh.geometry.getAttribute('tangent');
      const p = createUvPreview();
      p.begin([mesh]);
      p.update(rot90);
      const got = mesh.geometry.getAttribute('tangent') as BufferAttribute;
      const m = uvMatrix(rot90), det = m.a * m.d - m.b * m.c;
      const want = [m.d / det, -m.b / det]; // dP/du' for P = (u, v): column 0 of the inverse linear map
      expect(got.itemSize).toBe(4);
      expect(got.getX(0)).toBeCloseTo(want[0]! / Math.hypot(want[0]!, want[1]!), 6);
      expect(got.getY(0)).toBeCloseTo(want[1]! / Math.hypot(want[0]!, want[1]!), 6);
      expect(Math.abs(got.getY(0))).toBeCloseTo(1, 6);
      expect(Array.from(orig.array)).toEqual([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
      p.restore();
      expect(mesh.geometry.getAttribute('tangent')).toBe(orig);
    });

    it('keeps tangent values for a pure offset', () => {
      const mesh = tangentMesh(true);
      const p = createUvPreview();
      p.begin([mesh]);
      p.update({ ...IDENTITY_UV, offsetU: 0.3, offsetV: -0.1 });
      expect(Array.from((mesh.geometry.getAttribute('tangent') as BufferAttribute).array)).toEqual([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
    });

    it('never adds a tangent when absent', () => {
      const mesh = tangentMesh(false);
      const p = createUvPreview();
      p.begin([mesh]);
      p.update(rot90);
      expect(mesh.geometry.getAttribute('tangent')).toBeUndefined();
      p.restore();
      expect(mesh.geometry.getAttribute('tangent')).toBeUndefined();
    });
  });});
