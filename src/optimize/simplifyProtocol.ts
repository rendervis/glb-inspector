// Messages of the Edit mode simplify worker (live preview). Plain data only: typed arrays and numbers.
import type { WorkerPort } from './protocol';
import type { PreviewTag } from './previewTag';

export interface SimplifyLoadPrimitive {
  /** Index of the primitive in its mesh. */
  prim: number;
  /** Mesh-space xyz. Empty when the primitive is skipped. */
  positions: Float32Array;
  indices: Uint32Array;
  normals?: Float32Array;
  uv0?: Float32Array;
  /** Why this primitive is not simplified (skinned, morph targets, not triangles, compressed, ...). */
  skipped?: string;
}
export interface SimplifyLoadMesh {
  mesh: number;
  /** Largest world scale among the nodes that draw the mesh. */
  worldScale: number;
  /** Number of nodes that draw the mesh; each renders every triangle again. */
  drawCount: number;
  primitives: SimplifyLoadPrimitive[];
}
export interface SimplifyLoad {
  type: 'load';
  meshes: SimplifyLoadMesh[];
  /** Rendered triangles of everything that is not offered (skipped primitives, other modes). */
  fixedTriangles: number;
}

export type SimplifyTarget = { kind: 'model' } | { kind: 'mesh'; mesh: number };
export type SimplifyRequest =
  | SimplifyLoad
  | { type: 'preview'; id: number; target: SimplifyTarget; ratio: number; /** Echoed in the reply. */ tag?: PreviewTag }
  | { type: 'cancel' };

export interface SimplifySkippedPrimitive { mesh: number; prim: number; reason: string }
export interface SimplifyPreviewMesh { mesh: number; primitives: Array<{ prim: number; indices: Uint32Array }> }

export type SimplifyReply =
  | { type: 'loaded'; renderedTriangles: number; eligibleTriangles: number; skipped: SimplifySkippedPrimitive[] }
  | { type: 'load-refused'; reason: string }
  | {
      type: 'preview-result';
      id: number;
      tag?: PreviewTag;
      meshes: SimplifyPreviewMesh[];
      /** Rendered triangles (node reuse counted) of the original and with this preview applied. */
      triangles: { before: number; after: number };
      /** Largest measured shape change over the changed meshes, in world units (metres). */
      deviationM: { max: number; p99: number };
      ms: number;
    }
  | { type: 'failed'; id?: number; tag?: PreviewTag; error: string };

export interface SimplifyRunner {
  simplifyWorker(): WorkerPort<SimplifyRequest, SimplifyReply>;
}

/** Buffers to hand over with a message (every typed array has its own buffer). */
export function loadTransferables(load: SimplifyLoad): Transferable[] {
  const out = new Set<ArrayBuffer>();
  for (const m of load.meshes) for (const p of m.primitives) for (const a of [p.positions, p.indices, p.normals, p.uv0]) if (a && a.buffer instanceof ArrayBuffer) out.add(a.buffer);
  return [...out];
}
export function replyTransferables(reply: SimplifyReply): Transferable[] {
  if (reply.type !== 'preview-result') return [];
  const out = new Set<ArrayBuffer>();
  for (const m of reply.meshes) for (const p of m.primitives) if (p.indices.buffer instanceof ArrayBuffer) out.add(p.indices.buffer);
  return [...out];
}
