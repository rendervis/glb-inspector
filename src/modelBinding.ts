import type { Object3D } from 'three';
import type { InspectorController } from './controller';

export interface ShowOptions {
  /** Keep the camera exactly where it is (used when switching between Original and Optimized). */
  keepCamera?: boolean;
}

/** The only thing the application needs from a viewer to show a model. */
export interface ModelDisplay {
  /** Show this model (replacing any previous one). Must not dispose either model. */
  show(model: Object3D, options?: ShowOptions): void;
  /** Stop showing the current model. Must not dispose it. */
  hide(): void;
}

/**
 * Keep a display in sync with the controller: whatever the controller says should be displayed is shown (the original, or
 * the optimized copy when that variant is selected); nothing otherwise. A new load frames the camera; switching variant
 * keeps it. Exactly one model is ever shown.
 */
export function bindModelDisplay(controller: InspectorController, display: ModelDisplay, options: { replay?: boolean } = {}): () => void {
  let shown: Object3D | null = null;
  const sync = (keepCamera: boolean): void => {
    const scene = controller.displayedScene();
    if (scene) display.show(scene, { keepCamera });
    else display.hide();
    shown = scene;
  };
  // A freshly created display (for example after the 3D view was recreated) must show the model that is already loaded.
  if (options.replay) sync(false);
  const offState = controller.subscribe(() => sync(false));
  const offPreview = controller.subscribePreview(() => {
    // Attaching or releasing a copy while the original stays on screen must not touch the display (it would clear the
    // selection and the dimension lines for no reason).
    if (controller.displayedScene() === shown) return;
    sync(true);
  });
  return () => { offState(); offPreview(); };
}