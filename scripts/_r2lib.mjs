// TEMPORARY driver helpers for task 30.1 (deleted afterwards).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MODEL = 'C:\\Users\\rendervis\\Downloads\\loria-gas-catalog-import (5)\\loria-gas-assets\\import\\models\\loria-gas.glb';
export const OUT = 'D:\\work\\rendervis\\GLB-Inspector\\verify-output\\round2-interactive';
mkdirSync(OUT, { recursive: true });
export const sha = (b) => createHash('sha256').update(b).digest('hex');

export const glbDoc = (bytes) => { const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength); const jl = b.readUInt32LE(12); return { json: JSON.parse(b.subarray(20, 20 + jl).toString('utf8')), b, bin: 20 + jl + 8 }; };
const SZ = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
export function readAcc(d, index) {
  const { json, b, bin } = d;
  const acc = json.accessors[index];
  if (acc.bufferView === undefined) return null;
  const view = json.bufferViews[acc.bufferView];
  if (view.extensions?.EXT_meshopt_compression) throw new Error('meshopt');
  const n = NC[acc.type], size = SZ[acc.componentType], stride = view.byteStride || n * size, out = new Float64Array(acc.count * n);
  for (let i = 0; i < acc.count; i++) for (let k = 0; k < n; k++) {
    const at = bin + (view.byteOffset || 0) + (acc.byteOffset || 0) + i * stride + k * size;
    let v;
    switch (acc.componentType) {
      case 5126: v = b.readFloatLE(at); break;
      case 5125: v = b.readUInt32LE(at); break;
      case 5123: v = b.readUInt16LE(at); break;
      case 5122: v = b.readInt16LE(at); break;
      case 5121: v = b.readUInt8(at); break;
      default: v = b.readInt8(at);
    }
    if (acc.normalized) { const m = { 5123: 65535, 5121: 255, 5122: 32767, 5120: 127 }[acc.componentType]; v = Math.max(v / m, -1); }
    out[i * n + k] = v;
  }
  return out;
}
const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
const local = (n) => {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1], [sx, sy, sz] = n.scale ?? [1, 1, 1], [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0, 2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
};
/** Per-primitive summary in node order of the default scene: { node, mesh, prim, tris, uv(Float64Array|null), uvHash, verts, material }, plus world bounds. */
export function summarize(bytes) {
  const d = glbDoc(bytes), { json } = d;
  const prims = [], min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const exts = json.extensionsUsed ?? [];
  const visit = (i, parent) => {
    const n = json.nodes[i], m = mul(parent, local(n));
    if (n.mesh !== undefined) json.meshes[n.mesh].primitives.forEach((p, pi) => {
      const posAcc = json.accessors[p.attributes.POSITION];
      let uv = null, pos = null, err = null;
      try { pos = readAcc(d, p.attributes.POSITION); const ua = p.attributes.TEXCOORD_0; uv = ua === undefined ? null : readAcc(d, ua); } catch (e) { err = e.message; }
      if (pos) for (let v = 0; v < posAcc.count; v++) { const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2]; for (let k = 0; k < 3; k++) { const w = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k]; if (w < min[k]) min[k] = w; if (w > max[k]) max[k] = w; } }
      const tris = p.indices === undefined ? posAcc.count / 3 : json.accessors[p.indices].count / 3;
      let uvr = null;
      if (uv) { let a = Infinity, b = Infinity, c = -Infinity, e = -Infinity; for (let v = 0; v < uv.length; v += 2) { a = Math.min(a, uv[v]); c = Math.max(c, uv[v]); b = Math.min(b, uv[v + 1]); e = Math.max(e, uv[v + 1]); } uvr = [a, b, c, e].map((x) => +x.toFixed(5)); }
      prims.push({ node: n.name ?? `node${i}`, mesh: n.mesh, prim: pi, tris, verts: posAcc.count, material: p.material, uvRange: uvr, uvHash: uv ? sha(Buffer.from(uv.buffer)).slice(0, 10) : null, uv, pos, err, tangentHash: p.attributes.TANGENT !== undefined ? (() => { try { return sha(Buffer.from(readAcc(d, p.attributes.TANGENT).buffer)).slice(0, 10); } catch { return 'unreadable'; } })() : null, hasTangent: p.attributes.TANGENT !== undefined, mode: p.mode ?? 4 });
    });
    for (const c of n.children ?? []) visit(c, m);
  };
  for (const r of json.scenes[json.scene ?? 0].nodes) visit(r, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return { exts, prims, tris: prims.reduce((s, p) => s + p.tris, 0), bounds: { min, max }, materials: json.materials?.length ?? 0, textures: json.textures?.length ?? 0, images: json.images?.length ?? 0, normalMaterials: (json.materials ?? []).filter((m) => m.normalTexture).length };
}
export const brief = (s) => ({ exts: s.exts, tris: s.tris, parts: s.prims.length, bounds: s.bounds.min.map((v) => +v.toFixed(4)).concat(s.bounds.max.map((v) => +v.toFixed(4))), materials: s.materials, textures: s.textures, normalMaterials: s.normalMaterials });
export { join, readFileSync, writeFileSync };

export const IDENT = { scaleU: 1, scaleV: 1, rotationDeg: 0, offsetU: 0, offsetV: 0 };
export const applyUv = ([u, v], t) => {
  const r = (t.rotationDeg * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
  const a = cos * t.scaleU, b = sin * t.scaleU, c = -sin * t.scaleV, d = cos * t.scaleV;
  return [a * u + c * v + (0.5 - (cos * 0.5 - sin * 0.5) + t.offsetU), b * u + d * v + (0.5 - (sin * 0.5 + cos * 0.5) + t.offsetV)];
};
/** Max UV error of an output primitive against the source primitive's UVs through T, matching vertices by position (simplification keeps positions). */
export function uvVsSource(out, src, T) {
  if (!out.uv || !src.uv || !out.pos || !src.pos) return { worst: NaN, unmatched: -1, verts: out.verts };
  const key = (a, i) => `${Math.round(a[i * 3] * 1e5)},${Math.round(a[i * 3 + 1] * 1e5)},${Math.round(a[i * 3 + 2] * 1e5)}`;
  const map = new Map();
  for (let i = 0; i < src.verts; i++) { const k = key(src.pos, i); const l = map.get(k); const e = [src.uv[i * 2], src.uv[i * 2 + 1]]; if (l) l.push(e); else map.set(k, [e]); }
  let worst = 0, unmatched = 0;
  for (let i = 0; i < out.verts; i++) {
    const c = map.get(key(out.pos, i));
    if (!c) { unmatched++; continue; }
    let best = Infinity;
    for (const e of c) { const w = applyUv(e, T); best = Math.min(best, Math.max(Math.abs(w[0] - out.uv[i * 2]), Math.abs(w[1] - out.uv[i * 2 + 1]))); }
    worst = Math.max(worst, best);
  }
  return { worst, unmatched, verts: out.verts };
}
export const near = (a, b, tol) => !!a && !!b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol);
export const fmtV = (v) => (v ? `(${v.map((n) => Math.round(n * 1000) / 1000).join(', ')})` : 'none');
