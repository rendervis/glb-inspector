import type { Object3D } from 'three';

/**
 * Holds at most one model inside a parent object (the viewer's scene). It only attaches and detaches;
 * it NEVER disposes, because the model's owner (InspectorController) decides when resources are released.
 */
export class ModelSlot {
  private current: Object3D | null = null;
  private readonly parent: Object3D;

  constructor(parent: Object3D) {
    this.parent = parent;
  }

  get model(): Object3D | null {
    return this.current;
  }

  attach(model: Object3D): void {
    this.detach();
    this.parent.add(model);
    this.current = model;
  }

  detach(): Object3D | null {
    const previous = this.current;
    if (previous) this.parent.remove(previous);
    this.current = null;
    return previous;
  }
}