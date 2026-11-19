import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Texture } from 'three';
import { disposeObject3D } from './dispose';

describe('disposeObject3D closes ImageBitmaps', () => {
  it('closes each bitmap once even when textures share it (property)', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 3 }), (textures, bitmaps) => {
      const closers = Array.from({ length: bitmaps }, () => vi.fn());
      const shared = closers.map((close) => ({ width: 2, height: 2, close }));
      const root = new Group();
      for (let i = 0; i < textures; i++) {
        const bitmap = shared[i % bitmaps]!;
        const material = new MeshBasicMaterial();
        const texture = new Texture(bitmap as unknown as HTMLImageElement);
        material.map = texture;
        root.add(new Mesh(new BoxGeometry(), material));
      }
      disposeObject3D(root);
      const used = Math.min(textures, bitmaps);
      for (let b = 0; b < used; b++) expect(closers[b]).toHaveBeenCalledTimes(1);
    }));
  });
  it('ignores images that cannot be closed', () => {
    const root = new Group();
    const material = new MeshBasicMaterial();
    material.map = new Texture({ width: 1, height: 1 } as unknown as HTMLImageElement);
    root.add(new Mesh(new BoxGeometry(), material));
    expect(() => disposeObject3D(root)).not.toThrow();
  });
});