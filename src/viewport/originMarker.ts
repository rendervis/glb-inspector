// Origin marker: RGB axes and a small dot at the world origin, shown next to the grid while an anchor or Move is pending.
// No DOM. The viewer adds `object` to its scene and calls dispose() when done.
import { BufferGeometry, Float32BufferAttribute, Group, Line, LineBasicMaterial, Mesh, MeshBasicMaterial, SphereGeometry, type Object3D, type Scene } from 'three';

export const ORIGIN_AXIS_LENGTH = 0.25;

export interface OriginMarker {
  readonly object: Object3D;
  show(scene: Scene): void;
  hide(): void;
  dispose(): void;
}

export function createOriginMarker(length = ORIGIN_AXIS_LENGTH): OriginMarker {
  const group = new Group();
  group.name = 'origin-marker';
  const geometries: BufferGeometry[] = [];
  const materials: (LineBasicMaterial | MeshBasicMaterial)[] = [];

  const axes: [number, [number, number, number]][] = [[0xe5484d, [length, 0, 0]], [0x46a758, [0, length, 0]], [0x3e63dd, [0, 0, length]]];
  for (const [color, end] of axes) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, ...end], 3));
    const material = new LineBasicMaterial({ color, depthTest: false, transparent: true });
    const line = new Line(geometry, material);
    line.renderOrder = 999;
    geometries.push(geometry);
    materials.push(material);
    group.add(line);
  }
  const dotGeometry = new SphereGeometry(length * 0.06, 12, 8);
  const dotMaterial = new MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true });
  const dot = new Mesh(dotGeometry, dotMaterial);
  dot.renderOrder = 999;
  geometries.push(dotGeometry);
  materials.push(dotMaterial);
  group.add(dot);

  let disposed = false;
  return {
    object: group,
    show(scene) { if (!disposed && group.parent !== scene) scene.add(group); },
    hide() { group.parent?.remove(group); },
    dispose() {
      if (disposed) return;
      disposed = true;
      group.parent?.remove(group);
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
    },
  };
}
