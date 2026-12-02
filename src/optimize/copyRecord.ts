// The Copy_Record (Requirement 17.11, 17.12): what the single Optimized_Copy already contains, kept WITH the copy, and the pure rules
// that turn "what the user wants now" plus "the version on screen" into the operations a run still has to do. No DOM, no workers, no
// session imports; only types and two small pure helpers.
//
// Vocabulary
//  - Shown source: the version on screen when the run starts ('original' or 'copy'); its PLAIN bytes are the run's input (R12, R17.6/17.7).
//  - Intent: what the user asks for now. Texture limits are absolute pixel sides. Mesh ratios are TARGETS relative to the ORIGINAL mesh.
//    UV transforms are relative to the SHOWN UVs (an editor session opens at identity, R12.4), never accumulated across runs.
//    Placement is the chosen anchor / move / unit; the numbers are computed here from the SHOWN source's own bounds.
//  - Request: the intent minus what the shown copy already contains. Mesh ratios in it are relative to the bytes the run starts from.
import type { Bounds } from '../analysis/types';
import { anchorPlacement, type Anchor, type PlacementChoice, type Vec3 } from './placement';
import type { CompressionChoice } from './runPlan';
import type { TransformReport } from './transform/types';
import { composeMatrix, IDENTITY_MATRIX, isIdentityMatrix, isIdentityTransform, uvMatrix, type UvMatrix, type UvTransform } from './uvEdit';

export type SourceKind = 'original' | 'copy';

/** Placement already baked into a copy, relative to the ORIGINAL: world t' = factor * t + offset; the last anchor and move are kept for display. */
export interface AppliedPlacement { factor: number; offset: Vec3; anchor: Anchor; move: Vec3 }

/** The operations a copy already contains. Every map is relative to the ORIGINAL file. */
export interface AppliedOps {
  /** Texture index -> the largest side (px) the copy was capped to. */
  textureCaps: ReadonlyMap<number, number>;
  /** Mesh index -> share of the Original's triangles the copy keeps (1 = untouched). */
  meshRatios: ReadonlyMap<number, number>;
  /** Mesh index -> the UV matrix baked into the part so far (all UV edits composed). */
  uvMatrices: ReadonlyMap<number, UvMatrix>;
  placement: AppliedPlacement | null;
  /** What the written copy declares. The plain bytes never carry it; a later run that should keep it asks for it again. */
  compression: CompressionChoice;
  /** What the user set by hand in the editor and the copy still holds: the parts whose triangles were reduced, and the pivot. */
  manual?: ManualEdits;
  /** Flipped faces were already turned in this copy: later runs from it do not look again. */
  facesOriented?: boolean;
}
export interface ManualEdits { meshes: ReadonlySet<number>; pivot: boolean }
export const EMPTY_APPLIED_OPS: AppliedOps = Object.freeze({ textureCaps: new Map(), meshRatios: new Map(), uvMatrices: new Map(), placement: null, compression: 'none' as CompressionChoice });

/**
 * The record of the one Optimized_Copy. It exists exactly when the copy does (a `null` record means "no copy", R17.12) and is replaced
 * as a whole, only after the run that produced the new copy was verified.
 */
export interface CopyRecord<V = unknown> {
  /** The copy as plain GLB bytes: what the preview shows and what a later run starts from. */
  bytes: ArrayBuffer;
  /** The file as written when it is compressed (what is downloaded); null when the plain bytes are the file. */
  fileBytes: ArrayBuffer | null;
  verification: V;
  appliedOps: AppliedOps;
  /** Which version the run that made this copy started from. */
  sourceOfRun: SourceKind;
}

/** The version on screen, as far as a run needs it (the controller's `shownSource()` returns this shape). */
export interface ShownBytes { kind: SourceKind; bytes: ArrayBuffer }

export interface RunIntent {
  /** Texture index -> largest side in pixels. */
  perTexture: ReadonlyMap<number, number>;
  /** Mesh index -> target share of the ORIGINAL mesh's triangles (below 1). */
  perMesh?: ReadonlyMap<number, number>;
  /** Mesh index -> UV change relative to the shown UVs. Identity entries are ignored. */
  uv?: ReadonlyMap<number, UvTransform>;
  placement?: PlacementChoice;
  compression: CompressionChoice;
}

export interface RunRequest {
  source: SourceKind;
  /** The plain bytes the run starts from. */
  bytes: ArrayBuffer;
  perTexture: ReadonlyMap<number, number>;
  /** Mesh index -> share of the triangles of the mesh IN `bytes`. */
  perMesh: ReadonlyMap<number, number>;
  uv: ReadonlyMap<number, UvMatrix>;
  /** The placement to apply (computed from the shown source's bounds), or null when it would change nothing. */
  placement: { factor: number; offset: Vec3; anchor: Anchor; move: Vec3 } | null;
  compression: CompressionChoice;
  /** What the shown copy contains (empty for a run from the Original); `recordFromRun` composes on top of it. */
  base: AppliedOps;
  /** Turn flipped faces in this run (false when the shown copy already had it). */
  orientFaces?: boolean;
  /** 'editor': the run applies only the editor's changes (no Budgets step); they are then recorded as hand edits. */
  origin?: 'editor' | 'optimize';
}

const EPS = 1e-6;
const near = (a: number, b: number) => Math.abs(a - b) <= EPS;

/** Meshes that the Original-relative targets still need, expressed relative to the mesh the run starts from. */
function ratiosFor(source: SourceKind, target: ReadonlyMap<number, number> | undefined, have: AppliedOps): Map<number, number> {
  const out = new Map<number, number>();
  for (const [mesh, t] of target ?? []) {
    if (!(Number.isFinite(t) && t > 0 && t < 1 - EPS)) continue;
    if (source === 'original') { out.set(mesh, t); continue; }
    const done = have.meshRatios.get(mesh) ?? 1;
    if (t >= done - EPS) continue; // already at (or below) the target: never simplified again
    out.set(mesh, t / done);
  }
  return out;
}

/** The decision of R17.3 / R17.6 / R17.7 / R17.11: which bytes the run starts from and which operations it still has to do. */
export function runInputsFor(shown: ShownBytes, record: CopyRecord | null, intent: RunIntent, shownBounds: Bounds | null): RunRequest {
  const source = shown.kind;
  // A run from the Original never looks at the copy: nothing that only the copy contains can reach it (R17.3).
  const have = source === 'copy' && record ? record.appliedOps : EMPTY_APPLIED_OPS;

  const perTexture = new Map<number, number>();
  for (const [texture, side] of intent.perTexture) {
    const done = have.textureCaps.get(texture);
    if (done !== undefined && side >= done) continue; // already at or below this size: never resized again
    perTexture.set(texture, side);
  }

  const uv = new Map<number, UvMatrix>();
  for (const [mesh, t] of intent.uv ?? []) {
    if (isIdentityTransform(t)) continue; // a part without an edit in this session contributes no UV operation
    uv.set(mesh, uvMatrix(t));
  }

  let placement: RunRequest['placement'] = null;
  if (intent.placement) {
    const p = intent.placement;
    // Always from the bounds of the version the run starts from, so an already placed copy moves by 0 m.
    // A unit factor the copy already contains (the strip keeps the choice it made the copy with) is not applied a second time.
    const doneFactor = have.placement?.factor;
    const unitFactor = p.unitFactor !== null && doneFactor !== undefined && !near(doneFactor, 1) && Math.abs(p.unitFactor / doneFactor - 1) <= 1e-9 ? null : p.unitFactor;
    const computed = anchorPlacement(shownBounds, p.anchor, p.move, unitFactor);
    if (computed && !(near(computed.factor, 1) && computed.offset.every((v) => Math.abs(v) <= EPS))) placement = { ...computed, anchor: p.anchor, move: p.move };
  }

  return { source, bytes: shown.bytes, perTexture, perMesh: ratiosFor(source, intent.perMesh, have), uv, placement, compression: intent.compression, base: have, orientFaces: !have.facesOriented };
}

/** What a finished run produced, as the record needs it. */
export interface RunOutput<V> { bytes: ArrayBuffer; fileBytes: ArrayBuffer | null; verification: V }

/**
 * The record of the copy this run produced: the operations of the copy the run started from, composed with what the report says the
 * run really did. `previous` is only used for a run from the copy.
 */
export function recordFromRun<V>(previous: CopyRecord | null, request: RunRequest, report: TransformReport, output: RunOutput<V>): CopyRecord<V> {
  const base = request.source === 'copy' && previous ? previous.appliedOps : EMPTY_APPLIED_OPS;

  const textureCaps = new Map(base.textureCaps);
  for (const [texture, side] of request.perTexture) textureCaps.set(texture, Math.min(side, textureCaps.get(texture) ?? Infinity));

  const meshRatios = new Map(base.meshRatios);
  const byMesh = new Map<number, { from: number; to: number }>();
  for (const part of report.simplified?.parts ?? []) {
    const sum = byMesh.get(part.mesh) ?? { from: 0, to: 0 };
    byMesh.set(part.mesh, { from: sum.from + part.fromTriangles, to: sum.to + part.toTriangles });
  }
  for (const [mesh, sum] of byMesh) {
    const before = base.meshRatios.get(mesh) ?? 1;
    const requested = request.perMesh.get(mesh);
    const after = requested !== undefined ? before * requested : sum.from > 0 ? before * (sum.to / sum.from) : before;
    meshRatios.set(mesh, Math.min(after, before));
  }

  const uvMatrices = new Map(base.uvMatrices);
  const edited = new Set((report.uvEdited ?? []).map((e) => e.mesh));
  for (const [mesh, m] of request.uv) {
    if (!edited.has(mesh)) continue;
    const composed = composeMatrix(m, base.uvMatrices.get(mesh) ?? IDENTITY_MATRIX);
    if (isIdentityMatrix(composed)) uvMatrices.delete(mesh);
    else uvMatrices.set(mesh, composed);
  }

  let placement = base.placement;
  if (report.placement && request.placement) {
    const before = base.placement;
    const factor = report.placement.factor * (before?.factor ?? 1);
    const offset = report.placement.offset.map((v, i) => report.placement!.factor * (before?.offset[i] ?? 0) + v) as Vec3;
    placement = { factor, offset, anchor: request.placement.anchor, move: request.placement.move };
  }

  // Hand edits: an editor run adds its reduced parts and its pivot; an Optimize run that moved the model replaces the hand pivot.
  const before = base.manual ?? { meshes: new Set<number>(), pivot: false };
  const meshes = new Set(before.meshes);
  if (request.origin === 'editor') for (const mesh of request.perMesh.keys()) if (byMesh.has(mesh)) meshes.add(mesh);
  const pivot = request.origin === 'editor' ? before.pivot || (!!request.placement && !!report.placement) : before.pivot && !(request.placement && report.placement);
  const appliedOps: AppliedOps = { textureCaps, meshRatios, uvMatrices, placement, compression: report.compression ?? 'none', ...(meshes.size > 0 || pivot ? { manual: { meshes, pivot } } : {}), ...(base.facesOriented || request.orientFaces ? { facesOriented: true } : {}) };
  return { bytes: output.bytes, fileBytes: output.fileBytes, verification: output.verification, appliedOps, sourceOfRun: request.source };
}

/** A finished run, handed to `replaceAfterVerified`. */
export interface CompletedRun<V> { request: RunRequest; report: TransformReport; output: RunOutput<V> }

/**
 * The only way the record changes after a run: a verified run replaces it as a whole (R17.9); a failed or unverified run keeps the
 * last valid one untouched (R17.10). Returns the SAME object when nothing is replaced.
 */
export function replaceAfterVerified<V>(current: CopyRecord<V> | null, run: CompletedRun<V>, verified: boolean): CopyRecord<V> | null {
  if (!verified) return current;
  return recordFromRun(current, run.request, run.report, run.output);
}
