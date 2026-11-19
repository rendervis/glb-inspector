// Projection helper for the measured-dimension annotation (see dimensions.ts for the layout planner).
import type { Vector3, Camera } from 'three';

/** Project a world point to pixel coordinates; `visible` is false behind the camera or outside the view volume. */
export function projectToScreen(point: Vector3, camera: Camera, width: number, height: number): { x: number; y: number; visible: boolean } {
  camera.updateMatrixWorld();
  const p = point.clone().project(camera);
  const visible = p.z > -1 && p.z < 1 && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1;
  return { x: (p.x * 0.5 + 0.5) * width, y: (-p.y * 0.5 + 0.5) * height, visible };
}