/**
 * The logic of the Edit mode simplify worker as a pure message handler (no Worker, no DOM), so Node tests can drive it.
 * A new preview request supersedes older ones: the generation counter is bumped when a request arrives, and a running
 * preview checks it between primitives (after yielding so that the next message can be received) and drops its result.
 */
import { limitValue, formatLimit } from '../safety/limits';
import { prepareDeviationSurface, shapeDeviation, type PreparedSurface } from './shapeDeviation';
import { MIN_RATIO, simplifyPrimitive, warmWholeParts, type MeshoptSimplifierLike } from './simplify';
import type { SimplifyLoadMesh, SimplifyPreviewMesh, SimplifyReply, SimplifyRequest, SimplifySkippedPrimitive } from './simplifyProtocol';

export interface SimplifyCoreOptions {
  /** Lets the host receive the next message between primitives. Default: a macrotask turn. */
  yieldTurn?: () => Promise<void>;
  now?: () => number;
  /** Test override of the `editModeMaxTriangles` hard limit. */
  maxTriangles?: number;
}

export interface SimplifyCore {
  /** Resolves with the reply to post, or null when there is nothing to post (cancel, or a superseded preview). */
  handle(message: SimplifyRequest): Promise<SimplifyReply | null>;
}

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const triangleCount = (indices: Uint32Array): number => Math.floor(indices.length / 3);

export function createSimplifyCore(simplifier: MeshoptSimplifierLike, options: SimplifyCoreOptions = {}): SimplifyCore {
  const yieldTurn = options.yieldTurn ?? macrotask;
  const now = options.now ?? (() => performance.now());
  let generation = 0;
  let meshes = new Map<number, SimplifyLoadMesh>();
  let skipped: SimplifySkippedPrimitive[] = [];
  let fixedTriangles = 0;
  /** Per loaded primitive: its world-scaled positions and the deviation work on the original surface, built on first use. */
  let originals = new WeakMap<object, PreparedSurface>();
  const originalOf = (p: SimplifyLoadMesh['primitives'][number], worldScale: number): PreparedSurface => {
    let got = originals.get(p);
    if (!got) {
      const scaled = new Float32Array(p.positions.length);
      for (let i = 0; i < scaled.length; i++) scaled[i] = p.positions[i]! * worldScale;
      got = prepareDeviationSurface({ positions: scaled, indices: p.indices });
      originals.set(p, got);
    }
    return got;
  };

  const eligible = (m: SimplifyLoadMesh) => m.primitives.filter((p) => p.skipped === undefined && p.indices.length >= 3);
  const eligibleOf = (m: SimplifyLoadMesh): number => eligible(m).reduce((n, p) => n + triangleCount(p.indices), 0);

  function load(message: Extract<SimplifyRequest, { type: 'load' }>): SimplifyReply {
    const max = options.maxTriangles ?? limitValue('editModeMaxTriangles');
    const total = message.meshes.reduce((n, m) => n + eligibleOf(m), 0);
    meshes = new Map();
    originals = new WeakMap();
    skipped = [];
    fixedTriangles = 0;
    if (total > max) {
      return { type: 'load-refused', reason: `Edit detail is not available: this model has ${total.toLocaleString('en-US')} triangles to simplify, more than the limit of ${formatLimit('editModeMaxTriangles', max)} (editModeMaxTriangles).` };
    }
    fixedTriangles = message.fixedTriangles;
    for (const m of message.meshes) {
      meshes.set(m.mesh, m);
      for (const p of eligible(m)) warmWholeParts(p.indices, p.positions); // once here, not on the first slider move
      for (const p of m.primitives) if (p.skipped !== undefined) skipped.push({ mesh: m.mesh, prim: p.prim, reason: p.skipped });
    }
    const rendered = fixedTriangles + [...meshes.values()].reduce((n, m) => n + eligibleOf(m) * m.drawCount, 0);
    return { type: 'loaded', renderedTriangles: rendered, eligibleTriangles: total, skipped };
  }

  async function preview(message: Extract<SimplifyRequest, { type: 'preview' }>, mine: number): Promise<SimplifyReply | null> {
    const started = now();
    const { id } = message;
    const echo = message.tag ? { tag: message.tag } : {};
    if (meshes.size === 0 && skipped.length === 0) return { type: 'failed', id, ...echo, error: 'No model is loaded for editing.' };
    if (!(message.ratio >= MIN_RATIO - 1e-9 && message.ratio <= 1)) return { type: 'failed', id, ...echo, error: `The detail level must be between ${MIN_RATIO * 100}% and 100%.` };
    const ratio = Math.min(1, Math.max(MIN_RATIO, message.ratio));
    const target = message.target;
    let chosen: SimplifyLoadMesh[];
    if (target.kind === 'model') chosen = [...meshes.values()].filter((m) => eligible(m).length > 0);
    else {
      const m = meshes.get(target.mesh);
      if (!m) return { type: 'failed', id, ...echo, error: `Mesh ${target.mesh} is not part of the loaded model.` };
      if (eligible(m).length === 0) {
        const why = m.primitives.find((p) => p.skipped !== undefined)?.skipped ?? 'it has no triangles';
        return { type: 'failed', id, ...echo, error: `Mesh ${target.mesh} cannot be simplified: ${why}.` };
      }
      chosen = [m];
    }

    const before = fixedTriangles + [...meshes.values()].reduce((n, m) => n + eligibleOf(m) * m.drawCount, 0);
    let removedRendered = 0;
    let max = 0;
    let p99 = 0;
    const out: SimplifyPreviewMesh[] = [];
    for (const m of chosen) {
      const prims: SimplifyPreviewMesh['primitives'] = [];
      for (const p of eligible(m)) {
        await yieldTurn();
        if (mine !== generation) return null;
        const from = triangleCount(p.indices);
        const r = simplifyPrimitive({ positions: p.positions, indices: p.indices, ...(p.normals ? { normals: p.normals } : {}), ...(p.uv0 ? { uvs: [p.uv0] } : {}), worldScale: m.worldScale }, ratio, simplifier);
        if (r.triangles >= from || r.triangles === 0) { prims.push({ prim: p.prim, indices: p.indices.slice() }); continue; }
        const original = originalOf(p, m.worldScale);
        const d = shapeDeviation(original.surface, { positions: original.surface.positions, indices: r.indices }, { vertices: false }, original); // live: fast
        max = Math.max(max, d.maxM);
        p99 = Math.max(p99, d.p99M);
        removedRendered += (from - r.triangles) * m.drawCount;
        prims.push({ prim: p.prim, indices: r.indices });
      }
      out.push({ mesh: m.mesh, primitives: prims });
    }
    if (mine !== generation) return null;
    return { type: 'preview-result', id, ...echo, meshes: out, triangles: { before, after: before - removedRendered }, deviationM: { max, p99 }, ms: Math.round(now() - started) };
  }

  return {
    async handle(message) {
      if (message.type === 'load') { generation++; return load(message); }
      if (message.type === 'cancel') { generation++; return null; }
      const mine = ++generation;
      try {
        return await preview(message, mine);
      } catch (e) {
        return mine === generation ? { type: 'failed', id: message.id, ...(message.tag ? { tag: message.tag } : {}), error: e instanceof Error ? e.message : String(e) } : null;
      }
    },
  };
}
