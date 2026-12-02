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
import { composeTRS, multiply, type Mat4 } from '../analysis/mat4';
import { compareCompressedPrimitive, EXACT_ATTRIBUTE_BITS, type AttributeBits, type CompressedStats } from './compressedGeometry';
import { parseGlbContainer } from '../glb';
import { digestBytes } from './digest';
import { applyMatrixToArray, expectedTangentsAfterUvEdit, type UvMatrix } from './uvEdit';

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

/** An image the optimizer promised to replace: original image index -> the exact bytes (and MIME type) that replace it. */
export interface ExpectedImage { imageIndex: number; digest: string; width: number; height: number; byteLength: number; mimeType: string }
/** A primitive whose geometry changes by design. */
export interface ExpectedGeometry {
  kind: 'simplified' | 'compressed';
  /** The largest two-way shape change allowed (metres, in the original scene). */
  toleranceM: number;
  /** 'simplified' and also compressed: how far a kept vertex may move (the quantization step). Absent: kept vertices must be unchanged. */
  vertexToleranceM?: number;
  /** Faces turned (orientFaces): a copy normal may also be the exact negation of the original one. */
  normalsMayFlip?: boolean;
}
/** One primitive whose TEXCOORD_n was rewritten by a UV edit (Requirement 7.13). */
export interface ExpectedUvEdit {
  /** `${mesh}/${primitive}` using the ORIGINAL file's indices. */
  key: string;
  /** The UV set n: only TEXCOORD_n of this primitive may differ. */
  uvSet: number;
  /** The exact affine map that was baked into the UVs: (u, v) -> (a*u + c*v + tx, b*u + d*v + ty). */
  matrix: UvMatrix;
  /** Largest allowed difference per UV component between the baked value and the original with `matrix` applied. */
  toleranceUv: number;
  /** True when the accessor was split off from one shared with other primitives (those must stay exact). */
  splitAccessor: boolean;
}
/** One primitive whose TANGENT was rewritten because its TEXCOORD_n was edited (Requirement 15.4). */
export interface ExpectedTangentRewrite {
  /** `${mesh}/${primitive}` using the ORIGINAL file's indices. */
  key: string;
  /** The UV set whose edit caused the rewrite. */
  uvSet: number;
  /** The UV map; the expected tangent is derived from the original geometry and the original UVs mapped through it (expectedTangentsAfterUvEdit). */
  matrix: UvMatrix;
  /** Largest allowed difference per component between the written tangent and the recomputed one (float32 rounding). */
  toleranceTangent: number;
}
/** Everything the copy is allowed to differ in, and how much. Anything not listed must be exactly as in the original. */
export interface ExpectedChanges {
  images: readonly ExpectedImage[];
  /** Keyed by `${mesh}/${primitive}` using the ORIGINAL file's mesh and primitive indices. */
  geometry: ReadonlyMap<string, ExpectedGeometry>;
  /** Root nodes (original indices) moved to t' = factor*t + offset, scaled by factor. */
  placement: { factor: number; offset: [number, number, number]; roots: readonly number[] } | null;
  /** Baked UV edits, one entry per rewritten primitive and UV set. Anything else in the UVs must be exactly as in the original. */
  uv: readonly ExpectedUvEdit[];
  /** Rewritten TANGENTs of UV-edited primitives (one entry per primitive). Any other TANGENT difference fails the copy. */
  tangents?: readonly ExpectedTangentRewrite[];
  compression: 'draco' | 'meshopt' | null;
  /** Extensions the copy may add (for example EXT_texture_webp, KHR_draco_mesh_compression). */
  addedExtensions: readonly string[];
  /**
   * Original node indices that use a mesh Meshopt quantized. glTF-Transform's quantize() writes the dequantization (scale and
   * offset) into the node that draws the mesh, so the LOCAL transform of these nodes may differ; nothing else may move
   * (their descendants' world matrices are checked) and the world-space geometry check must pass.
   */
  quantizedNodes?: readonly number[];
  /** Quantization bits of the written attributes (defaults: normal 10, texCoord 12, colour 8). */
  attributeBits?: AttributeBits;
}
export const NO_CHANGES: ExpectedChanges = { images: [], geometry: new Map(), placement: null, uv: [], tangents: [], compression: null, addedExtensions: [] };
/** What the transform reports about the images it replaced (structurally typed so this file never imports the transform). */
export interface ReplacedImageReport { index: number; toBytes: number; toSize: [number, number]; toMime: string; digest: string }
/**
 * The expected changes of a run that replaced images, built from the transform's report. The digest of each replacement is
 * of the bytes that were written (the caller hashes them); EXT_texture_webp is listed as an addition exactly when a WebP
 * image was written.
 */
export function expectedFromTransformReport(replaced: readonly ReplacedImageReport[]): ExpectedChanges {
  return {
    ...NO_CHANGES,
    images: replaced.map((r) => ({ imageIndex: r.index, digest: r.digest, width: r.toSize[0], height: r.toSize[1], byteLength: r.toBytes, mimeType: r.toMime })),
    addedExtensions: replaced.some((r) => r.toMime === 'image/webp') ? ['EXT_texture_webp'] : [],
  };
}
/** The changes of a resize-only run. */
export function expectedFromResizeManifest(images: readonly ExpectedImage[]): ExpectedChanges { return { ...NO_CHANGES, images }; }

/** The expected local matrix of a moved root: T(offset) * S(factor) * M (column-major). Equals t' = f*t + offset, s' = f*s for TRS nodes. */
export function placedMatrix(m: Mat4, factor: number, offset: readonly number[]): Mat4 {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) {
    const w = m[4 * c + 3]!;
    for (let r = 0; r < 3; r++) out[4 * c + r] = factor * m[4 * c + r]! + (offset[r] ?? 0) * w;
    out[4 * c + 3] = w;
  }
  return out;
}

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
  // glTF defaults that the writer (glTF-Transform) omits: an explicit normal scale 1 or occlusion strength 1 is the same material.
  if (isRecord(m.normalTexture) && m.normalTexture.scale === 1) delete m.normalTexture.scale;
  if (isRecord(m.occlusionTexture) && m.occlusionTexture.strength === 1) delete m.occlusionTexture.strength;
  // More defaults the writer omits: texCoord 0 on a texture reference, and empty extensions / extras objects.
  const empty = (o: Json, k: string) => { if (isRecord(o[k]) && Object.keys(o[k] as Json).length === 0) delete o[k]; };
  const tidyRef = (r: unknown) => { if (!isRecord(r)) return; if (r.texCoord === 0) delete r.texCoord; empty(r, 'extensions'); empty(r, 'extras'); };
  for (const k of ['normalTexture', 'occlusionTexture', 'emissiveTexture']) tidyRef(m[k]);
  // Material extensions: the writer spells out their default values (e.g. clearcoatRoughnessFactor 0). A default written or
  // omitted is the same material, so both are compared without them. Values that differ from the default still count.
  const EXT_DEFAULTS: Record<string, Record<string, unknown>> = {
    KHR_materials_clearcoat: { clearcoatFactor: 0, clearcoatRoughnessFactor: 0 },
    KHR_materials_sheen: { sheenColorFactor: [0, 0, 0], sheenRoughnessFactor: 0 },
    KHR_materials_transmission: { transmissionFactor: 0 },
    KHR_materials_volume: { thicknessFactor: 0, attenuationColor: [1, 1, 1] },
    KHR_materials_ior: { ior: 1.5 },
    KHR_materials_specular: { specularFactor: 1, specularColorFactor: [1, 1, 1] },
    KHR_materials_emissive_strength: { emissiveStrength: 1 },
    KHR_materials_iridescence: { iridescenceFactor: 0, iridescenceIor: 1.3, iridescenceThicknessMinimum: 100, iridescenceThicknessMaximum: 400 },
    KHR_materials_anisotropy: { anisotropyStrength: 0, anisotropyRotation: 0 },
    KHR_materials_dispersion: { dispersion: 0 },
  };
  if (isRecord(m.extensions)) for (const [name, ext] of Object.entries(m.extensions as Json)) {
    if (!isRecord(ext)) continue;
    for (const [k, d] of Object.entries(EXT_DEFAULTS[name] ?? {})) if (canonical(ext[k]) === canonical(d)) delete ext[k];
    for (const [k, v] of Object.entries(ext)) if (k.endsWith('Texture')) tidyRef(v);
    empty(ext, 'extensions'); empty(ext, 'extras');
  }
  empty(m, 'extensions'); empty(m, 'extras');
  const pbr = m.pbrMetallicRoughness;
  if (isRecord(pbr)) {
    tidyRef(pbr.baseColorTexture); tidyRef(pbr.metallicRoughnessTexture);
    empty(pbr, 'extensions'); empty(pbr, 'extras');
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
  constructor(readonly side: GlbSide, readonly role: 'original' | 'optimized', private readonly expected: ExpectedChanges) {}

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
      const m = this.expected.images.find((e) => e.imageIndex === i);
      return `bytes:${m ? m.digest : d}`;
    }
    const m = this.expected.images.find((e) => e.digest === d);
    if (m) {
      const bytes = this.imageBytes(i)!;
      const s = sniffImage(bytes);
      const image = list(this.json.images)[i];
      const mime = isRecord(image) && typeof image.mimeType === 'string' ? image.mimeType : s.mime;
      if (s.width !== m.width || s.height !== m.height || bytes.byteLength !== m.byteLength || mime !== m.mimeType) return `resized-mismatch:${d}`;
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
      image: this.imageKey(textureSource(tex)),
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

/** The image a texture uses: its own source, or the one inside EXT_texture_webp (a WebP-only texture has no plain source). */
function textureSource(tex: Json): number | null {
  const ext = isRecord(tex.extensions) && isRecord(tex.extensions.EXT_texture_webp) ? tex.extensions.EXT_texture_webp : null;
  return index(tex.source) ?? (ext ? index(ext.source) : null);
}

interface Walked { node: number; path: string; local: Mat4; /** Walk index of the parent, -1 for a root. */ parent: number; world: Mat4 }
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
  const visit = (i: number, path: string[], parent: number, parentWorld: Mat4 | null) => {
    if (seen.has(i) || i >= nodes.length || out.length > 100_000) return;
    seen.add(i);
    const n = isRecord(nodes[i]) ? (nodes[i] as Json) : {};
    const here = [...path, typeof n.name === 'string' ? n.name : '<unnamed>'];
    const local = localMatrix(n);
    const world = parentWorld ? multiply(parentWorld, local) : local;
    const self = out.length;
    out.push({ node: i, path: here.join('/'), local, parent, world });
    for (const c of list(n.children)) { const ci = index(c); if (ci !== null) visit(ci, here, self, world); }
  };
  for (const scene of list(json.scenes)) if (isRecord(scene)) for (const r of list(scene.nodes)) { const ri = index(r); if (ri !== null) visit(ri, [], -1, null); }
  return out;
}

interface Prim { path: string; node: number; mesh: number; k: number; prim: Json }
function primitives(json: Json, walked: Walked[]): Prim[] {
  const meshes = list(json.meshes);
  const nodes = list(json.nodes);
  const out: Prim[] = [];
  for (const w of walked) {
    const node = nodes[w.node];
    const mi = isRecord(node) ? index(node.mesh) : null;
    const mesh = mi === null ? null : meshes[mi];
    if (mi === null || !isRecord(mesh)) continue;
    list(mesh.primitives).forEach((p, k) => { if (isRecord(p)) out.push({ path: `${w.path}#${k}`, node: w.node, mesh: mi, k, prim: p }); });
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

/**
 * glTF-Transform 4.5.1 quantize() (node_modules/@gltf-transform/functions/src/quantize.ts, transformMeshParents): the
 * dequantization matrix is multiplied into the node that draws the mesh, EXCEPT when that node has children or is animated.
 * Then it creates a NEW unnamed child node that takes the mesh and the matrix (appended as the last child) and removes the
 * mesh from the parent. It never changes the transform of a child. So a quantized node either gets a changed local matrix
 * (leaf) or keeps its own and gains one extra last child. This puts such an extra child back: the mesh goes onto the parent
 * again and the child's matrix is returned separately, to be applied to the mesh only. Only a node that is listed as
 * quantized, has the original child count plus one, and ends in a plain unnamed mesh leaf is folded; anything else stays as
 * written and the strict hierarchy check reports it.
 */
function foldQuantizerNodes(originalJson: Json, optimized: GlbSide, wa: Walked[], quantized: ReadonlySet<number>): { side: GlbSide; meshMatrix: Map<number, Mat4> } {
  const meshMatrix = new Map<number, Mat4>();
  const originalNodes = list(originalJson.nodes);
  const wanted = new Map<string, number>(); // path -> original child count, for quantized nodes with a mesh and children
  for (const w of wa) {
    const n = originalNodes[w.node];
    if (quantized.has(w.node) && isRecord(n) && index(n.mesh) !== null && list(n.children).length > 0) wanted.set(w.path, list(n.children).length);
  }
  if (wanted.size === 0) return { side: optimized, meshMatrix };
  let json: Json | null = null;
  for (const w of walk(optimized.json)) {
    const count = wanted.get(w.path);
    if (count === undefined) continue;
    const parent = list(optimized.json.nodes)[w.node];
    if (!isRecord(parent) || index(parent.mesh) !== null) continue;
    const children = list(parent.children);
    const last = index(children[children.length - 1]);
    const child = last === null ? null : list(optimized.json.nodes)[last];
    if (children.length !== count + 1 || !isRecord(child) || index(child.mesh) === null || list(child.children).length > 0) continue;
    const plain = Object.keys(child).every((k) => ['name', 'mesh', 'matrix', 'translation', 'rotation', 'scale'].includes(k)) && (child.name === undefined || child.name === '');
    if (!plain) continue;
    json ??= structuredClone(optimized.json);
    const p = list(json.nodes)[w.node] as Json;
    p.mesh = child.mesh;
    p.children = children.slice(0, -1);
    meshMatrix.set(w.node, localMatrix(child));
  }
  return json ? { side: { json, buffers: optimized.buffers }, meshMatrix } : { side: optimized, meshMatrix };
}

const matricesEqual = (a: Mat4, b: Mat4, eps = 1e-6) => a.every((v, k) => Math.abs(v - (b[k] ?? NaN)) <= eps);

export function compareSemantics(original: GlbSide, optimized: GlbSide, expected: ExpectedChanges = NO_CHANGES): SemanticReport {
  const A = new Reader(original, 'original', expected);
  const wa = walk(A.json);
  const quantized = new Set(expected.quantizedNodes ?? []);
  const folded = quantized.size > 0 ? foldQuantizerNodes(original.json, optimized, wa, quantized) : { side: optimized, meshMatrix: new Map<number, Mat4>() };
  const B = new Reader(folded.side, 'optimized', expected);
  const wb = walk(B.json);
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
  // A node whose mesh was quantized may change its LOCAL matrix (see foldQuantizerNodes); every node below it must keep its
  // WORLD matrix, and the geometry check (world space) must pass (settled after the geometry check below).
  const transformDetails: string[] = [];
  const placement = expected.placement;
  const wantLocal = wa.map((w) => (placement && placement.roots.includes(w.node) ? placedMatrix(w.local, placement.factor, placement.offset) : w.local));
  const wantWorld: Mat4[] = [];
  wa.forEach((w, i) => { wantWorld[i] = w.parent < 0 ? wantLocal[i]! : multiply(wantWorld[w.parent]!, wantLocal[i]!); });
  const quantizedWalk = new Set<number>();
  wa.forEach((w, i) => { if (quantized.has(w.node)) quantizedWalk.add(i); });
  const belowQuantized = (i: number) => { for (let p = wa[i]!.parent; p >= 0; p = wa[p]!.parent) if (quantizedWalk.has(p)) return true; return false; };
  let quantizedMoved = false;
  wa.forEach((w, i) => {
    const o = wb[i];
    if (!o) return;
    if (quantizedWalk.has(i)) { if (!matricesEqual(wantLocal[i]!, o.local)) quantizedMoved = true; }
    else if (!matricesEqual(wantLocal[i]!, o.local)) { transformDetails.push(`${w.path} moved`); return; }
    if (belowQuantized(i) && !matricesEqual(wantWorld[i]!, o.world)) transformDetails.push(`${w.path} moved in the world`);
  });
  const transformCheck: SemanticCheck = { id: 'transforms', title: 'Node transforms', status: transformDetails.length ? 'changed' : 'preserved', details: transformDetails.slice(0, 5) };
  checks.push(transformCheck);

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
    // Extensions the copy adds are accepted only when listed in the expected changes.
    const names = (j: Json) => [...list(j.extensionsUsed), ...list(j.extensionsRequired)].filter((x): x is string => typeof x === 'string');
    const before = new Set(names(A.json));
    const unexpected = r === A ? [] : [...new Set(names(r.json))].filter((n) => !before.has(n) && !expected.addedExtensions.includes(n)).sort();
    if (unexpected.length > 0) out.push(`unexpected added extensions: ${unexpected.join(',')}`);
    const usedNames = new Set<string>();
    const scan = (v: unknown, d = 0): void => { if (d > 20) return; if (Array.isArray(v)) v.forEach((x) => scan(x, d + 1)); else if (isRecord(v)) for (const [k, c] of Object.entries(v)) { if (k === 'extensions' && isRecord(c)) Object.keys(c).forEach((n) => usedNames.add(n)); scan(c, d + 1); } };
    scan({ nodes: r.json.nodes, meshes: r.json.meshes, materials: r.json.materials, extensions: r.json.extensions });
    if (r !== A) for (const n of [...usedNames]) if (expected.addedExtensions.includes(n) && !before.has(n)) usedNames.delete(n); // listed additions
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

  check('attributes', 'UV sets, normals, tangents and other vertex attributes', (r, _w, p) => p.map((x, i) => {
    const a = isRecord(x.prim.attributes) ? x.prim.attributes : {};
    // A compressed or simplified primitive keeps its attribute SET and mode; the component types (quantized integers, 16 or 32 bit
    // indices) and the vertex count (merged vertices) change by design, and the values are compared in the geometry check.
    const first = pa[i];
    if (first && expected.geometry.has(`${first.mesh}/${first.k}`)) {
      return `${x.path} ${Object.keys(a).sort().join(' ')} mode:${x.prim.mode ?? 4} targets:${list(x.prim.targets).length}`;
    }
    const targets = list(x.prim.targets).map((t) => (isRecord(t) ? Object.keys(t).sort().map((k) => `${k}:${r.shape(t[k])}`).join(',') : ''));
    return `${x.path} ${Object.keys(a).sort().map((k) => `${k}:${r.shape(a[k])}`).join(' ')} idx:${x.prim.indices === undefined ? 'none' : r.shape(x.prim.indices)} mode:${x.prim.mode ?? 4} targets:[${targets.join(';')}]`;
  }));

  check('weights', 'Morph target weights', (r, w, p) => [
    ...w.map((x) => nodeOf(r, x.node)).map((n, i) => (n.weights !== undefined ? `node ${w[i]!.path}: ${canonical(n.weights)}` : '')).filter(Boolean),
    ...p.filter((x, i, all) => all.findIndex((y) => y.mesh === x.mesh) === i).map((x) => `mesh of ${x.path}: ${canonical(meshOf(r, x.mesh).weights ?? null)}`),
  ]);

  // Primitives listed in the expected changes change shape by design. Compressed and simplified ones get the tolerant
  // world-space comparison (compressedGeometry.ts): compressed ones must keep their triangles, simplified ones may have fewer
  // and must keep every remaining vertex. Matching is by position in the walk; the key uses the original's indices.
  const compressedChanged: string[] = [];
  const compressedStats: Array<{ key: string; kind: ExpectedGeometry['kind']; stats: CompressedStats }> = [];
  const walkIndexA = new Map(wa.map((w, i) => [w.node, i])), walkIndexB = new Map(wb.map((w, i) => [w.node, i]));
  const compressedPair = (i: number, listed: ExpectedGeometry) => {
    const toleranceM = listed.toleranceM;
    const o = pa[i], x = pb[i];
    if (!o || !x || o.path !== x.path) return; // the comparison of the paths reports it
    const ia = walkIndexA.get(o.node), ib = walkIndexB.get(x.node);
    if (ia === undefined || ib === undefined) return;
    // The copy's world matrix of the mesh includes the quantizer's matrix; the original's includes the placement.
    const extra = folded.meshMatrix.get(x.node);
    const copyWorld = extra ? multiply(wb[ib]!.world, extra) : wb[ib]!.world;
    const scaled = toleranceM * (expected.placement?.factor ?? 1); // a placement scales the whole scene, and with it the step
    const simplified = listed.kind === 'simplified';
    const bits = simplified && !expected.compression ? EXACT_ATTRIBUTE_BITS : expected.attributeBits;
    const vertexTol = listed.vertexToleranceM === undefined ? undefined : listed.vertexToleranceM * (expected.placement?.factor ?? 1);
    // A listed UV edit on a compressed primitive is compared per vertex, with the original UVs mapped through the listed matrix first.
    const uvMaps = (uvByKey.get(`${o.mesh}/${o.k}`) ?? []).map((e) => ({ uvSet: e.uvSet, matrix: e.matrix }));
    const listedTangent = tangentByKey.get(`${o.mesh}/${o.k}`)?.[0];
    const tangentMap = listedTangent ? { matrix: listedTangent.matrix, uvSet: listedTangent.uvSet } : undefined;
    const result = compareCompressedPrimitive({ side: original, prim: o.prim, world: wantWorld[ia]! }, { side: B.side, prim: x.prim, world: copyWorld }, scaled, bits, simplified ? { ...(vertexTol === undefined ? {} : { vertexToleranceM: vertexTol }), ...(listed.normalsMayFlip ? { normalsMayFlip: true } : {}) } : undefined, uvMaps, tangentMap);
    if (result.kind === 'unreadable') A.unreadable.push(`${o.path}: ${result.message}`);
    else if (result.kind === 'changed') compressedChanged.push(`${o.path}: ${result.message}`);
    else compressedStats.push({ key: `${o.mesh}/${o.k}`, kind: listed.kind, stats: result.stats });
  };
  const uvEdits = expected.uv;
    const uvByKey = new Map<string, ExpectedUvEdit[]>();
  for (const e of uvEdits) uvByKey.set(e.key, [...(uvByKey.get(e.key) ?? []), e]);
  const tangentEdits = expected.tangents ?? [];
  const tangentByKey = new Map<string, ExpectedTangentRewrite[]>();
  for (const e of tangentEdits) tangentByKey.set(e.key, [...(tangentByKey.get(e.key) ?? []), e]);
  const uvSetsOf = (key: string): Set<string> | null => {
    const es = uvByKey.get(key);
    return es ? new Set(es.map((e) => `TEXCOORD_${e.uvSet}`)) : null;
  };
  check('geometry', 'Geometry data', (r, _w, p) => p.map((x, i) => {
    const o = pa[i];
    const listed = o ? expected.geometry.get(`${o.mesh}/${o.k}`) : undefined;
    if (listed) {
      if (r === A) compressedPair(i, listed);
      return `${x.path} (${listed.kind})`;
    }
    const a = isRecord(x.prim.attributes) ? x.prim.attributes : {};
    const targets = list(x.prim.targets).map((t) => (isRecord(t) ? Object.keys(t).sort().map((k) => `${k}=${r.accessor(t[k])}`).join(',') : ''));
    const uvSkip = o ? uvSetsOf(`${o.mesh}/${o.k}`) : null; // an edited TEXCOORD_n is compared by the UV check instead
    const tangentSkip = o && tangentByKey.has(`${o.mesh}/${o.k}`); // a rewritten TANGENT is compared by the tangents check instead
    return `${x.path} ${Object.keys(a).sort().filter((k) => !uvSkip?.has(k) && !(tangentSkip && k === 'TANGENT')).map((k) => `${k}=${r.accessor(a[k])}`).join(' ')} idx=${x.prim.indices === undefined ? 'none' : r.accessor(x.prim.indices, true)} t=[${targets.join(';')}]`;
  }));
  {
    const g = checks[checks.length - 1]!;
    if (compressedChanged.length > 0) { g.status = 'changed'; g.details = [...compressedChanged, ...g.details].slice(0, 5); }
    else if (g.status === 'preserved' && compressedStats.length > 0) {
      const mm = (m: number) => `${(m * 1000).toFixed(2)} mm`;
      const details: string[] = [];
      const compressedOnly = new Map(compressedStats.filter((s) => s.kind === 'compressed').map((s) => [s.key, s.stats]));
      const simplifiedOnly = new Map(compressedStats.filter((s) => s.kind === 'simplified').map((s) => [s.key, s.stats]));
      const all = [...compressedOnly.values()];
      if (all.length > 0) {
        const worst = all.reduce((a, b) => (b.shapeM / b.toleranceM > a.shapeM / a.toleranceM ? b : a));
        const label = expected.compression === 'draco' ? ' (Draco)' : expected.compression === 'meshopt' ? ' (Meshopt)' : '';
        details.push(
          `${all.length} ${all.length === 1 ? 'primitive' : 'primitives'} compressed${label}; largest shape change ${mm(Math.max(...all.map((s) => s.shapeM)))}, within ${mm(worst.toleranceM)}`,
          `largest UV difference ${Math.max(...all.map((s) => s.uv)).toFixed(5)} (limit ${Math.max(...all.map((s) => s.uvTolerance)).toFixed(5)}), largest normal change ${Math.max(...all.map((s) => s.normalDeg)).toFixed(3)} degrees (limit ${worst.normalToleranceDeg.toFixed(3)})`,
        );
      }
      if (simplifiedOnly.size > 0) {
        const s = [...simplifiedOnly.values()];
        const parts = new Set([...simplifiedOnly.keys()].map((k) => k.split('/')[0]));
        details.push(`${parts.size} ${parts.size === 1 ? 'part' : 'parts'} simplified; largest shape change ${mm(Math.max(...s.map((x) => x.shapeM)))} (limit ${mm(Math.max(...s.map((x) => x.toleranceM)))})`);
      }
      g.details = details;
    }
    // A quantized node may move its own local matrix only when the world-space geometry is verified to match.
    if (quantizedMoved && transformCheck.status === 'preserved' && g.status !== 'preserved') {
      transformCheck.status = g.status;
      transformCheck.details = ['A node was changed by quantization, but the geometry check did not pass.'];
    }
  }

  // Edits on a compressed primitive were compared by the compressed geometry check (quantization tolerance); the rest strictly.
  const strictUv = uvEdits.filter((e) => !expected.geometry.has(e.key));
  if (uvEdits.length > 0) {
    const uvCheck = strictUv.length > 0 ? compareUvEdits(A, B, pa, pb, strictUv) : null;
    const compressedOnly = uvEdits.length - strictUv.length;
    const geometryStatus = checks.find((c) => c.id === 'geometry')?.status;
    checks.push(uvCheck ?? { id: 'uv', title: 'UV mapping (only the listed change)', status: geometryStatus === 'preserved' ? 'preserved' : geometryStatus ?? 'not-checked', details: [geometryStatus === 'preserved' ? `UV mapping changed by design on ${compressedOnly} ${compressedOnly === 1 ? 'primitive' : 'primitives'}, within the compression tolerance` : 'The compressed geometry check did not pass, so the UV change is not confirmed.'] });
  }

  // Rewritten tangents: compared against the value recomputed from the original (strictly, or by the compressed geometry check).
  if (tangentEdits.length > 0) {
    const strictTangents = tangentEdits.filter((e) => !expected.geometry.has(e.key));
    const compressedOnly = tangentEdits.length - strictTangents.length;
    const geometryStatus = checks.find((c) => c.id === 'geometry')?.status;
    checks.push(strictTangents.length > 0 && compressedOnly === 0 ? compareTangentRewrites(A, B, pa, pb, tangentEdits)
      : strictTangents.length > 0 ? mergeTangentChecks(compareTangentRewrites(A, B, pa, pb, strictTangents), geometryStatus)
        : { id: 'tangents', title: TANGENT_TITLE, status: geometryStatus === 'preserved' ? 'preserved' : geometryStatus ?? 'not-checked', details: [geometryStatus === 'preserved' ? `Tangents rewritten by design on ${compressedOnly} ${compressedOnly === 1 ? 'primitive' : 'primitives'}, within the compression tolerance` : 'The compressed geometry check did not pass, so the tangent change is not confirmed.'] });
  }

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

/**
 * The UV pass. Each listed primitive's TEXCOORD_n must equal the original with the listed affine matrix applied, within
 * toleranceUv. Everything else is compared exactly by the geometry check (every other attribute of a listed primitive, and
 * every unlisted primitive, including one that shared the original accessor). Anything unlisted, missing or unreadable fails closed.
 */
function compareUvEdits(A: Reader, B: Reader, pa: Prim[], pb: Prim[], edits: readonly ExpectedUvEdit[]): SemanticCheck {
  const id = 'uv', title = 'UV mapping (only the listed change)';
  const problems: string[] = [];
  const unread: string[] = [];
  const seen = new Set<string>();
  const found = new Set<string>();
  for (const e of edits) {
    const dup = `${e.key}#${e.uvSet}`;
    if (seen.has(dup)) problems.push(`${e.key}: TEXCOORD_${e.uvSet} is listed twice`);
    seen.add(dup);
  }
  if (pa.length !== pb.length) problems.push(`primitive count ${pa.length} -> ${pb.length}`);
  pa.forEach((o, i) => {
    const x = pb[i];
    const key = `${o.mesh}/${o.k}`;
    const mine = edits.filter((e) => e.key === key);
    if (mine.length === 0) return;
    if (!x || x.path !== o.path) { problems.push(`${o.path}: part not found in the copy`); return; }
    for (const e of mine) {
      found.add(`${e.key}#${e.uvSet}`);
      const name = `TEXCOORD_${e.uvSet}`;
      const ra = isRecord(o.prim.attributes) ? o.prim.attributes[name] : undefined;
      const rb = isRecord(x.prim.attributes) ? x.prim.attributes[name] : undefined;
      if (index(ra) === null || index(rb) === null) { problems.push(`${o.path}: ${name} missing`); continue; }
      const before = readFloatAccessor(A.json, A.side.buffers, index(ra)!);
      const after = readFloatAccessor(B.json, B.side.buffers, index(rb)!);
      if (!before.ok) { unread.push(`${o.path} original ${name}: ${before.reason}`); continue; }
      if (!after.ok) { unread.push(`${o.path} copy ${name}: ${after.reason}`); continue; }
      if (before.components !== 2 || after.components !== 2 || before.count !== after.count) { problems.push(`${o.path}: ${name} changed shape`); continue; }
      const want = applyMatrixToArray(e.matrix, before.data);
      if (!want) { problems.push(`${o.path}: the listed UV transform is not finite`); continue; }
      let worst = 0;
      for (let k = 0; k < want.length; k++) worst = Math.max(worst, Math.abs(want[k]! - after.data[k]!));
      if (!(worst <= e.toleranceUv)) problems.push(`${o.path}: ${name} differs from the listed change by ${Number.isNaN(worst) ? 'an unreadable amount' : worst.toFixed(6)} (limit ${e.toleranceUv})`);
    }
  });
  for (const e of edits) if (!found.has(`${e.key}#${e.uvSet}`) && !problems.some((p) => p.startsWith(`${e.key}:`))) problems.push(`${e.key}: listed part not found`);
  if (unread.length > 0) return { id, title, status: 'not-checked', details: unread.slice(0, 3) };
  if (problems.length > 0) return { id, title, status: 'changed', details: problems.slice(0, 5) };
  const parts = new Set(edits.map((e) => e.key.split('/')[0]));
  const sets = [...new Set(edits.map((e) => `TEXCOORD_${e.uvSet}`))].sort().join(', ');
  return { id, title, status: 'preserved', details: [`UV mapping changed by design on ${parts.size} ${parts.size === 1 ? 'part' : 'parts'} (${sets})`] };
}

const TANGENT_TITLE = 'Tangents (only the listed rewrite)';

/** A strict tangent check next to primitives that the compressed geometry check covers: both must pass. */
function mergeTangentChecks(strict: SemanticCheck, geometryStatus: SemanticStatus | undefined): SemanticCheck {
  if (strict.status !== 'preserved' || geometryStatus === 'preserved') return strict;
  return { ...strict, status: geometryStatus ?? 'not-checked', details: ['The compressed geometry check did not pass, so part of the tangent change is not confirmed.'] };
}

/**
 * The tangent pass (Requirement 15.4). Each listed primitive's TANGENT must equal the value derived from the ORIGINAL positions,
 * normals and triangles and the original UVs mapped through the listed UV map (expectedTangentsAfterUvEdit), within
 * toleranceTangent; handedness included. Every unlisted TANGENT
 * is compared exactly by the geometry check. Anything unlisted, missing or unreadable fails closed.
 */
function compareTangentRewrites(A: Reader, B: Reader, pa: Prim[], pb: Prim[], edits: readonly ExpectedTangentRewrite[]): SemanticCheck {
  const id = 'tangents', title = TANGENT_TITLE;
  const problems: string[] = [];
  const unread: string[] = [];
  const found = new Set<string>();
  const seen = new Set<string>();
  for (const e of edits) {
    if (seen.has(e.key)) problems.push(`${e.key}: TANGENT is listed twice`);
    seen.add(e.key);
  }
  if (pa.length !== pb.length) problems.push(`primitive count ${pa.length} -> ${pb.length}`);
  pa.forEach((o, i) => {
    const x = pb[i];
    const key = `${o.mesh}/${o.k}`;
    const e = edits.find((t) => t.key === key);
    if (!e) return;
    found.add(key);
    if (!x || x.path !== o.path) { problems.push(`${o.path}: part not found in the copy`); return; }
    const oa = isRecord(o.prim.attributes) ? o.prim.attributes : {}, xa = isRecord(x.prim.attributes) ? x.prim.attributes : {};
    if (index(oa.TANGENT) === null || index(xa.TANGENT) === null || index(oa.NORMAL) === null) { problems.push(`${o.path}: TANGENT or NORMAL missing`); return; }
    const t0 = readFloatAccessor(A.json, A.side.buffers, index(oa.TANGENT)!);
    const n0 = readFloatAccessor(A.json, A.side.buffers, index(oa.NORMAL)!);
    const t1 = readFloatAccessor(B.json, B.side.buffers, index(xa.TANGENT)!);
    if (!t0.ok) { unread.push(`${o.path} original TANGENT: ${t0.reason}`); return; }
    if (!n0.ok) { unread.push(`${o.path} original NORMAL: ${n0.reason}`); return; }
    if (!t1.ok) { unread.push(`${o.path} copy TANGENT: ${t1.reason}`); return; }
    if (t0.components !== 4 || t1.components !== 4 || t0.count !== t1.count || n0.count !== t0.count) { problems.push(`${o.path}: TANGENT changed shape`); return; }
    const p0 = index(oa.POSITION) === null ? null : readFloatAccessor(A.json, A.side.buffers, index(oa.POSITION)!);
    const u0 = index(oa[`TEXCOORD_${e.uvSet}`]) === null ? null : readFloatAccessor(A.json, A.side.buffers, index(oa[`TEXCOORD_${e.uvSet}`])!);
    if (!p0 || !p0.ok || !u0 || !u0.ok || u0.components !== 2 || p0.count !== t0.count || u0.count !== t0.count) { unread.push(`${o.path}: the original POSITION or TEXCOORD_${e.uvSet} needed for the tangents cannot be read`); return; }
    let i0: Uint32Array | null = null;
    if (index(o.prim.indices) !== null) {
      const r = readIndexAccessor(A.json, A.side.buffers, index(o.prim.indices)!);
      if (!r.ok) { unread.push(`${o.path} original indices: ${r.reason}`); return; }
      i0 = r.data;
    }
    const want = expectedTangentsAfterUvEdit(e.matrix, { positions: p0.data, positionStride: p0.components, normals: n0.data, normalStride: n0.components, uvs: u0.data, indices: i0, vertexCount: t0.count }, t0.data);
    if (!want) { problems.push(`${o.path}: the listed tangent change cannot be derived`); return; }
    let worst = 0;
    for (let k = 0; k < want.length; k++) worst = Math.max(worst, Math.abs(want[k]! - t1.data[k]!));
    if (!(worst <= e.toleranceTangent)) problems.push(`${o.path}: TANGENT differs from the listed change by ${Number.isNaN(worst) ? 'an unreadable amount' : worst.toFixed(6)} (limit ${e.toleranceTangent})`);
  });
  for (const e of edits) if (!found.has(e.key) && !problems.some((p) => p.startsWith(`${e.key}:`))) problems.push(`${e.key}: listed part not found`);
  if (unread.length > 0) return { id, title, status: 'not-checked', details: unread.slice(0, 3) };
  if (problems.length > 0) return { id, title, status: 'changed', details: problems.slice(0, 5) };
  const parts = new Set(edits.map((e) => e.key.split('/')[0]));
  return { id, title, status: 'preserved', details: [`Tangents rewritten by design on ${parts.size} ${parts.size === 1 ? 'part' : 'parts'}`] };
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
export function compareBuffers(original: ArrayBuffer, optimized: ArrayBuffer, expected: ExpectedChanges = NO_CHANGES): SemanticReport {
  const a = sideOf(original), b = sideOf(optimized);
  return a && b ? compareSemantics(a, b, expected) : unreadableReport('One of the two files could not be read for comparison.');
}