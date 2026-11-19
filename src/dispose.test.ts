import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, ShaderMaterial, Texture } from 'three';
import { disposeObject3D } from './dispose';
import { makeSharedScene, trackResources } from './testUtils';

describe('disposeObject3D', () => {
  it('disposes every unique shared resource exactly once', () => {
    const scene = makeSharedScene();
    const tracker = trackResources(scene);
    // geometries (2) + materials (3) + textures (2) + skeleton (1) + instanced mesh (1)
    expect(tracker.resources).toHaveLength(9);
    disposeObject3D(scene);
    expect(tracker.all()).toEqual(tracker.resources.map(() => 1));
  });

  it('handles one texture used in several slots and several materials', () => {
    const texture = new Texture();
    const a = new MeshBasicMaterial({ map: texture, alphaMap: texture });
    const b = new MeshBasicMaterial({ map: texture });
    const scene = new Group();
    scene.add(new Mesh(new BoxGeometry(), a), new Mesh(new BoxGeometry(), b));
    const tracker = trackResources(scene);
    disposeObject3D(scene);
    expect(tracker.count(texture)).toBe(1);
    expect(tracker.count(a)).toBe(1);
    expect(tracker.count(b)).toBe(1);
  });

  it('finds textures held in shader uniforms and disposes them once', () => {
    const texture = new Texture();
    const material = new ShaderMaterial({ uniforms: { first: { value: texture }, second: { value: texture } } });
    const scene = new Group();
    scene.add(new Mesh(new BoxGeometry(), material));
    let textureDisposals = 0;
    texture.addEventListener('dispose', () => textureDisposals++);
    disposeObject3D(scene);
    expect(textureDisposals).toBe(1);
  });

  it('tolerates empty groups and objects without resources', () => {
    const scene = new Group();
    scene.add(new Group(), new Group());
    expect(() => disposeObject3D(scene)).not.toThrow();
  });
});