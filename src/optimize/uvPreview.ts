// Live UV preview: writes the transformed UVs into the working preview's Three.js geometry so the Material view and the
// UV checker show the change before Apply. Each target geometry gets its own copy of the UV attribute (so attributes
// shared with other meshes are never touched), and restore() puts the original attribute object back. Only the preview
// scene is touched; the exported document and the original model are never reachable from here.
import { BufferAttribute, type BufferGeometry, type Object3D } from 'three';
import { tangentsAfterUvEdit } from './transform/tangentFrame';
import { isFiniteTransform, uvMatrix, UV_CENTRE, type UvTransform } from './uvEdit';

interface Entry {
  geometry: BufferGeometry;
  original: BufferAttribute | import('three').InterleavedBufferAttribute;
  /** Untransformed UVs, 2 floats per vertex. */
  base: Float32Array;
  copy: BufferAttribute;
  /** Present only when the geometry already has a 4-component tangent attribute and a normal; never added otherwise. */
  tangent?: { original: BufferAttribute | import('three').InterleavedBufferAttribute; base: Float32Array; copy: BufferAttribute; normal: BufferAttribute | import('three').InterleavedBufferAttribute };
}

export interface UvPreview {
  /** Starts (or retargets) the preview on these objects; restores any previous targets first. Returns how many geometries were affected. */
  begin(objects: readonly Object3D[]): number;
  /** Writes the transform into the target geometries. Returns false (and leaves the preview unchanged) for a non-finite transform. */
  update(transform: UvTransform): boolean;
  /** Puts the original UV attributes back. Safe to call repeatedly. */
  restore(): void;
  readonly active: boolean;
}

/** Same rule as the export (tangentsAfterUvEdit): derived from the geometry and the edited UVs; kept when the map keeps directions. */
function rewriteTangents(e: Entry, m: ReturnType<typeof uvMatrix>): void {
  const t = e.tangent!;
  const count = t.original.count;
  const pos = e.geometry.getAttribute('position');
  if (!pos || pos.count !== count) { (t.copy.array as Float32Array).set(t.base); t.copy.needsUpdate = true; return; }
  const positions = new Float64Array(count * 3), normals = new Float64Array(count * 3);
  for (let v = 0; v < count; v++) {
    positions[v * 3] = pos.getX(v); positions[v * 3 + 1] = pos.getY(v); positions[v * 3 + 2] = pos.getZ(v);
    normals[v * 3] = t.normal.getX(v); normals[v * 3 + 1] = t.normal.getY(v); normals[v * 3 + 2] = t.normal.getZ(v);
  }
  const index = e.geometry.getIndex();
  const geometry = { positions, positionStride: 3, normals, normalStride: 3, uvs: e.base, indices: index ? Array.from({ length: index.count }, (_, i) => index.getX(i)) : null, vertexCount: count };
  const next = tangentsAfterUvEdit(m, geometry, e.copy.array as Float32Array, t.base);
  (t.copy.array as Float32Array).set(next ?? t.base);
  t.copy.needsUpdate = true;
}

export function createUvPreview(options: { attribute?: string; centre?: readonly [number, number] } = {}): UvPreview {
  const name = options.attribute ?? 'uv';
  const centre = options.centre ?? UV_CENTRE;
  let entries: Entry[] = [];

  const restore = (): void => {
    for (const e of entries) {
      e.geometry.setAttribute(name, e.original as BufferAttribute);
      if (e.tangent) e.geometry.setAttribute('tangent', e.tangent.original as BufferAttribute);
    }
    entries = [];
  };

  return {
    begin(objects) {
      restore();
      const seen = new Set<BufferGeometry>();
      for (const object of objects) {
        const geometry = (object as Object3D & { geometry?: BufferGeometry }).geometry;
        if (!geometry || seen.has(geometry)) continue;
        seen.add(geometry);
        const original = geometry.getAttribute(name);
        if (!original || original.itemSize < 2) continue;
        const base = new Float32Array(original.count * 2);
        for (let i = 0; i < original.count; i++) {
          base[i * 2] = original.getX(i);
          base[i * 2 + 1] = original.getY(i);
        }
        const copy = new BufferAttribute(new Float32Array(base), 2);
        geometry.setAttribute(name, copy);
        const entry: Entry = { geometry, original, base, copy };
        const tOrig = geometry.getAttribute('tangent');
        const normal = geometry.getAttribute('normal');
        if (tOrig && normal && tOrig.itemSize === 4 && normal.count === tOrig.count) {
          const tBase = new Float32Array(tOrig.count * 4);
          for (let i = 0; i < tOrig.count; i++) {
            tBase[i * 4] = tOrig.getX(i);
            tBase[i * 4 + 1] = tOrig.getY(i);
            tBase[i * 4 + 2] = tOrig.getZ(i);
            tBase[i * 4 + 3] = tOrig.getW(i);
          }
          const tCopy = new BufferAttribute(new Float32Array(tBase), 4);
          geometry.setAttribute('tangent', tCopy);
          entry.tangent = { original: tOrig, base: tBase, copy: tCopy, normal };
        }
        entries.push(entry);
      }
      return entries.length;
    },
    update(transform) {
      if (!isFiniteTransform(transform)) return false;
      const { a, b, c, d, tx, ty } = uvMatrix(transform, centre);
      for (const e of entries) {
        const src = e.base;
        const out = e.copy.array as Float32Array;
        for (let i = 0; i + 1 < src.length; i += 2) {
          const u = src[i]!;
          const v = src[i + 1]!;
          out[i] = a * u + c * v + tx;
          out[i + 1] = b * u + d * v + ty;
        }
        e.copy.needsUpdate = true;
        if (e.tangent) rewriteTangents(e, uvMatrix(transform, centre));
      }
      return true;
    },
    restore,
    get active() { return entries.length > 0; },
  };
}
