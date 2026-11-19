import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  type BufferAttribute, Box3, BoxGeometry, InstancedMesh, Mesh, MeshBasicMaterial, MeshNormalMaterial, MeshStandardMaterial, PerspectiveCamera, Scene, Texture, Vector3, type Material,
} from 'three';
import { buildSideTableGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { buildTransformedGlb } from '../../scripts/fixtures.mjs';
import { measureGlb } from '../analysis/measure';
import { readSourceModel } from '../analysis/source';
import { parseGlbContainer } from '../glb';
import { createGltfParser } from '../gltfParse';
import { objectsForTarget } from '../sceneIndex';
import { stubImageDecoding, trackResources } from '../testUtils';
import { projectToScreen } from './boundsOverlay';
import { planDimensions } from './dimensions';
import { DiagnosticViews, VIEW_MODES, type ViewMode } from './diagnosticViews';
import { SelectionOverlay } from './selectionOverlay';

beforeEach(() => stubImageDecoding());
afterEach(() => vi.unstubAllGlobals());

/** Everything about the model's materials and geometry that a diagnostic mode must not change. */
function snapshot(scene: Scene) {
  const out: unknown[] = [];
  scene.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh) return;
    const m = mesh.material as MeshStandardMaterial;
    out.push({
      name: mesh.name, material: m.uuid, version: m.version, color: m.color.getHexString(), map: m.map?.uuid ?? null, wireframe: m.wireframe, side: m.side,
      opacity: m.opacity, transparent: m.transparent, roughness: m.roughness, metalness: m.metalness, visible: mesh.visible,
      geometry: mesh.geometry.uuid, geometryVersion: (mesh.geometry.getAttribute('position') as BufferAttribute).version, vertices: mesh.geometry.getAttribute('position').count,
      matrix: mesh.matrixWorld.toArray(),
    });
  });
  return JSON.stringify(out);
}

function demoScene(): Scene {
  const scene = new Scene();
  const texture = new Texture();
  const geometry = new BoxGeometry();
  const a = new Mesh(geometry, new MeshStandardMaterial({ color: 0xaa5522, map: texture, roughness: 0.3 }));
  a.name = 'A';
  const b = new Mesh(geometry, new MeshStandardMaterial({ color: 0x2255aa, transparent: true, opacity: 0.5 }));
  b.name = 'B';
  b.position.set(2, 0, 0);
  scene.add(a, b);
  scene.updateMatrixWorld(true);
  return scene;
}
const checker = () => new Texture();

describe('DiagnosticViews', () => {
  it('sets the right override for each mode and clears it for "material"', () => {
    const scene = demoScene();
    const views = new DiagnosticViews(scene, checker);
    expect(views.mode).toBe('material');
    expect(scene.overrideMaterial).toBeNull();
    views.apply('wireframe');
    expect(scene.overrideMaterial).toBeInstanceOf(MeshBasicMaterial);
    expect((scene.overrideMaterial as MeshBasicMaterial).wireframe).toBe(true);
    views.apply('normals');
    expect(scene.overrideMaterial).toBeInstanceOf(MeshNormalMaterial);
    views.apply('uv');
    expect((scene.overrideMaterial as MeshBasicMaterial).map).toBeInstanceOf(Texture);
    views.apply('material');
    expect(scene.overrideMaterial).toBeNull();
    expect(VIEW_MODES.map((m) => m.id)).toEqual(['material', 'wireframe', 'normals', 'uv']);
  });

  it('never alters the model: any sequence of modes leaves materials, textures and geometry exactly as they were', () => {
    const scene = demoScene();
    const before = snapshot(scene);
    const views = new DiagnosticViews(scene, checker);
    fc.assert(fc.property(fc.array(fc.constantFrom<ViewMode>('material', 'wireframe', 'normals', 'uv'), { minLength: 1, maxLength: 12 }), (modes) => {
      for (const mode of modes) {
        views.apply(mode);
        expect(snapshot(scene)).toBe(before); // also true while an override is active
      }
      views.apply('material');
      expect(scene.overrideMaterial).toBeNull();
      expect(snapshot(scene)).toBe(before);
    }), { numRuns: 100 });
  });

  it('keeps the original material objects (same references) through a switch and back', () => {
    const scene = demoScene();
    const originals = (scene.children as Mesh[]).map((m) => m.material);
    const views = new DiagnosticViews(scene, checker);
    for (const mode of ['wireframe', 'uv', 'normals', 'material'] as const) views.apply(mode);
    expect((scene.children as Mesh[]).map((m) => m.material)).toEqual(originals);
    originals.forEach((m, i) => expect((scene.children[i] as Mesh).material).toBe(m));
  });

  it('dispose() releases only its own resources, never the model\u2019s, and restores normal rendering', () => {
    const scene = demoScene();
    const model = trackResources(scene);
    const views = new DiagnosticViews(scene, checker);
    views.apply('wireframe'); views.apply('normals'); views.apply('uv');
    const own = [scene.overrideMaterial as Material];
    const ownDispose = vi.spyOn(own[0]!, 'dispose');
    views.dispose();
    expect(ownDispose).toHaveBeenCalledTimes(1);
    expect(scene.overrideMaterial).toBeNull();
    expect(views.mode).toBe('material');
    expect(model.all().every((n) => n === 0)).toBe(true);
  });

  it('a model added later is covered by the active mode, and restored with the others', () => {
    const scene = demoScene();
    const views = new DiagnosticViews(scene, checker);
    views.apply('wireframe');
    scene.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()));
    expect(scene.overrideMaterial).not.toBeNull();
    views.apply('material');
    expect(scene.overrideMaterial).toBeNull();
  });
});

describe('SelectionOverlay', () => {
  it('shares geometry with the model and never disposes it', () => {
    const scene = demoScene();
    const model = trackResources(scene);
    const overlay = new SelectionOverlay();
    const a = scene.children[0] as Mesh;
    overlay.set([a]);
    expect(overlay.filledCount).toBe(1);
    const filled = overlay.root.children.find((c) => (c as Mesh).isMesh) as Mesh;
    expect(filled.geometry).toBe(a.geometry);
    overlay.set([scene.children[1]!]);
    overlay.clear();
    overlay.dispose();
    expect(model.all().every((n) => n === 0)).toBe(true); // geometry is shared with the model: untouched
    expect(overlay.root.children).toHaveLength(0);
  });

  it('follows the source object and reports the selection bounds', () => {
    const scene = demoScene();
    const overlay = new SelectionOverlay();
    const [a, b] = scene.children as Mesh[];
    const bounds = overlay.set([a!, b!])!;
    expect(bounds.min.x).toBeCloseTo(-0.5); expect(bounds.max.x).toBeCloseTo(2.5);
    b!.position.set(5, 0, 0);
    scene.updateMatrixWorld(true);
    overlay.sync();
    const moved = overlay.root.children.filter((c) => (c as Mesh).isMesh)[1] as Mesh;
    expect(moved.matrix.elements[12]).toBeCloseTo(5);
  });

  it('an empty selection clears the highlight and reports no bounds', () => {
    const overlay = new SelectionOverlay();
    overlay.set([demoScene().children[0]!]);
    expect(overlay.set([])).toBeNull();
    expect(overlay.root.children).toHaveLength(0);
  });

  it('instanced meshes get a box only; very large selections are capped', () => {
    const overlay = new SelectionOverlay();
    const instanced = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2);
    expect(overlay.set([instanced])).not.toBeNull();
    expect(overlay.filledCount).toBe(0);
    const many = Array.from({ length: 350 }, () => new Mesh(new BoxGeometry(), new MeshStandardMaterial()));
    overlay.set(many);
    expect(overlay.filledCount).toBe(300);
  });

  it('highlights the objects a finding target resolves to, on a real parsed model', async () => {
    const glb = buildSideTableGlb();
    const parsed = await createGltfParser()(toArrayBuffer(glb));
    const container = parseGlbContainer(toArrayBuffer(glb));
    if (!container.ok) throw new Error('bad fixture');
    const source = readSourceModel(container.container.json);
    const legs = objectsForTarget({ kind: 'material', material: 1, label: '' }, parsed.index, source);
    const overlay = new SelectionOverlay();
    const bounds = overlay.set(legs)!;
    expect(overlay.filledCount).toBe(4);
    parsed.scene.updateMatrixWorld(true);
    const expected = new Box3();
    legs.forEach((l) => expected.expandByObject(l));
    expect(bounds.equals(expected)).toBe(true);
    expect(bounds.max.y).toBeCloseTo(0.7, 5); // legs only, not the 0.74 m top
  });
});

describe('bounds labels', () => {
  it('dimension lines carry the measured sizes of the real analysis bounds', async () => {
    const m = await measureGlb(toArrayBuffer(buildTransformedGlb()), {});
    const bounds = m.metrics!.bounds!;
    const centre = bounds.min.map((v, i) => (v + bounds.max[i]!) / 2) as [number, number, number];
    const camera = new PerspectiveCamera(40, 1.5, 0.1, 200);
    camera.position.set(centre[0] + 6, centre[1] + 4, centre[2] + 8);
    camera.lookAt(...centre);
    const plan = planDimensions({
      min: bounds.min as unknown as [number, number, number], max: bounds.max as unknown as [number, number, number],
      camera: [camera.position.x, camera.position.y, camera.position.z], viewport: { width: 900, height: 600 }, reserved: [],
      project: (p) => projectToScreen(new Vector3(p[0], p[1], p[2]), camera, 900, 600),
    });
    const expected = { height: 'H 2.000 m', width: 'W 3.000 m', depth: 'D 1.000 m' };
    // Every axis is either drawn with its measured value or listed in the readout with it; none is silently lost.
    expect(plan.dimensions.length).toBeGreaterThanOrEqual(2);
    for (const d of plan.dimensions) expect(d.text).toBe(expected[d.axis]);
    for (const axis of plan.omitted) expect(plan.readout).toContain(expected[axis]);
  });  it('projects visible points into the viewport and hides points behind the camera', () => {
    const camera = new PerspectiveCamera(40, 1.5, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    const centre = projectToScreen(new Vector3(0, 0, 0), camera, 900, 600);
    expect(centre.visible).toBe(true);
    expect(centre.x).toBeCloseTo(450); expect(centre.y).toBeCloseTo(300);
    expect(projectToScreen(new Vector3(0, 0, 10), camera, 900, 600).visible).toBe(false);
    expect(projectToScreen(new Vector3(50, 0, 0), camera, 900, 600).visible).toBe(false);
  });
});
