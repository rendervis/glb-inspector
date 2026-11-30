// What a compressed copy is allowed to differ in: the compression extension(s) it adds, and, for every primitive, how far
// its positions may move (the quantization step). Pure; reads only the ORIGINAL file's JSON and buffers. The comparison of the
// copy against these numbers is compressedGeometry.ts (called from semantics.ts).
import { accessorBounds, readFloatAccessor } from '../analysis/accessors';
import { composeTRS, multiply, type Mat4 } from '../analysis/mat4';
import type { ExpectedChanges, ExpectedGeometry, GlbSide } from './semantics';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** The extensions a compression adds. Meshopt quantizes first, so KHR_mesh_quantization comes with it. */
export const ADDED_BY_COMPRESSION: Record<'draco' | 'meshopt', readonly string[]> = {
  draco: ['KHR_draco_mesh_compression'],
  meshopt: ['EXT_meshopt_compression', 'KHR_mesh_quantization'],
};

function localMatrix(node: Json): Mat4 {
  const m = node.matrix;
  if (Array.isArray(m) && m.length === 16) return m as number[];
  const t = Array.isArray(node.translation) ? (node.translation as number[]) : [0, 0, 0];
  const r = Array.isArray(node.rotation) ? (node.rotation as number[]) : [0, 0, 0, 1];
  const s = Array.isArray(node.scale) ? (node.scale as number[]) : [1, 1, 1];
  return composeTRS(t, r, s);
}
/** Largest axis scale of a column-major matrix. */
function scaleOf(m: Mat4): number {
  let largest = 0;
  for (let c = 0; c < 3; c++) largest = Math.max(largest, Math.hypot(m[4 * c]!, m[4 * c + 1]!, m[4 * c + 2]!));
  return Number.isFinite(largest) && largest > 0 ? largest : 1;
}
/** For each mesh, the largest world scale of the nodes that use it (1 when no node does). */
export function meshWorldScales(json: Json): Map<number, number> {
  const nodes = list(json.nodes);
  const out = new Map<number, number>();
  const seen = new Set<number>();
  const visit = (i: number, parent: Mat4 | null): void => {
    if (seen.has(i) || i >= nodes.length || seen.size > 100_000) return;
    seen.add(i);
    const node = isRecord(nodes[i]) ? (nodes[i] as Json) : {};
    const local = localMatrix(node);
    const world = parent ? multiply(parent, local) : local;
    const mesh = index(node.mesh);
    if (mesh !== null) out.set(mesh, Math.max(out.get(mesh) ?? 0, scaleOf(world)));
    for (const c of list(node.children)) { const ci = index(c); if (ci !== null) visit(ci, world); }
  };
  for (const scene of list(json.scenes)) if (isRecord(scene)) for (const r of list(scene.nodes)) { const ri = index(r); if (ri !== null) visit(ri, null); }
  return out;
}
/** Bounding-box diagonal of a primitive's POSITION in its mesh space, or null when it cannot be read. */
function positionDiagonal(side: GlbSide, accessor: number): number | null {
  const bounds = accessorBounds(side.json, accessor);
  if (bounds) return Math.hypot(bounds.max[0]! - bounds.min[0]!, bounds.max[1]! - bounds.min[1]!, bounds.max[2]! - bounds.min[2]!);
  const read = readFloatAccessor(side.json, side.buffers, accessor);
  if (!read.ok || read.components < 3 || read.count === 0) return null;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < read.count; i++) for (let k = 0; k < 3; k++) { const v = read.data[i * read.components + k]!; if (v < lo[k]!) lo[k] = v; if (v > hi[k]!) hi[k] = v; }
  return Math.hypot(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!);
}
/**
 * Position tolerance in metres: (diagonal of the primitive's POSITION in mesh space x the largest world scale of the nodes
 * that use the mesh) x 2^-bits x 2.
 */
export function positionToleranceM(diagonal: number, worldScale: number, bits: number): number {
  return diagonal * worldScale * 2 ** -bits * 2;
}
/**
 * Adds the compression to the expected changes: the added extension(s) and one `{ kind: 'compressed', toleranceM }` entry per
 * primitive of the original (keyed `${mesh}/${primitive}` with the original's indices). A primitive whose positions cannot be
 * read gets no entry, so the strict comparison applies to it and flags any difference.
 */
export function withCompression(base: ExpectedChanges, original: GlbSide, compression: 'draco' | 'meshopt', quantization: { position: number; normal?: number; texCoord?: number; color?: number }): ExpectedChanges {
  const scales = meshWorldScales(original.json);
  const geometry = new Map<string, ExpectedGeometry>(base.geometry);
  list(original.json.meshes).forEach((mesh, mi) => {
    if (!isRecord(mesh)) return;
    list(mesh.primitives).forEach((prim, k) => {
      const attributes = isRecord(prim) && isRecord(prim.attributes) ? prim.attributes : null;
      const position = attributes ? index(attributes.POSITION) : null;
      if (position === null) return;
      const diagonal = positionDiagonal(original, position);
      if (diagonal === null) return;
      const step = positionToleranceM(diagonal, scales.get(mi) ?? 1, quantization.position);
      const simplified = base.geometry.get(`${mi}/${k}`);
      // Simplified and then compressed: the shape limit plus the quantization step, and kept vertices may move by the step only.
      geometry.set(`${mi}/${k}`, simplified?.kind === 'simplified' ? { kind: 'simplified', toleranceM: simplified.toleranceM + step, vertexToleranceM: step } : { kind: 'compressed', toleranceM: step });
    });
  });
  // Meshopt quantizes every mesh, which rewrites the local matrix of every node that draws one (see foldQuantizerNodes in semantics.ts).
  const quantizedNodes = compression === 'meshopt' ? list(original.json.nodes).flatMap((n, i) => (isRecord(n) && index(n.mesh) !== null ? [i] : [])) : [];
  const attributeBits = { normal: quantization.normal ?? 10, texCoord: quantization.texCoord ?? 12, color: quantization.color ?? 8 };
  return { ...base, geometry, compression, quantizedNodes: [...new Set([...(base.quantizedNodes ?? []), ...quantizedNodes])], attributeBits, addedExtensions: [...new Set([...base.addedExtensions, ...ADDED_BY_COMPRESSION[compression]])] };
}
