import { Euler, Group, Mesh, MeshBasicMaterial, BoxGeometry, Quaternion, Scene, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { createAnchorPreview } from './anchorPreview';
import { createOriginMarker } from '../viewport/originMarker';

function root(pos: [number, number, number], scale = 1) {
  const g = new Group();
  g.position.set(...pos);
  g.quaternion.setFromEuler(new Euler(0.3, 0.5, 0.1));
  g.scale.setScalar(scale);
  g.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
  g.updateMatrixWorld(true);
  return g;
}

describe('anchor preview', () => {
  it('moves roots so world point p goes to factor*p + offset', () => {
    const a = root([1, 2, 3], 2);
    const b = root([-1, 0, 4]);
    const ps = [a, b].map((r) => new Vector3(0.5, -0.25, 0.75).applyMatrix4(r.matrixWorld));
    const ap = createAnchorPreview();
    ap.begin([a, b]);
    expect(ap.update({ factor: 0.01, offset: [1, 2, 3] })).toBe(true);
    [a, b].forEach((r, i) => {
      const got = new Vector3(0.5, -0.25, 0.75).applyMatrix4(r.matrixWorld);
      const want = ps[i]!.clone().multiplyScalar(0.01).add(new Vector3(1, 2, 3));
      expect(got.distanceTo(want)).toBeLessThan(1e-9);
    });
    // Repeated updates do not accumulate.
    ap.update({ factor: 1, offset: [0, 0, 0] });
    expect(a.position.toArray()).toEqual([1, 2, 3]);
  });

  it('restore returns the exact session-start transforms', () => {
    const a = root([1.1, 2.2, 3.3], 1.5);
    const p0 = a.position.clone(), q0 = a.quaternion.clone(), s0 = a.scale.clone();
    const ap = createAnchorPreview();
    ap.begin([a]);
    ap.update({ factor: 10, offset: [5, 5, 5] });
    ap.restore();
    expect(a.position.equals(p0)).toBe(true);
    expect(a.quaternion.equals(q0 as Quaternion)).toBe(true);
    expect(a.scale.equals(s0)).toBe(true);
    expect(ap.active()).toBe(false);
  });

  it('ignores non-finite input and keeps the previous state', () => {
    const a = root([1, 1, 1]);
    const ap = createAnchorPreview();
    ap.begin([a]);
    ap.update({ factor: 2, offset: [1, 0, 0] });
    const before = a.position.clone();
    expect(ap.update({ factor: NaN, offset: [0, 0, 0] })).toBe(false);
    expect(ap.update({ factor: 1, offset: [0, Infinity, 0] })).toBe(false);
    expect(ap.update({ factor: 1, offset: [0, 0] })).toBe(false);
    expect(a.position.equals(before)).toBe(true);
  });
});

describe('origin marker', () => {
  it('shows in a scene, hides, and disposes geometry and materials', () => {
    const scene = new Scene();
    const m = createOriginMarker();
    m.show(scene);
    expect(scene.children).toContain(m.object);
    const disposed: string[] = [];
    m.object.traverse((o) => {
      const x = o as Mesh;
      if (x.geometry) x.geometry.addEventListener('dispose', () => disposed.push('g'));
      if (x.material) (x.material as MeshBasicMaterial).addEventListener('dispose', () => disposed.push('m'));
    });
    m.hide();
    expect(scene.children).not.toContain(m.object);
    m.show(scene);
    m.dispose();
    expect(scene.children).not.toContain(m.object);
    expect(disposed.filter((d) => d === 'g')).toHaveLength(4);
    expect(disposed.filter((d) => d === 'm')).toHaveLength(4);
    m.show(scene);
    expect(scene.children).toHaveLength(0);
  });
});
