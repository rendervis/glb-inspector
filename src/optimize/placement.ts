// Placement and unit fixes: pure math on the measured world bounds and on root-node transforms.
import type { Bounds } from '../analysis/types';
import type { Verdict } from '../profiles/evaluate';
import { placedMatrix } from './semantics';

/** Same range as the "world-dimensions" check in inspection.ts (furniture normally measures 0.05 m to 5 m). */
export const SIZE_UNUSUAL = { min: 0.05, max: 5 };

const FACTORS: readonly { factor: number; label: string }[] = [
  { factor: 0.001, label: 'Millimetres \u2192 metres (\u00d7 0.001)' },
  { factor: 0.01, label: 'Centimetres \u2192 metres (\u00d7 0.01)' },
  { factor: 0.0254, label: 'Inches \u2192 metres (\u00d7 0.0254)' },
  { factor: 10, label: 'Model is too small: \u00d7 10' },
  { factor: 100, label: 'Model is too small: \u00d7 100' },
  { factor: 1000, label: 'Model is too small: \u00d7 1000' },
];

export interface UnitCandidate { factor: number; label: string; size: [number, number, number] }

/** Scale factors that bring the longest side into the usual range. Empty when the model is already in range or has no extent. */
export function unitCandidates(bounds: Bounds): UnitCandidate[] {
  const longest = Math.max(bounds.size[0], bounds.size[1], bounds.size[2]);
  if (!(longest > 0) || !Number.isFinite(longest)) return [];
  if (longest >= SIZE_UNUSUAL.min && longest <= SIZE_UNUSUAL.max) return [];
  const out: UnitCandidate[] = [];
  for (const { factor, label } of FACTORS) {
    const scaled = longest * factor;
    if (scaled >= SIZE_UNUSUAL.min && scaled <= SIZE_UNUSUAL.max) {
      out.push({ factor, label, size: [bounds.size[0] * factor, bounds.size[1] * factor, bounds.size[2] * factor] });
    }
  }
  return out;
}

/** d = -factor * (cx, minY, cz), with (cx, cz) the centre of the base. */
export function placementOffset(bounds: Bounds, factor: number): [number, number, number] {
  const cx = (bounds.min[0] + bounds.max[0]) / 2;
  const cz = (bounds.min[2] + bounds.max[2]) / 2;
  return [-factor * cx, -factor * bounds.min[1], -factor * cz];
}

export function needsPlacement(bounds: Bounds, tol = 0.01): { floor: boolean; centre: boolean } {
  const cx = (bounds.min[0] + bounds.max[0]) / 2;
  const cz = (bounds.min[2] + bounds.max[2]) / 2;
  return { floor: Math.abs(bounds.min[1]) > tol, centre: Math.abs(cx) > tol || Math.abs(cz) > tol };
}

export interface RootTransform { translation?: number[]; rotation?: number[]; scale?: number[]; matrix?: number[] }

/** New local transform of a root node: t' = f*t + d, r' = r, s' = f*s (TRS), or M' = T(d)*S(f)*M (matrix). */
export function placeRoot(node: RootTransform, factor: number, offset: readonly number[]): RootTransform {
  if (node.matrix && node.matrix.length === 16) return { matrix: placedMatrix(node.matrix, factor, offset) };
  const t = node.translation ?? [0, 0, 0];
  const s = node.scale ?? [1, 1, 1];
  const out: RootTransform = {
    translation: [0, 1, 2].map((i) => factor * (t[i] ?? 0) + (offset[i] ?? 0)),
    scale: [0, 1, 2].map((i) => factor * (s[i] ?? 1)),
  };
  if (node.rotation) out.rotation = [...node.rotation];
  return out;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** Root nodes of the default scene, or null when there is none. */
export function defaultSceneRoots(json: unknown): number[] | null {
  if (!isRecord(json)) return null;
  const scenes = list(json.scenes);
  const sceneIndex = isIndex(json.scene) ? json.scene : scenes.length > 0 ? 0 : null;
  if (sceneIndex === null) return null;
  const scene = scenes[sceneIndex];
  if (!isRecord(scene)) return null;
  const roots = list(scene.nodes).filter(isIndex);
  return roots.length > 0 ? roots : null;
}

/** A reason why the roots cannot be moved without getting out of step with animations or skins, or null when moving is safe. */
export function placementRefusal(json: unknown): string | null {
  const roots = defaultSceneRoots(json);
  if (!roots || !isRecord(json)) return 'The file has no default scene with top-level parts, so there is nothing to move.';
  const nodes = list(json.nodes);
  const nameOf = (i: number) => {
    const n = nodes[i];
    return isRecord(n) && typeof n.name === 'string' && n.name ? n.name : `node ${i}`;
  };
  const rootSet = new Set(roots);
  for (const anim of list(json.animations)) {
    if (!isRecord(anim)) continue;
    for (const ch of list(anim.channels)) {
      const node = isRecord(ch) && isRecord(ch.target) ? ch.target.node : undefined;
      if (isIndex(node) && rootSet.has(node)) {
        return `An animation moves the top-level part "${nameOf(node)}", so moving it would conflict with the animation.`;
      }
    }
  }
  // Nodes at or under the roots.
  const under = new Set<number>();
  const stack = [...roots];
  while (stack.length > 0) {
    const i = stack.pop()!;
    if (under.has(i)) continue;
    under.add(i);
    const n = nodes[i];
    if (isRecord(n)) for (const c of list(n.children)) if (isIndex(c)) stack.push(c);
  }
  for (const skin of list(json.skins)) {
    if (!isRecord(skin)) continue;
    for (const j of list(skin.joints)) {
      if (!isIndex(j) || !under.has(j)) {
        return 'A skin uses a joint outside the top-level parts that would be moved, so moving them would distort the skinned mesh.';
      }
    }
  }
  return null;
}

export type Anchor =
  | { kind: 'keep' }
  | { kind: 'floor' }
  | { kind: 'wall' }
  | { kind: 'ceiling' }
  | { kind: 'custom'; offset: [number, number, number] };

export type Vec3 = [number, number, number];

/** Fix units, then anchor, then Move. */
export interface PlacementChoice { anchor: Anchor; move: Vec3; unitFactor: number | null }

/** The default for every destination: nothing moves unless the user chose something. */
export const DEFAULT_PLACEMENT: PlacementChoice = { anchor: { kind: 'keep' }, move: [0, 0, 0], unitFactor: null };

/** True when the choice would change a root (an anchor other than Keep, a non-zero move, or a unit factor). */
export function placementChosen(choice: PlacementChoice): boolean {
  return choice.anchor.kind !== 'keep' || choice.unitFactor !== null || choice.move.some((v) => v !== 0);
}

const finite3 = (v: readonly number[]): boolean => v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x));

/** The anchor point in world coordinates of the bounds. Null for Keep original or a non-finite Custom offset. */
export function anchorPoint(bounds: Bounds, anchor: Anchor): Vec3 | null {
  const { min, max } = bounds;
  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const cz = (min[2] + max[2]) / 2;
  switch (anchor.kind) {
    case 'floor': return [cx, min[1], cz];
    case 'wall': return [cx, cy, min[2]];
    case 'ceiling': return [cx, max[1], cz];
    case 'custom': return finite3(anchor.offset) ? [min[0] + anchor.offset[0], min[1] + anchor.offset[1], min[2] + anchor.offset[2]] : null;
    default: return null;
  }
}

/**
 * One placement for Fix units -> anchor -> Move: offset = move - factor * anchorPoint(bounds, anchor), so the anchor point of the
 * original ends at `move`. Keep original has no anchor point: offset = unitOffset + move (unitOffset = scale about the base centre).
 * Null when nothing is chosen, the bounds are missing or approximate, or any value is not finite.
 */
export function anchorPlacement(bounds: Bounds | null, anchor: Anchor, move: readonly number[], unitFactor: number | null): { factor: number; offset: Vec3 } | null {
  if (!finite3(move)) return null;
  if (unitFactor !== null && !(Number.isFinite(unitFactor) && unitFactor > 0)) return null;
  const factor = unitFactor ?? 1;
  const zeroMove = move.every((v) => v === 0);
  if (anchor.kind === 'keep' && unitFactor === null && zeroMove) return null;
  if (!bounds || bounds.approximate || !finite3(bounds.min) || !finite3(bounds.max)) return null;
  if (anchor.kind === 'keep') {
    const cx = (bounds.min[0] + bounds.max[0]) / 2;
    const cz = (bounds.min[2] + bounds.max[2]) / 2;
    return { factor, offset: [(1 - factor) * cx + move[0]!, (1 - factor) * bounds.min[1] + move[1]!, (1 - factor) * cz + move[2]!] };
  }
  const a = anchorPoint(bounds, anchor);
  if (!a) return null;
  const offset: Vec3 = [move[0]! - factor * a[0], move[1]! - factor * a[1], move[2]! - factor * a[2]];
  return finite3(offset) ? { factor, offset } : null;
}

/** True only when the destination's verdict has a failing floor rule and the user has not chosen Wall or Ceiling. */
export function floorSuggestion(verdict: Pick<Verdict, 'results'> | null | undefined, anchor: Anchor): boolean {
  if (anchor.kind === 'wall' || anchor.kind === 'ceiling') return false;
  return !!verdict?.results.some((r) => r.status === 'fail' && (r.ruleId === 'resting-on-floor' || r.ruleId === 'origin-at-base'));
}

const fmtNum = (v: number): string => String(Math.round(v * 1000) / 1000);
const UNIT_NAMES: Record<string, string> = { '0.001': 'millimetres \u2192 metres', '0.01': 'centimetres \u2192 metres', '0.0254': 'inches \u2192 metres' };

/**
 * "What was done" lines for a placement, from the report's factor and offset and the copy's MEASURED bounds: the move line when the
 * copy rests on the floor and is centred (within 1 cm) after a non-zero offset, and the unit line when the factor is not 1.
 */
export function describePlacement(p: { factor: number; offset: readonly number[] }, copy: Bounds | null): string[] {
  const out: string[] = [];
  const placed = copy && !copy.approximate && !needsPlacement(copy).floor && !needsPlacement(copy).centre;
  if (placed && p.offset.some((v) => Math.abs(v) > 1e-9)) out.push(`Placed on the floor and centred: moved by (${p.offset.map(fmtNum).join(', ')}) m`);
  if (p.factor !== 1) {
    const unit = UNIT_NAMES[String(p.factor)];
    out.push(`Converted units: \u00d7 ${p.factor}${unit ? ` (${unit})` : ''}${copy && !copy.approximate ? `; size now ${copy.size.map(fmtNum).join(' \u00d7 ')} m` : ''}`);
  }
  return out;
}