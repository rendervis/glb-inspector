// Locate: which objects of the model on screen a selected target refers to. Pure; main.ts passes in what it knows.
// A target carries indices of the model it came from, so a selection remembers that model and is never resolved against another.
import type { Object3D } from 'three';
import type { SourceModel } from './analysis/source';
import type { Target } from './analysis/types';
import type { ShownModel } from './inspectionContext';
import { objectsForTarget, type SceneIndex } from './sceneIndex';

export const NOT_IN_COPY = 'This item is not in the optimized copy.';

export type LocateResult =
  | { status: 'found'; objects: Object3D[] }
  /** The target has no object in the model shown. Nothing is highlighted and no other object is picked. */
  | { status: 'missing'; message: string }
  /** The selection came from the other model; it is dropped. */
  | { status: 'stale' };

export function locateTarget(input: {
  target: Target;
  /** The model the target's indices belong to. */
  selectionModel: ShownModel;
  /** The model the tabs and the viewer show now. */
  shown: ShownModel;
  /** The scene index and source of the shown model (the copy's own when the copy is shown). */
  index: SceneIndex;
  source: SourceModel | null;
}): LocateResult {
  if (input.selectionModel !== input.shown) return { status: 'stale' };
  const objects = objectsForTarget(input.target, input.index, input.source);
  if (objects.length > 0) return { status: 'found', objects };
  // On the original an empty list is normal (a whole-file finding, an unused material) and stays silent, as before.
  if (input.shown === 'copy' && input.target.kind !== 'file') return { status: 'missing', message: NOT_IN_COPY };
  return { status: 'found', objects: [] };
}

/**
 * D2 (Requirement 9.8): the selection a version switch keeps. A node or primitive carries over when the shown version has the same
 * node (same index and same name); the whole file always does. Anything else is not in the version and is dropped by the caller.
 */
export function carriesOver(target: Target, from: SourceModel | null, to: SourceModel | null): boolean {
  if (target.kind === 'file') return true;
  if (!from || !to) return false;
  if (target.kind === 'node' || target.kind === 'primitive') {
    const a = from.nodes[target.node], b = to.nodes[target.node];
    if (!a || !b || a.name !== b.name) return false;
    if (target.kind === 'primitive') return a.mesh === b.mesh && b.mesh !== null && to.meshes[b.mesh]?.primitives[target.primitive] !== undefined;
    return true;
  }
  return false;
}
