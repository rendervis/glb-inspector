// Highlights selected objects without touching them: a translucent violet copy that SHARES the source geometry
// (so it is never disposed here) plus a box around the selection. Drawn in its own scene so it stays visible in every view mode.
import { Box3, Box3Helper, Group, Mesh, MeshBasicMaterial, type BufferGeometry, type Object3D } from 'three';

const VIOLET = 0x8b5cf6;
const MAX_FILLED_MESHES = 300;

type MeshLike = Object3D & { isMesh?: boolean; isInstancedMesh?: boolean; isSkinnedMesh?: boolean; geometry?: BufferGeometry };

export class SelectionOverlay {
  readonly root = new Group();
  private readonly fill = new MeshBasicMaterial({
    color: VIOLET, transparent: true, opacity: 0.5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  private pairs: Array<{ source: Object3D; overlay: Mesh }> = [];
  /** Wireframe view: the highlight is drawn as violet edges, so the triangles of the selected part (and their reduction) stay visible. */
  setWireframe(on: boolean): void { this.fill.wireframe = on; this.fill.opacity = on ? 0.9 : 0.5; this.fill.needsUpdate = true; }
  private box: Box3Helper | null = null;

  /** Replace the highlight. Returns the world bounds of the selection (null when nothing measurable is selected). */
  set(objects: Object3D[]): Box3 | null {
    this.clear();
    const bounds = new Box3();
    for (const object of objects) {
      object.updateWorldMatrix(true, true);
      bounds.expandByObject(object);
      const mesh = object as MeshLike;
      // Instanced and skinned meshes would need their own matrices/bones; they get the box only.
      if (mesh.isMesh && !mesh.isInstancedMesh && !mesh.isSkinnedMesh && mesh.geometry && this.pairs.length < MAX_FILLED_MESHES) {
        const overlay = new Mesh(mesh.geometry, this.fill);
        overlay.matrixAutoUpdate = false;
        overlay.matrix.copy(object.matrixWorld);
        overlay.renderOrder = 1;
        this.root.add(overlay);
        this.pairs.push({ source: object, overlay });
      }
    }
    if (bounds.isEmpty()) return null;
    this.box = new Box3Helper(bounds.clone(), VIOLET);
    this.root.add(this.box);
    return bounds;
  }

  /** Follow the source objects (call once per frame). */
  sync(): void {
    for (const { source, overlay } of this.pairs) {
      overlay.matrix.copy(source.matrixWorld);
      overlay.matrixWorldNeedsUpdate = true;
    }
  }

  get filledCount(): number {
    return this.pairs.length;
  }

  clear(): void {
    for (const { overlay } of this.pairs) this.root.remove(overlay); // geometry is shared with the model: never disposed here
    this.pairs = [];
    if (this.box) {
      this.root.remove(this.box);
      this.box.dispose();
      this.box = null;
    }
  }

  dispose(): void {
    this.clear();
    this.fill.dispose();
  }
}