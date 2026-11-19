/** Pure math for the axis gizmo. No DOM. */

export interface GizmoAxis {
  axis: 'x' | 'y' | 'z';
  /** Camera-space right component (right is positive). */
  x: number;
  /** Camera-space up component (up is positive, so SVG callers must flip). */
  y: number;
  /** Camera-space component toward the viewer (positive is nearer). */
  depth: number;
}

export interface QuaternionLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

export type QuaternionInput = QuaternionLike | readonly [number, number, number, number];

const UNIT_AXES: ReadonlyArray<readonly ['x' | 'y' | 'z', number, number, number]> = [
  ['x', 1, 0, 0],
  ['y', 0, 1, 0],
  ['z', 0, 0, 1],
];

/**
 * World unit axes rotated into camera space (the inverse of the camera
 * orientation), flattened to 2-D with y up. `depth` is the component toward
 * the viewer, so larger depth means nearer. The identity quaternion gives
 * x right, y up, z toward the viewer.
 */
export function gizmoAxes(cameraQuaternion: QuaternionInput): GizmoAxis[] {
  const q = Array.isArray(cameraQuaternion)
    ? { x: cameraQuaternion[0], y: cameraQuaternion[1], z: cameraQuaternion[2], w: cameraQuaternion[3] }
    : (cameraQuaternion as QuaternionLike);
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  // Inverse of a unit quaternion is its conjugate; normalise to tolerate drift.
  const s = len > 0 ? 1 / len : 1;
  const qx = -q.x * s;
  const qy = -q.y * s;
  const qz = -q.z * s;
  const qw = len > 0 ? q.w * s : 1;

  return UNIT_AXES.map(([axis, vx, vy, vz]) => {
    // v' = v + 2 * cross(u, cross(u, v) + w * v), u = (qx, qy, qz)
    const cx = qy * vz - qz * vy + qw * vx;
    const cy = qz * vx - qx * vz + qw * vy;
    const cz = qx * vy - qy * vx + qw * vz;
    return {
      axis,
      x: vx + 2 * (qy * cz - qz * cy),
      y: vy + 2 * (qz * cx - qx * cz),
      depth: vz + 2 * (qx * cy - qy * cx),
    };
  });
}
