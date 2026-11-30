// Anchor preview: applies { factor, offset } to the working preview's root objects in place (no reload, no re-parse).
// Same arithmetic as placeRoot: t' = factor * t + offset, s' = factor * s, r unchanged. Always computed from the transforms
// recorded at begin(), so repeated updates never accumulate. Throttling is the caller's job (the shared PreviewTag throttle).
import type { Object3D, Quaternion, Vector3 } from 'three';

export interface AnchorPreviewPlacement { factor: number; offset: readonly number[] }

export interface AnchorPreview {
  /** Records the roots' current transforms as the session-start state. A previous session is restored first. */
  begin(roots: readonly Object3D[]): void;
  /** Places the roots. Non-finite input keeps the previous state. Returns true when applied. */
  update(placement: AnchorPreviewPlacement): boolean;
  /** Puts the session-start transforms back and ends the session. */
  restore(): void;
  active(): boolean;
}

interface Saved { object: Object3D; position: Vector3; quaternion: Quaternion; scale: Vector3 }

const finiteAll = (v: readonly number[], n: number): boolean => v.length >= n && v.slice(0, n).every((x) => typeof x === 'number' && Number.isFinite(x));

export function createAnchorPreview(): AnchorPreview {
  let saved: Saved[] = [];
  let on = false;

  const put = (s: Saved, p: Vector3, q: Quaternion, sc: Vector3) => {
    s.object.position.copy(p);
    s.object.quaternion.copy(q);
    s.object.scale.copy(sc);
    s.object.updateMatrix();
    s.object.updateMatrixWorld(true);
  };

  const restore = () => {
    for (const s of saved) put(s, s.position, s.quaternion, s.scale);
    saved = [];
    on = false;
  };

  return {
    begin(roots) {
      if (on) restore();
      saved = roots.map((object) => ({ object, position: object.position.clone(), quaternion: object.quaternion.clone(), scale: object.scale.clone() }));
      on = true;
    },
    update({ factor, offset }) {
      if (!on || !Number.isFinite(factor) || factor <= 0 || !finiteAll(offset, 3)) return false;
      for (const s of saved) {
        const o = s.object;
        o.position.set(factor * s.position.x + offset[0]!, factor * s.position.y + offset[1]!, factor * s.position.z + offset[2]!);
        o.quaternion.copy(s.quaternion);
        o.scale.set(factor * s.scale.x, factor * s.scale.y, factor * s.scale.z);
        o.updateMatrix();
        o.updateMatrixWorld(true);
      }
      return true;
    },
    restore,
    active: () => on,
  };
}
