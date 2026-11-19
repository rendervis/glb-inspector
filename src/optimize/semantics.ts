// Semantic preservation checks. They compare the JSON and binary data of the original and the optimized GLB and never use
// the transform library, so a mistake in the library cannot hide itself. Relationships are RESOLVED before comparing
// (material -> texture -> image bytes and sampler, node -> light/camera/skin, node -> mesh), so index re-ordering is not a
// change but re-pointing is. Anything that cannot be read or resolved makes its check "not-checked", never "preserved".
//
// Cleanup (dedup of accessor and image payloads, prune of unreferenced data, explicit texture resizing) must not change:
// names, hierarchy, transforms, scenes and the default scene, material identities (which parts share a material slot)
// and their values, resolved texture/image/sampler bindings (resized images are accepted only as listed in the resize
// manifest), variants, extras, supported extension values, cameras, skins, attribute sets, morph weights, geometry data
// or animation. Items removed because nothing referenced them are reported as information, not as changes.
import { readFloatAccessor, readIndexAccessor, resolveBuffers, type Buffers } from '../analysis/accessors';
import { imageBytes as embeddedImageBytes, sniffImage } from '../analysis/images';
import { composeTRS, type Mat4 } from '../analysis/mat4';
import { parseGlbContainer } from '../glb';
import { digestBytes } from './digest';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

export interface GlbSide {
  json: Json;
  buffers: Buffers;
}

export function sideOf(buffer: ArrayBuffer): GlbSide | null {
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) return null;
  const { json, binChunk } = parsed.container;
  return { json, buffers: resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null) };
}

/** What the resize step promised: original image index -> the exact bytes that replace it. */
export interface ResizeManifestEntry { imageIndex: number; digest: string; width: number; height: number; byteLength: number }
export type ResizeManifest = readonly ResizeManifestEntry[];

export type SemanticStatus = 'preserved' | 'changed' | 'not-checked';
export interface SemanticCheck { id: string; title: string; status: SemanticStatus; details: string[] }
export interface SemanticReport {
  checks: SemanticCheck[];
  /** Items present in the original that nothing referenced, and so are absent from the copy. Information only. */
  removed: { materials: number; meshes: number; textures: number; images: number; accessors: number };
  allPreserved: boolean;
}

// ---- canonical forms ------------------------------------------------------------------------------------------------------
const round = (n: number) => Math.round(n * 1e6) / 1e6;
export function canonical(v: unknown): string {
  if (typeof v === 'number') return String(round(v));
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isRecord(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

function withoutDefaults(material: Json): Json {
  const m = structuredClone(material) as Json;
  if (m.alphaMode === 'OPAQUE') delete m.alphaMode;
  if (m.doubleSided === false) delete m.doubleSided;
  if (m.alphaMode !== 'MASK') delete m.alphaCutoff;
  if (canonical(m.emissiveFactor) === canonical([0, 0, 0])) delete m.emissiveFactor;
  const pbr = m.pbrMetallicRoughness;
  if (isRecord(pbr)) {
    if (canonical(pbr.baseColorFactor) === canonical([1, 1, 1, 1])) delete pbr.baseColorFactor;
    if (pbr.metallicFactor === 1) delete pbr.metallicFactor;
    if (pbr.roughnessFactor === 1) delete pbr.roughnessFactor;
    if (Object.keys(pbr).length === 0) delete m.pbrMetallicRoughness;
  }
  return m;
}

/** Everything that is read from one file, with memoized digests so shared data is decoded and hashed once. */
class Reader {
  private readonly accessorDigests = new Map<string, string | null>();
  private readonly imageDigests = new Map<number, string | null>();
  /** Set when something could not be read; checks that depended on it become not-checked. */
  readonly unreadable: string[] = [];
  constructor(readonly side: GlbSide, readonly role: 'original' | 'optimized', private readonly manifest: ResizeManifest) {}

  get json(): Json { return this.side.json; }

  accessor(ref: unknown, asIndex = false): string {
    const i = index(ref);
    if (i === null) return 'none';
    const key = `${i}:${asIndex}`;
    if (!this.accessorDigests.has(key)) {
      const r = asIndex ? readIndexAccessor(this.json, this.side.buffers, i) : readFloatAccessor(this.json, this.side.buffers, i);
      if (!r.ok) { this.unreadable.push(`${this.role} accessor ${i}: ${r.reason}`); this.accessorDigests.set(key, null); }
      else this.accessorDigests.set(key, `${r.count}x${r.components}:${digestBytes(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength))}`);
    }
    return this.accessorDigests.get(key) ?? `unreadable#${this.role}#${i}`; // never equal across the two files
  }

  shape(ref: unknown): string {
    const a = list(this.json.accessors)[index(ref) ?? -1];
    return isRecord(a) ? `${a.type}/${a.componentType}/${a.count}${a.normalized ? '/n' : ''}` : 'missing';
  }

  /** The image's embedded bytes, from a bufferView or an embedded data: URI (the same reader the analysis uses). */
  private imageBytes(i: number): Uint8Array | null {
    const image = list(this.json.images)[i];
    if (!isRecord(image)) return null;
    return embeddedImageBytes(this.json, this.side.buffers, {
      index: i, name: null, mimeType: typeof image.mimeType === 'string' ? image.mimeType : null,
      bufferView: index(image.bufferView), uri: typeof image.uri === 'string' ? image.uri : null,
    });
  }

  private imageDigest(i: number): string | null {
    if (!this.imageDigests.has(i)) {
      const bytes = this.imageBytes(i);
      this.imageDigests.set(i, bytes ? digestBytes(bytes) : null);
      if (!bytes) this.unreadable.push(`${this.role} image ${i} has no readable embedded bytes`);
    }
    return this.imageDigests.get(i)!;
  }

  /**
   * The identity of an image as it should be after optimization: its own bytes, unless the manifest says it was resized,
   * in which case the identity is the manifest entry. For the copy, bytes equal to a manifest entry map to that entry.
   */
  imageKey(i: number | null): string {
    if (i === null) return 'no-image';
    const d = this.imageDigest(i);
    if (d === null) return `unreadable#${this.role}#image${i}`;
    // Images are identified by CONTENT. For the original, that is the content it must have after optimization: its own
    // bytes, or exactly the bytes the resize manifest lists for it. Equal content is the same image, whatever its origin.
    if (this.role === 'original') {
      const m = this.manifest.find((e) => e.imageIndex === i);
      return `bytes:${m ? m.digest : d}`;
    }
    const m = this.manifest.find((e) => e.digest === d);
    if (m) {
      const bytes = this.imageBytes(i)!;
      const s = sniffImage(bytes);
      if (s.width !== m.width || s.height !== m.height || bytes.byteLength !== m.byteLength) return `resized-mismatch:${d}`;
    }
    return `bytes:${d}`;
  }

  sampler(i: number | null): string {
    const s = i === null ? null : list(this.json.samplers)[i];
    const r = isRecord(s) ? s : {};
    return canonical({ mag: r.magFilter ?? null, min: r.minFilter ?? null, wrapS: r.wrapS ?? 10497, wrapT: r.wrapT ?? 10497, extras: r.extras ?? null });
  }

  /** A texture reference resolved to what it really points at. */
  binding(info: Json): Json {
    const t = list(this.json.textures)[index(info.index) ?? -1];
    const tex = isRecord(t) ? t : {};
    const { index: _i, texCoord, ...rest } = info;
    return {
      ...rest,
      texCoord: texCoord ?? 0,
      image: this.imageKey(index(tex.source)),
      sampler: this.sampler(index(tex.sampler)),
      textureName: tex.name ?? null,
      textureExtras: tex.extras ?? null,
    };
  }

  /** A material's full content with every texture reference resolved. */
  material(i: number | null): string {
    if (i === null) return 'none';
    const raw = list(this.json.materials)[i];
    if (!isRecord(raw)) return 'missing';
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (!isRecord(v)) return v;
      const out: Json = {};
      for (const [k, child] of Object.entries(v)) out[k] = k.endsWith('Texture') && isRecord(child) && index(child.index) !== null ? walk(this.binding(child)) : walk(child);
      return out;
    };
    return canonical(walk(withoutDefaults(raw)));
  }
}

interface Walked { node: number; path: string; local: Mat4 }
function localMatrix(node: Json): Mat4 {
  const m = node.matrix;
  if (Array.isArray(m) && m.length === 16) return m as number[];
  const t = Array.isArray(node.translation) ? (node.translation as number[]) : [0, 0, 0];
  const r = Array.isArray(node.rotation) ? (node.rotation as number[]) : [0, 0, 0, 1];
  const s = Array.isArray(node.scale) ? (node.scale as number[]) : [1, 1, 1];
  return composeTRS(t, r, s);
}

/** Depth-first walk of every scene, in scene and child order, guarded against cycles. Node identity = its name path. */
function walk(json: Json): Walked[] {
  const nodes = list(json.nodes);
  const out: Walked[] = [];
  const seen = new Set<number>();
  const visit = (i: number, path: string[]) => {
    if (seen.has(i) || i >= nodes.length || out.length > 100_000) return;
    seen.add(i);
    const n = isRecord(nodes[i]) ? (nodes[i] as Json) : {};
    const here = [...path, typeof n.name === 'string' ? n.name : '<unnamed>'];
    out.push({ node: i, path: here.join('/'), local: localMatrix(n) });
    for (const c of list(n.children)) { const ci = index(c); if (ci !== null) visit(ci, here); }
  };
  for (const scene of list(json.scenes)) if (isRecord(scene)) for (const r of list(scene.nodes)) { const ri = index(r); if (ri !== null) visit(ri, []); }
  return out;
}

interface Prim { path: string; node: number; mesh: number; prim: Json }
function primitives(json: Json, walked: Walked[]): Prim[] {
  const meshes = list(json.meshes);
  const nodes = list(json.nodes);
  const out: Prim[] = [];
  for (const w of walked) {
    const node = nodes[w.node];
    const mi = isRecord(node) ? index(node.mesh) : null;
    const mesh = mi === null ? null : meshes[mi];
    if (mi === null || !isRecord(mesh)) continue;
    list(mesh.primitives).forEach((p, k) => { if (isRecord(p)) out.push({ path: `${w.path}#${k}`, node: w.node, mesh: mi, prim: p }); });
  }
  return out;
}

/** Turns a sequence of indices into first-seen class ids: [5, 2, 5, 9] -> [0, 1, 0, 2]. Equal iff the same things are shared. */
function partition(values: Array<number | null>): string[] {
  const ids = new Map<number, number>();
  return values.map((v) => { if (v === null) return '-'; if (!ids.has(v)) ids.set(v, ids.size); return String(ids.get(v)); });
}

const diff = (a: string[], b: string[], limit = 5): string[] => {
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length) && out.length < limit; i++) if (a[i] !== b[i]) out.push(`#${i}: was ${short(a[i])} now ${short(b[i])}`);
  if (a.length !== b.length) out.push(`count ${a.length} -> ${b.length}`);
  return out;
};
const short = (s: string | undefined) => (s === undefined ? '(missing)' : s.length > 160 ? `${s.slice(0, 157)}...` : s);

export function compareSemantics(original: GlbSide, optimized: GlbSide, manifest: ResizeManifest = []): SemanticReport {
  const A = new Reader(original, 'original', manifest), B = new Reader(optimized, 'optimized', manifest);
  const wa = walk(A.json), wb = walk(B.json);
  const pa = primitives(A.json, wa), pb = primitives(B.json, wb);
  const checks: SemanticCheck[] = [];
  /** Runs one comparison; if it read something unreadable it is not-checked, whatever the strings say. */
  const check = (id: string, title: string, lines: (r: Reader, w: Walked[], p: Prim[]) => string[]) => {
    const before = [A.unreadable.length, B.unreadable.length];
    const a = lines(A, wa, pa), b = lines(B, wb, pb);
    const problems = [...A.unreadable.slice(before[0]), ...B.unreadable.slice(before[1])];
    if (problems.length > 0) { checks.push({ id, title, status: 'not-checked', details: problems.slice(0, 3) }); return; }
    const d = diff(a, b);
    checks.push({ id, title, status: d.length === 0 ? 'preserved' : 'changed', details: d });
  };
  const nodeOf = (r: Reader, i: number) => (isRecord(list(r.json.nodes)[i]) ? (list(r.json.nodes)[i] as Json) : {});
  const meshOf = (r: Reader, i: number) => (isRecord(list(r.json.meshes)[i]) ? (list(r.json.meshes)[i] as Json) : {});

  check('hierarchy', 'Node names and hierarchy', (_r, w) => w.map((x) => x.path));
  // Transforms are compared as matrices, because the library may write a matrix as translation/rotation/scale.
  const transformDetails: string[] = [];
  wa.forEach((w, i) => { const o = wb[i]; if (o && w.local.some((v, k) => Math.abs(v - (o.local[k] ?? NaN)) > 1e-6)) transformDetails.push(`${w.path} moved`); });
  checks.push({ id: 'transforms', title: 'Node transforms', status: transformDetails.length ? 'changed' : 'preserved', details: transformDetails.slice(0, 5) });

  check('scenes', 'Scenes and the default scene', (r) => {
    const scenes = list(r.json.scenes);
    const names = scenes.map((s, i) => {
      const sc = isRecord(s) ? s : {};
      const roots = list(sc.nodes).map((n) => { const ni = index(n); const node = ni === null ? {} : nodeOf(r, ni); return typeof node.name === 'string' ? node.name : '<unnamed>'; });
      return `scene ${i} "${typeof sc.name === 'string' ? sc.name : ''}": ${roots.join(',')}`;
    });
    const def = index(r.json.scene) ?? (scenes.length > 0 ? 0 : null);
    return [`default: ${def === null ? 'none' : names[def] ?? 'missing'}`, ...names];
  });

  check('parts', 'Separate parts (which nodes share a mesh)', (r, _w, p) => {
    const nodes = list(r.json.nodes);
    const meshOfNode = _w.map((w) => (isRecord(nodes[w.node]) ? index((nodes[w.node] as Json).mesh) : null));
    const names = _w.map((w) => { const mi = meshOfNode[_w.indexOf(w)]; const m = mi === null ? null : meshOf(r, mi); return m && typeof m.name === 'string' ? m.name : mi === null ? '-' : '<unnamed>'; });
    void p;
    return partition(meshOfNode).map((c, i) => `${_w[i]!.path}: part ${c} ${names[i]}`);
  });

  check('material-identity', 'Material slots stay separate (equal names or values are not merged)', (r, _w, p) => {
    const used: Array<number | null> = p.map((x) => index(x.prim.material));
    for (const x of p) {
      const e = isRecord(x.prim.extensions) && isRecord(x.prim.extensions.KHR_materials_variants) ? x.prim.extensions.KHR_materials_variants : null;
      if (e) for (const m of list(e.mappings)) if (isRecord(m)) used.push(index(m.material));
    }
    void r;
    return partition(used);
  });

  check('materials', 'Material values and texture bindings (image, sampler, UV set, transform)', (r, _w, p) => p.map((x) => `${x.path} -> ${r.material(index(x.prim.material))}`));

  check('variants', 'Material variants', (r, _w, p) => {
    const ext = isRecord(r.json.extensions) && isRecord(r.json.extensions.KHR_materials_variants) ? r.json.extensions.KHR_materials_variants : null;
    const names = ext ? list(ext.variants).map((v) => (isRecord(v) && typeof v.name === 'string' ? v.name : '<unnamed>')) : [];
    return [`variants: ${names.join(',')}`, ...p.map((x) => {
      const e = isRecord(x.prim.extensions) && isRecord(x.prim.extensions.KHR_materials_variants) ? x.prim.extensions.KHR_materials_variants : null;
      const maps = e ? list(e.mappings).filter(isRecord).map((m) => `${r.material(index(m.material))}=>${list(m.variants).map((v) => names[index(v) ?? -1] ?? '?').sort().join('|')}`).sort() : [];
      return `${x.path}: ${maps.join(' ; ')}`;
    })];
  });

  check('extras', 'Extras (custom data)', (r, w, p) => {
    const out: string[] = [`file: ${canonical(r.json.extras ?? null)}`, `asset: ${canonical(isRecord(r.json.asset) ? { extras: r.json.asset.extras ?? null, copyright: r.json.asset.copyright ?? null } : null)}`];
    list(r.json.scenes).forEach((s, i) => { if (isRecord(s) && s.extras !== undefined) out.push(`scene ${i}: ${canonical(s.extras)}`); });
    for (const x of w) { const n = nodeOf(r, x.node); if (n.extras !== undefined) out.push(`node ${x.path}: ${canonical(n.extras)}`); }
    for (const x of p) {
      const m = meshOf(r, x.mesh);
      if (m.extras !== undefined) out.push(`mesh of ${x.path}: ${canonical(m.extras)}`);
      if (x.prim.extras !== undefined) out.push(`primitive ${x.path}: ${canonical(x.prim.extras)}`);
      const mat = list(r.json.materials)[index(x.prim.material) ?? -1];
      if (isRecord(mat) && mat.extras !== undefined) out.push(`material of ${x.path}: ${canonical(mat.extras)}`);
    }
    list(r.json.animations).forEach((a) => { if (isRecord(a) && a.extras !== undefined) out.push(`animation ${typeof a.name === 'string' ? a.name : '<unnamed>'}: ${canonical(a.extras)}`); });
    return out;
  });

  check('extensions', 'Supported extension values (lights and others)', (r, w) => {
    const lights = isRecord(r.json.extensions) && isRecord(r.json.extensions.KHR_lights_punctual) ? list(r.json.extensions.KHR_lights_punctual.lights) : [];
    const out: string[] = [];
    for (const x of w) {
      const n = nodeOf(r, x.node);
      if (!isRecord(n.extensions)) continue;
      const resolved: Json = {};
      for (const [k, v] of Object.entries(n.extensions)) resolved[k] = k === 'KHR_lights_punctual' && isRecord(v) ? { light: lights[index(v.light) ?? -1] ?? 'missing' } : v;
      out.push(`node ${x.path}: ${canonical(resolved)}`);
    }
    if (isRecord(r.json.extensions)) for (const [k, v] of Object.entries(r.json.extensions)) if (k !== 'KHR_lights_punctual' && k !== 'KHR_materials_variants') out.push(`root ${k}: ${canonical(v)}`);
    // every extension still in use must still be declared
    const declared = new Set(list(r.json.extensionsUsed).filter((x): x is string => typeof x === 'string'));
    const usedNames = new Set<string>();
    const scan = (v: unknown, d = 0): void => { if (d > 20) return; if (Array.isArray(v)) v.forEach((x) => scan(x, d + 1)); else if (isRecord(v)) for (const [k, c] of Object.entries(v)) { if (k === 'extensions' && isRecord(c)) Object.keys(c).forEach((n) => usedNames.add(n)); scan(c, d + 1); } };
    scan({ nodes: r.json.nodes, meshes: r.json.meshes, materials: r.json.materials, extensions: r.json.extensions });
    out.push(`declared: ${[...usedNames].sort().map((n) => `${n}${declared.has(n) ? '' : ' (NOT DECLARED)'}`).join(',')}`);
    return out;
  });

  check('attachments', 'Cameras and skins', (r, w) => {
    const pathOf = new Map(w.map((x) => [x.node, x.path]));
    return w.flatMap((x) => {
      const n = nodeOf(r, x.node);
      const lines: string[] = [];
      const ci = index(n.camera);
      if (ci !== null) lines.push(`camera at ${x.path}: ${canonical(list(r.json.cameras)[ci] ?? 'missing')}`);
      const si = index(n.skin);
      if (si !== null) {
        const skin = isRecord(list(r.json.skins)[si]) ? (list(r.json.skins)[si] as Json) : {};
        lines.push(`skin at ${x.path}: joints ${list(skin.joints).map((j) => pathOf.get(index(j) ?? -1) ?? '?').join(',')} skeleton ${pathOf.get(index(skin.skeleton) ?? -1) ?? 'none'} ibm ${r.accessor(skin.inverseBindMatrices)}`);
      }
      return lines;
    });
  });

  check('attributes', 'UV sets, normals, tangents and other vertex attributes', (r, _w, p) => p.map((x) => {
    const a = isRecord(x.prim.attributes) ? x.prim.attributes : {};
    const targets = list(x.prim.targets).map((t) => (isRecord(t) ? Object.keys(t).sort().map((k) => `${k}:${r.shape(t[k])}`).join(',') : ''));
    return `${x.path} ${Object.keys(a).sort().map((k) => `${k}:${r.shape(a[k])}`).join(' ')} idx:${x.prim.indices === undefined ? 'none' : r.shape(x.prim.indices)} mode:${x.prim.mode ?? 4} targets:[${targets.join(';')}]`;
  }));

  check('weights', 'Morph target weights', (r, w, p) => [
    ...w.map((x) => nodeOf(r, x.node)).map((n, i) => (n.weights !== undefined ? `node ${w[i]!.path}: ${canonical(n.weights)}` : '')).filter(Boolean),
    ...p.filter((x, i, all) => all.findIndex((y) => y.mesh === x.mesh) === i).map((x) => `mesh of ${x.path}: ${canonical(meshOf(r, x.mesh).weights ?? null)}`),
  ]);

  check('geometry', 'Geometry data', (r, _w, p) => p.map((x) => {
    const a = isRecord(x.prim.attributes) ? x.prim.attributes : {};
    const targets = list(x.prim.targets).map((t) => (isRecord(t) ? Object.keys(t).sort().map((k) => `${k}=${r.accessor(t[k])}`).join(',') : ''));
    return `${x.path} ${Object.keys(a).sort().map((k) => `${k}=${r.accessor(a[k])}`).join(' ')} idx=${x.prim.indices === undefined ? 'none' : r.accessor(x.prim.indices, true)} t=[${targets.join(';')}]`;
  }));

  check('animation', 'Animation', (r, w) => {
    const pathOf = new Map(w.map((x) => [x.node, x.path]));
    return list(r.json.animations).filter(isRecord).map((a) => {
      const samplers = list(a.samplers).filter(isRecord);
      const channels = list(a.channels).filter(isRecord).map((c) => {
        const t = isRecord(c.target) ? c.target : {};
        const s = samplers[index(c.sampler) ?? -1];
        return `${pathOf.get(index(t.node) ?? -1) ?? '?'}.${t.path} ${isRecord(s) ? `${s.interpolation ?? 'LINEAR'} in=${r.accessor(s.input)} out=${r.accessor(s.output)}` : 'no sampler'}`;
      });
      return `${typeof a.name === 'string' ? a.name : '<unnamed>'}: ${channels.join(' | ')}`;
    });
  });

  const count = (r: Reader, key: string) => list(r.json[key]).length;
  const removed = {
    materials: Math.max(0, count(A, 'materials') - count(B, 'materials')),
    meshes: Math.max(0, count(A, 'meshes') - count(B, 'meshes')),
    textures: Math.max(0, count(A, 'textures') - count(B, 'textures')),
    images: Math.max(0, count(A, 'images') - count(B, 'images')),
    accessors: Math.max(0, count(A, 'accessors') - count(B, 'accessors')),
  };
  return { checks, removed, allPreserved: checks.every((c) => c.status === 'preserved') };
}

/** Used when the original or the copy cannot be read: nothing is claimed as preserved. */
export function unreadableReport(reason: string): SemanticReport {
  return {
    checks: [{ id: 'readable', title: 'Both files could be compared', status: 'not-checked', details: [reason] }],
    removed: { materials: 0, meshes: 0, textures: 0, images: 0, accessors: 0 },
    allPreserved: false,
  };
}

/** Compare two GLB files given as bytes (what the worker does). */
export function compareBuffers(original: ArrayBuffer, optimized: ArrayBuffer, manifest: ResizeManifest = []): SemanticReport {
  const a = sideOf(original), b = sideOf(optimized);
  return a && b ? compareSemantics(a, b, manifest) : unreadableReport('One of the two files could not be read for comparison.');
}