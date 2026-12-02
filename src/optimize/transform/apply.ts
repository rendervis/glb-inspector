// The only module code that touches @gltf-transform. Order is fixed: replace resized images, dedup, prune.
import { Document, ImageUtils, type Accessor, Logger, PropertyType, WebIO, type Node, type Primitive } from '@gltf-transform/core';
import {
  KHRLightsPunctual, KHRMaterialsClearcoat, KHRMaterialsEmissiveStrength, KHRMaterialsIOR, KHRMaterialsSheen, KHRMaterialsSpecular,
  EXTMeshoptCompression, KHRDracoMeshCompression, EXTTextureWebP, KHRMaterialsTransmission, KHRMaterialsUnlit, KHRMaterialsVariants, KHRMaterialsVolume, KHRMeshQuantization, KHRTextureTransform,
} from '@gltf-transform/extensions';
import { compactPrimitive, dedup, meshopt, prune } from '@gltf-transform/functions';
import type { CompressionCodecs, CompressionKind, PlacementOptions, PropertyCounts, QuantizationBits, ResizedImage, SimplifyContext, SimplifyMeshInput, SimplifySkipped, TransformName, UvEditOp } from './types';
import type { Json } from './glbIO';
import { tangentsAfterUvEdit } from './tangentFrame';
const WEBP_EXTENSION = 'EXT_texture_webp';

/** Pinned in package.json; a test asserts the two agree. */
export const LIBRARY_VERSION = '4.5.1';

/** One class per entry of SUPPORTED_EXTENSIONS. */
export const EXTENSION_CLASSES = [
  KHRMaterialsUnlit, KHRMaterialsEmissiveStrength, KHRMaterialsIOR, KHRMaterialsSpecular, KHRMaterialsClearcoat, KHRMaterialsSheen,
  KHRMaterialsTransmission, KHRMaterialsVolume, KHRMaterialsVariants, KHRTextureTransform, KHRLightsPunctual, KHRMeshQuantization, EXTTextureWebP,
];

export function createIO(): WebIO {
  // Silent: the library otherwise prints progress ("prune: Removed ...") to the console.
  return new WebIO().registerExtensions(EXTENSION_CLASSES).setLogger(new Logger(Logger.Verbosity.SILENT));
}

export function countProperties(doc: Document): PropertyCounts {
  const root = doc.getRoot();
  return {
    nodes: root.listNodes().length,
    meshes: root.listMeshes().length,
    primitives: root.listMeshes().reduce((n, m) => n + m.listPrimitives().length, 0),
    materials: root.listMaterials().length,
    textures: root.listTextures().length,
    accessors: root.listAccessors().length,
    animations: root.listAnimations().length,
  };
}

/** The MIME type the bytes really are, from their signature (null when they are none of PNG, JPEG, WebP). */
function sniffMime(b: Uint8Array): ResizedImage['mimeType'] | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/**
 * Put the replacement bytes into the document's textures (a glTF-Transform Texture is a glTF image). The replacement may
 * have another MIME type than the image it replaces (PNG to JPEG, PNG or JPEG to WebP); the texture MIME type follows.
 * When any image is WebP, EXT_texture_webp is declared as used AND required (no fallback image: a fallback would make the
 * file larger); when none is, the extension is not declared.
 */
export function applyResizedImages(doc: Document, images: ReadonlyMap<number, ResizedImage>): Array<{ index: number; fromMime: string; toMime: string }> {
  const textures = doc.getRoot().listTextures();
  const done: Array<{ index: number; fromMime: string; toMime: string }> = [];
  for (const [index, resized] of [...images].sort(([a], [b]) => a - b)) {
    const texture = textures[index];
    if (!texture) throw new Error(`Image ${index} does not exist in the file.`);
    const current = texture.getImage();
    // Guards the assumption that the library lists textures in image order.
    if (!current || current.byteLength !== resized.fromBytes) throw new Error(`Image ${index} is not the image that was resized (its size differs), so it was not replaced.`);
    if (sniffMime(resized.bytes) !== resized.mimeType) throw new Error(`Image ${index} is not ${resized.mimeType} data, so it was not replaced.`);
    const size = ImageUtils.getSize(resized.bytes, resized.mimeType);
    if (!size || size[0] !== resized.width || size[1] !== resized.height) throw new Error(`Image ${index} does not have the size it was reported to have.`);
    done.push({ index, fromMime: texture.getMimeType() || sniffMime(current) || 'unknown', toMime: resized.mimeType });
    texture.setImage(resized.bytes.slice()).setMimeType(resized.mimeType);
  }
  syncWebpExtension(doc);
  return done;
}

/** Declares EXT_texture_webp (required) exactly when a texture is WebP; removes it otherwise. */
export function syncWebpExtension(doc: Document): void {
  const hasWebp = doc.getRoot().listTextures().some((t) => t.getMimeType() === 'image/webp');
  const existing = doc.getRoot().listExtensionsUsed().find((e) => e.extensionName === WEBP_EXTENSION);
  if (hasWebp) (existing ?? doc.createExtension(EXTTextureWebP)).setRequired(true);
  else existing?.dispose();
}
const MODE_TRIANGLES = 4;
/** Triangles one node renders for this primitive. */
function renderedTriangles(prim: Primitive): number {
  const n = prim.getIndices()?.getCount() ?? prim.getAttribute('POSITION')?.getCount() ?? 0;
  const mode = prim.getMode();
  return mode === MODE_TRIANGLES ? Math.floor(n / 3) : mode === 5 || mode === 6 ? Math.max(0, n - 2) : 0;
}
/** Largest axis scale of the node's world matrix. */
function worldScaleOf(node: Node): number {
  const m = node.getWorldMatrix();
  let largest = 0;
  for (let c = 0; c < 3; c++) largest = Math.max(largest, Math.hypot(m[4 * c]!, m[4 * c + 1]!, m[4 * c + 2]!));
  return Number.isFinite(largest) && largest > 0 ? largest : 1;
}

/**
 * Reads what the injected simplifier needs: every triangle primitive of every mesh that a node of a scene draws, copied into
 * typed arrays. Skinned meshes and meshes with morph targets are never offered (their reason is returned); other primitives
 * (lines, points, strips, quantized positions) stay as they are and count as fixed triangles.
 */
export function collectSimplifyInput(doc: Document): { meshes: SimplifyMeshInput[]; context: SimplifyContext; skipped: SimplifySkipped[] } {
  const root = doc.getRoot();
  const meshList = root.listMeshes();
  const drawn = new Map<number, { nodes: Node[] }>();
  const seen = new Set<Node>();
  for (const scene of root.listScenes()) {
    scene.traverse((node) => {
      if (seen.has(node)) return;
      seen.add(node);
      const mesh = node.getMesh();
      if (!mesh) return;
      const mi = meshList.indexOf(mesh);
      const entry = drawn.get(mi) ?? { nodes: [] };
      entry.nodes.push(node);
      drawn.set(mi, entry);
    });
  }
  const meshes: SimplifyMeshInput[] = [];
  const skipped: SimplifySkipped[] = [];
  let fixedTriangles = 0;
  for (const [mi, { nodes }] of [...drawn].sort(([a], [b]) => a - b)) {
    const mesh = meshList[mi]!;
    const prims = mesh.listPrimitives();
    const all = prims.reduce((n, p) => n + renderedTriangles(p), 0) * nodes.length;
    let reason: string | null = null;
    if (nodes.some((n) => n.getSkin())) reason = 'it is skinned (its shape follows a skeleton)';
    else if (prims.some((p) => p.listTargets().length > 0)) reason = 'it has morph targets';
    const eligible: SimplifyMeshInput['primitives'] = [];
    if (!reason) {
      prims.forEach((prim, primitive) => {
        const position = prim.getAttribute('POSITION');
        const positions = position?.getArray();
        if (prim.getMode() !== MODE_TRIANGLES || !position || !(positions instanceof Float32Array) || position.getElementSize() !== 3) return;
        const indexArray = prim.getIndices()?.getArray();
        const indices = indexArray ? Uint32Array.from(indexArray) : Uint32Array.from({ length: position.getCount() - (position.getCount() % 3) }, (_, i) => i);
        const normal = prim.getAttribute('NORMAL')?.getArray();
        const uvs: Float32Array[] = [];
        for (let k = 0; ; k++) {
          const uv = prim.getAttribute(`TEXCOORD_${k}`)?.getArray();
          if (!(uv instanceof Float32Array)) break;
          uvs.push(uv);
        }
        eligible.push({ primitive, positions, indices, ...(normal instanceof Float32Array ? { normals: normal } : {}), ...(uvs.length > 0 ? { uvs } : {}) });
      });
      if (eligible.length === 0 && prims.length > 0) reason = 'it has no triangle primitive with plain float positions';
    }
    if (reason) {
      skipped.push({ mesh: mi, reason });
      fixedTriangles += all;
      continue;
    }
    const offered = new Set(eligible.map((e) => e.primitive));
    fixedTriangles += prims.reduce((n, p, k) => n + (offered.has(k) ? 0 : renderedTriangles(p)), 0) * nodes.length;
    meshes.push({ mesh: mi, worldScale: Math.max(...nodes.map(worldScaleOf)), drawCount: nodes.length, primitives: eligible });
  }
  return { meshes, context: { fixedTriangles }, skipped };
}

/**
 * Replaces the indices of each listed primitive (key `${mesh}/${primitive}`, input-file indices) and drops the vertices nothing
 * uses. compactPrimitive rebuilds every attribute (also colours, tangents and all UV sets) from the same remap, so the
 * attributes stay aligned, and gives the primitive accessors of its own.
 */
export function applySimplification(doc: Document, replacements: ReadonlyMap<string, Uint32Array>): void {
  const meshes = doc.getRoot().listMeshes();
  for (const [key, indices] of replacements) {
    const [mi, pi] = key.split('/').map(Number);
    const prim = meshes[mi!]?.listPrimitives()[pi!];
    const position = prim?.getAttribute('POSITION');
    if (!prim || !position) throw new Error(`Primitive ${key} does not exist in the file.`);
    const vertexCount = position.getCount();
    if (indices.length === 0 || indices.length % 3 !== 0 || indices.some((i) => i >= vertexCount)) throw new Error(`The simplified indices of primitive ${key} are not valid.`);
    const previous = prim.getIndices();
    const buffer = previous?.getBuffer() ?? doc.getRoot().listBuffers()[0] ?? null;
    prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(indices.slice()).setBuffer(buffer));
    if (previous && previous.listParents().length === 1) previous.dispose(); // only the root refers to it now
    compactPrimitive(prim);
    const compacted = prim.getIndices();
    if (compacted && !compacted.getBuffer()) compacted.setBuffer(buffer);
  }
}

/** The conservative cleanup steps, built in the fixed order. */
export function cleanupSteps(options: { dedup: boolean; prune: boolean }) {
  const steps: Array<{ name: TransformName; run: ReturnType<typeof dedup> }> = [];
  if (options.dedup) {
    steps.push({
      name: 'dedup',
      run: dedup({
        // Only binary payloads are shared: accessor data and image data. MATERIAL is deliberately absent: two material slots
        // with equal values (even an equal name, or no name) are separate identities that a configurator may change
        // independently. MESH is absent for the same reason (a mesh is a logical part). Skins, nodes and animations are
        // never merged either.
        propertyTypes: [PropertyType.ACCESSOR, PropertyType.TEXTURE],
        // Identical content under different names is NOT merged: names are identities.
        keepUniqueNames: true,
      }),
    });
  }
  if (options.prune) {
    steps.push({
      name: 'prune',
      run: prune({
        // Only data nothing refers to. Never nodes, skins, cameras or animations. PRIMITIVE and PRIMITIVE_TARGET are listed
        // only so that the orphaned primitives of a removed mesh stop keeping its material alive; a primitive of a live
        // mesh has a parent and is never touched.
        propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.PRIMITIVE, PropertyType.PRIMITIVE_TARGET, PropertyType.MATERIAL, PropertyType.TEXTURE],
        keepLeaves: true, // no node is removed: hierarchy and names stay
        keepAttributes: true, // UV sets, tangents and colours stay even if no material uses them
        keepIndices: true,
        keepSolidTextures: true, // textures are not replaced by factors
        keepExtras: true,
      }),
    });
  }
  return steps;
}
/** Draco quantization bits (glTF-Transform's own defaults for position, normal and colour; UV 12). */
export const DRACO_QUANTIZATION: QuantizationBits = { position: 14, normal: 10, texCoord: 12, color: 8, generic: 12 };
/** Meshopt 'medium' quantization, passed explicitly so what is recorded is what ran. */
export const MESHOPT_QUANTIZATION: QuantizationBits = { position: 14, normal: 10, texCoord: 12, color: 8, generic: 12 };
export const quantizationFor = (kind: Exclude<CompressionKind, 'none'>): QuantizationBits => ({ ...(kind === 'draco' ? DRACO_QUANTIZATION : MESHOPT_QUANTIZATION) });
export interface CompressionWriter {
  /** The I/O to write with: knows the compression extension and holds the encoder. */
  io: WebIO;
}
/**
 * Prepares geometry compression on the document and returns the I/O that writes it. The encoders are loaded here (and only
 * here), so a run without compression never loads them. Draco: the extension is declared required with the quantization
 * above. Meshopt: glTF-Transform's `meshopt()` quantizes (adding KHR_mesh_quantization) and declares EXT_meshopt_compression.
 */
export async function prepareCompression(doc: Document, kind: Exclude<CompressionKind, 'none'>, codecs: CompressionCodecs | undefined): Promise<CompressionWriter> {
  if (kind === 'draco') {
    if (!codecs?.draco) throw new Error('The Draco encoder is not available.');
    const encoder = await codecs.draco();
    doc.createExtension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions({
      method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER,
      quantizationBits: { POSITION: DRACO_QUANTIZATION.position, NORMAL: DRACO_QUANTIZATION.normal, TEX_COORD: DRACO_QUANTIZATION.texCoord, COLOR: DRACO_QUANTIZATION.color, GENERIC: DRACO_QUANTIZATION.generic },
    });
    return { io: createIO().registerExtensions([KHRDracoMeshCompression]).registerDependencies({ 'draco3d.encoder': encoder as never }) };
  }
  if (!codecs?.meshopt) throw new Error('The Meshopt encoder is not available.');
  const encoder = await codecs.meshopt();
  const q = MESHOPT_QUANTIZATION;
  await doc.transform(meshopt({ encoder, level: 'medium', quantizePosition: q.position, quantizeNormal: q.normal, quantizeTexcoord: q.texCoord, quantizeColor: q.color, quantizeGeneric: q.generic }));
  return { io: createIO().registerExtensions([EXTMeshoptCompression]).registerDependencies({ 'meshopt.encoder': encoder as never }) };
}

/** Why the top-level parts cannot be moved (an animation drives one, a skin uses a joint outside them), or null. Mirrors placementRefusal on the JSON. */
export function placementProblem(doc: Document): string | null {
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const roots = scene ? scene.listChildren() : [];
  if (roots.length === 0) return 'The file has no default scene with top-level parts, so there is nothing to move.';
  const rootSet = new Set<Node>(roots);
  for (const anim of root.listAnimations()) {
    for (const ch of anim.listChannels()) {
      const target = ch.getTargetNode();
      if (target && rootSet.has(target)) return `An animation moves the top-level part "${target.getName() || 'unnamed'}", so moving it would conflict with the animation.`;
    }
  }
  const under = new Set<Node>();
  const stack = [...roots];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (under.has(n)) continue;
    under.add(n);
    stack.push(...n.listChildren());
  }
  for (const skin of root.listSkins()) {
    if (skin.listJoints().some((j) => !under.has(j))) return 'A skin uses a joint outside the top-level parts that would be moved, so moving them would distort the skinned mesh.';
  }
  return null;
}

/** Root nodes of the default scene: t' = factor * t + offset, s' = factor * s, rotation unchanged (M' = T(offset) * S(factor) * M). */
export function applyPlacement(doc: Document, placement: PlacementOptions): void {
  const { factor, offset } = placement;
  if (!Number.isFinite(factor) || factor <= 0 || offset.length !== 3 || !offset.every(Number.isFinite)) throw new Error('The placement values are not valid numbers.');
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  for (const node of scene ? scene.listChildren() : []) {
    const t = node.getTranslation();
    const s = node.getScale();
    node.setTranslation([factor * t[0] + offset[0], factor * t[1] + offset[1], factor * t[2] + offset[2]]);
    node.setScale([factor * s[0], factor * s[1], factor * s[2]]);
  }
}

// ---- UV edit (baked into TEXCOORD_n) --------------------------------------------------------------------------------------
const FLOAT_COMPONENT = 5126;
const asObj = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Texture-slot objects of a material (core and extension slots): every object under a key ending in "Texture" that has an index. */
function textureSlots(value: unknown, path: string, out: Array<{ slot: string; texCoord: number; transformed: boolean }>): void {
  const o = asObj(value);
  if (!o) return;
  for (const [key, child] of Object.entries(o)) {
    const c = asObj(child);
    if (!c) continue;
    if (key.endsWith('Texture') && typeof c.index === 'number') {
      out.push({ slot: key, texCoord: typeof c.texCoord === 'number' ? c.texCoord : 0, transformed: asObj(asObj(c.extensions)?.KHR_texture_transform) !== null });
    } else textureSlots(c, `${path}/${key}`, out);
  }
}

/**
 * Flipped faces: a triangle whose winding (the side the renderer draws) points against the vertex normals it is shaded with is
 * turned (two indices swapped). Positions, normals and every attribute stay as they are; only the order inside such triangles
 * changes, so the surface and its lighting are unchanged and the triangle becomes visible from the side its normals face.
 * Indexed triangle lists with NORMAL only; a primitive whose index accessor is shared gets its own copy.
 */
export function orientFaces(doc: Document): Array<{ mesh: number; primitive: number; flipped: number; normalsNegated?: number }> {
  const out: Array<{ mesh: number; primitive: number; flipped: number; normalsNegated?: number }> = [];
  doc.getRoot().listMeshes().forEach((mesh, mi) => mesh.listPrimitives().forEach((prim, pi) => {
    const idx = prim.getIndices(), pos = prim.getAttribute('POSITION'), nrm = prim.getAttribute('NORMAL');
    if (!idx || !pos || !nrm || prim.getMode() !== 4) return;
    const src = idx.getArray();
    if (!src) return;
    const a = new Uint32Array(src.length); for (let i = 0; i < src.length; i++) a[i] = src[i]!;
    // 1. weld vertices by position, so triangles that share an edge across a seam or hard edge are neighbours
    const vc = pos.getCount(), w = new Int32Array(vc), at = new Map<string, number>(), e: number[] = [];
    for (let v = 0; v < vc; v++) { pos.getElement(v, e); const k = `${e[0]},${e[1]},${e[2]}`; const f = at.get(k); if (f === undefined) { at.set(k, v); w[v] = v; } else w[v] = f; }
    const nt = Math.floor(a.length / 3);
    // 2. directed edges -> triangle; a neighbour that walks the shared edge in the SAME direction has the opposite winding
    const edges = new Map<string, number[]>();
    const key = (x: number, y: number) => (x < y ? `${x}_${y}` : `${y}_${x}`);
    for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) { const x = w[a[t * 3 + k]!]!, y = w[a[t * 3 + (k + 1) % 3]!]!; if (x === y) continue; const kk = key(x, y); (edges.get(kk) ?? edges.set(kk, []).get(kk)!).push(t); }
    const dir = (t: number, x: number, y: number) => { for (let k = 0; k < 3; k++) { if (w[a[t * 3 + k]!] === x && w[a[t * 3 + (k + 1) % 3]!] === y) return 1; if (w[a[t * 3 + k]!] === y && w[a[t * 3 + (k + 1) % 3]!] === x) return -1; } return 0; };
    const flip = new Int8Array(nt), seen = new Uint8Array(nt), comp = new Int32Array(nt).fill(-1);
    const comps: number[][] = [];
    for (let s = 0; s < nt; s++) {
      if (seen[s]) continue;
      const list: number[] = [], stack = [s];
      seen[s] = 1;
      while (stack.length) {
        const t = stack.pop()!; list.push(t); comp[t] = comps.length;
        for (let k = 0; k < 3; k++) {
          const x = w[a[t * 3 + k]!]!, y = w[a[t * 3 + (k + 1) % 3]!]!;
          const shared = edges.get(key(x, y));
          if (!shared || shared.length !== 2) continue; // only manifold edges decide
          const o = shared[0] === t ? shared[1]! : shared[0]!;
          if (seen[o]) continue;
          // t walks x->y (as finally oriented); o must walk y->x
          const tDir = flip[t] ? -1 : 1, oDir = dir(o, x, y);
          flip[o] = (oDir === tDir ? 1 : 0) as 0 | 1;
          seen[o] = 1; stack.push(o);
        }
      }
      comps.push(list);
    }
    // 3. per part, keep the orientation its normals (or, without a clear vote, its enclosed volume) agree with
    const p = [0, 0, 0], q = [0, 0, 0], r = [0, 0, 0], tt: number[] = [];
    const negate = new Set<number>(); // vertices whose normal turns with an inside-out part
    const hasTangent = !!prim.getAttribute('TANGENT');
    for (const list of comps) {
      let vote = 0, vol = 0;
      const closed = list.every((t) => [0, 1, 2].every((k) => (edges.get(key(w[a[t * 3 + k]!]!, w[a[t * 3 + (k + 1) % 3]!]!))?.length ?? 0) === 2));
      for (const t of list) {
        const i0 = a[t * 3]!, i1 = flip[t] ? a[t * 3 + 2]! : a[t * 3 + 1]!, i2 = flip[t] ? a[t * 3 + 1]! : a[t * 3 + 2]!;
        pos.getElement(i0, p); pos.getElement(i1, q); pos.getElement(i2, r);
        const fx = (q[1]! - p[1]!) * (r[2]! - p[2]!) - (q[2]! - p[2]!) * (r[1]! - p[1]!), fy = (q[2]! - p[2]!) * (r[0]! - p[0]!) - (q[0]! - p[0]!) * (r[2]! - p[2]!), fz = (q[0]! - p[0]!) * (r[1]! - p[1]!) - (q[1]! - p[1]!) * (r[0]! - p[0]!);
        vol += p[0]! * (q[1]! * r[2]! - q[2]! * r[1]!) - p[1]! * (q[0]! * r[2]! - q[2]! * r[0]!) + p[2]! * (q[0]! * r[1]! - q[1]! * r[0]!);
        let nx = 0, ny = 0, nz = 0;
        for (const v of [i0, i1, i2]) { nrm.getElement(v, tt); nx += tt[0]!; ny += tt[1]!; nz += tt[2]!; }
        vote += Math.sign(fx * nx + fy * ny + fz * nz);
      }
      // a closed part encloses a volume: negative means it is inside out, whatever its normals say (they were exported with it)
      const reverse = closed ? vol < 0 : Math.abs(vote) > list.length * 0.2 ? vote < 0 : vol < 0;
      if (reverse) for (const t of list) flip[t] = (flip[t] ? 0 : 1) as 0 | 1;
      // the normals agreed with the inside-out winding: they turn too, so the light falls on the outside (not with TANGENT: left alone)
      if (reverse && closed && vote > 0 && !hasTangent) for (const t of list) for (let k = 0; k < 3; k++) negate.add(a[t * 3 + k]!);
    }
    if (negate.size > 0) {
      const src = nrm.getArray()!, out = new Float32Array(src.length), c = nrm.getElementSize();
      for (let i = 0; i < src.length; i++) out[i] = src[i]!;
      for (const v of negate) for (let k = 0; k < 3; k++) out[v * c + k] = -out[v * c + k]!;
      prim.setAttribute('NORMAL', doc.createAccessor().setType(nrm.getType()).setArray(out).setBuffer(nrm.getBuffer()));
    }
    let flipped = 0;
    for (let t = 0; t < nt; t++) if (flip[t]) { const b = a[t * 3 + 1]!; a[t * 3 + 1] = a[t * 3 + 2]!; a[t * 3 + 2] = b; flipped++; }
    if (flipped === 0 && negate.size === 0) return;
    const max = a.reduce((m, v) => (v > m ? v : m), 0);
    const arr = max < 65536 ? Uint16Array.from(a) : a;
    prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(arr).setBuffer(idx.getBuffer()));
    out.push({ mesh: mi, primitive: pi, flipped, ...(negate.size > 0 ? { normalsNegated: negate.size } : {}) });
  }));
  return out;
}

/** Name of what is wrong with a TANGENT accessor for a UV edit (requirement 15.7), or null when it is plain float. */
function tangentKindWord(acc: Json, prim: Json, view: Json | null): string | null {
  if (asObj(prim.extensions)?.KHR_draco_mesh_compression) return 'Draco-compressed';
  if (asObj(view?.extensions)?.EXT_meshopt_compression) return 'Meshopt-compressed';
  if (acc.sparse !== undefined) return 'sparse';
  if (acc.normalized === true || acc.componentType !== FLOAT_COMPONENT) return 'quantized (normalized integers)';
  return null;
}
/** Requirement 15.7: a TANGENT that cannot be rewritten (not plain float, or no NORMAL to build the frame from) refuses the edit. */
function tangentRefusalFor(json: Json, prim: Json, where: string): string | null {
  const attrs = asObj(prim.attributes);
  const index = attrs?.TANGENT;
  if (typeof index !== 'number') return null;
  const acc = asObj(asList(json.accessors)[index]);
  if (!acc) return `TANGENT of ${where} points at a missing accessor.`;
  const view = typeof acc.bufferView === 'number' ? asObj(asList(json.bufferViews)[acc.bufferView]) : null;
  const word = tangentKindWord(acc, prim, view);
  if (word) return `The TANGENT accessor of ${where} is ${word}; a UV edit cannot rewrite it, so the edit is refused.`;
  if (acc.type !== 'VEC4') return `The TANGENT accessor of ${where} is not a VEC4, so a UV edit cannot rewrite it.`;
  if (typeof attrs?.NORMAL !== 'number') return `The TANGENT accessor of ${where} has no NORMAL beside it, so a UV edit cannot rewrite it.`;
  return null;
}

/** Plain-language refusal for one UV edit, or null when the primitive can take it. Reads the INPUT file's JSON (original indices). */
function uvEditRefusal(json: Json, edit: UvEditOp): string | null {
  const where = `mesh ${edit.mesh}, primitive ${edit.primitive}`;
  const prim = asObj(asList(asObj(asList(json.meshes)[edit.mesh])?.primitives)[edit.primitive]);
  if (!prim) return `The UV edit names ${where}, which does not exist in the file.`;
  const accessorIndex = asObj(prim.attributes)?.[`TEXCOORD_${edit.uvSet}`];
  const acc = typeof accessorIndex === 'number' ? asObj(asList(json.accessors)[accessorIndex]) : null;
  if (!acc) return `${where} has no TEXCOORD_${edit.uvSet} to edit.`;
  if (asObj(prim.extensions)?.KHR_draco_mesh_compression) return `${where} is Draco-compressed; UV editing works only on plain float UVs.`;
  if (acc.sparse !== undefined) return `TEXCOORD_${edit.uvSet} of ${where} is sparse; UV editing works only on plain float UVs.`;
  if (acc.normalized === true || acc.componentType !== FLOAT_COMPONENT || acc.type !== 'VEC2') return `TEXCOORD_${edit.uvSet} of ${where} is quantized (normalized integers); UV editing works only on plain float UVs.`;
  const view = typeof acc.bufferView === 'number' ? asObj(asList(json.bufferViews)[acc.bufferView]) : null;
  if (asObj(view?.extensions)?.EXT_meshopt_compression) return `TEXCOORD_${edit.uvSet} of ${where} is Meshopt-compressed; UV editing works only on plain float UVs.`;
  const tangentRefusal = tangentRefusalFor(json, prim, where);
  if (tangentRefusal) return tangentRefusal;
  // every material the primitive can show (its own, and the variants') must read this UV set and carry no KHR_texture_transform
  const materials = new Set<number>();
  if (typeof prim.material === 'number') materials.add(prim.material);
  for (const m of asList(asObj(asObj(prim.extensions)?.KHR_materials_variants)?.mappings)) {
    const idx = asObj(m)?.material;
    if (typeof idx === 'number') materials.add(idx);
  }
  for (const mi of materials) {
    const slots: Array<{ slot: string; texCoord: number; transformed: boolean }> = [];
    textureSlots(asList(json.materials)[mi], '', slots);
    const wrong = slots.filter((s) => s.texCoord !== edit.uvSet);
    if (wrong.length > 0) return `Material ${mi} of ${where} has texture slots on another UV set (${wrong.map((s) => `${s.slot}: set ${s.texCoord}`).join(', ')}), so editing set ${edit.uvSet} would misalign them.`;
    const moved = slots.filter((s) => s.transformed);
    if (moved.length > 0) return `Material ${mi} of ${where} already has KHR_texture_transform on ${moved.map((s) => s.slot).join(', ')}. It is not combined with a baked UV change.`;
  }
  return null;
}

const isIdentity3x3 = (m: readonly number[]) => [1, 0, 0, 0, 1, 0, 0, 0, 1].every((x, i) => Math.abs(m[i]! - x) <= 1e-12);

/** Why the UV edits cannot be applied, or null. Checks everything before anything changes. */
export function uvEditProblem(inputJson: Json, edits: readonly UvEditOp[]): string | null {
  const seen = new Set<string>();
  for (const e of edits) {
    if (![e.mesh, e.primitive, e.uvSet].every((n) => Number.isInteger(n) && n >= 0)) return 'A UV edit has an invalid mesh, primitive or UV set index.';
    const m = e.matrix;
    if (!Array.isArray(m) || m.length !== 9 || !m.every((x) => typeof x === 'number' && Number.isFinite(x)) || m[2] !== 0 || m[5] !== 0 || m[8] !== 1) return 'A UV edit has a transform that is not a finite 3x3 affine matrix.';
    const key = `${e.mesh}/${e.primitive}/${e.uvSet}`;
    if (seen.has(key)) return `The UV set ${e.uvSet} of mesh ${e.mesh}, primitive ${e.primitive} is edited twice.`;
    seen.add(key);
    if (isIdentity3x3(m)) continue;
    const refusal = uvEditRefusal(inputJson, e);
    if (refusal) return refusal;
  }
  return null;
}

/** Edge count from parents other than the root: how many places use this accessor. */
function usesOf(doc: Document, accessor: Accessor): number {
  return doc.getGraph().listParentEdges(accessor).filter((edge) => edge.getParent() !== doc.getRoot()).length;
}

/**
 * Copy-on-write for a TEXCOORD accessor that something else also uses: gives `prim` a copy of its own for TEXCOORD_n (same
 * buffer, same name) and leaves the original, and every other user of it, untouched. Returns the copy.
 */
export function splitSharedUvAccessor(doc: Document, prim: Primitive, uvSet: number): Accessor {
  return splitSharedAccessor(doc, prim, ('TEXCOORD_' + uvSet));
}

/** The same copy-on-write for any vertex attribute (used for TANGENT). */
function splitSharedAccessor(doc: Document, prim: Primitive, semantic: string): Accessor {
  const original = prim.getAttribute(semantic);
  if (!original) throw new Error(`The primitive has no ${semantic}.`);
  const copy = doc.createAccessor(original.getName()).setType(original.getType()).setArray(original.getArray()!.slice()).setBuffer(original.getBuffer());
  prim.setAttribute(semantic, copy);
  if (usesOf(doc, original) === 0) original.dispose();
  return copy;
}

/**
 * Requirement 15.1 to 15.3: the new TANGENT array for an edited primitive, or null when there is no TANGENT, no NORMAL, or
 * every result is within 1e-7 of the input (a pure offset or uniform positive scale keeps the original bytes). Never adds a TANGENT.
 */
function rewrittenTangents(prim: Primitive, edit: UvEditOp, editedUvs: Float32Array): Float32Array | null {
  const tangent = prim.getAttribute('TANGENT');
  const normal = prim.getAttribute('NORMAL');
  const src = tangent?.getArray();
  const nrm = normal?.getArray();
  if (!tangent || !normal || !(src instanceof Float32Array) || !(nrm instanceof Float32Array) || tangent.getType() !== 'VEC4' || tangent.getNormalized()) {
    if (tangent) throw new Error(`The TANGENT of mesh ${edit.mesh}, primitive ${edit.primitive} is not plain float data a UV edit can rewrite.`);
    return null;
  }
  const [a, b, , c, d] = edit.matrix as [number, number, number, number, number];
  if (!Number.isFinite(a * d - b * c) || a * d - b * c === 0) throw new Error(`The UV edit of mesh ${edit.mesh}, primitive ${edit.primitive} cannot rewrite its TANGENT (singular map).`);
  const position = prim.getAttribute('POSITION');
  const uv = prim.getAttribute(`TEXCOORD_${edit.uvSet}`);
  if (!position || !uv) return null;
  // Read through the accessor so normalized or integer positions are handled; the derivation needs plain numbers per vertex.
  const count = tangent.getCount();
  const positions = new Float64Array(count * 3), before = new Float64Array(count * 2), el: number[] = [];
  for (let v = 0; v < count; v++) {
    position.getElement(v, el); positions[v * 3] = el[0]!; positions[v * 3 + 1] = el[1]!; positions[v * 3 + 2] = el[2]!;
    uv.getElement(v, el); before[v * 2] = el[0]!; before[v * 2 + 1] = el[1]!;
  }
  const indices = prim.getIndices()?.getArray() ?? null;
  const geometry = { positions, positionStride: 3, normals: nrm, normalStride: normal.getElementSize(), uvs: before, indices, vertexCount: count };
  return tangentsAfterUvEdit({ a, b, c, d }, geometry, editedUvs, src);
}

/**
 * Bakes the transform into TEXCOORD_n of each listed primitive. Never adds KHR_texture_transform. Everything is checked and
 * computed before the document changes, so a refusal leaves it as it was. `inputJson` is the input file's JSON (same indices).
 * Returns what was edited; identity transforms are skipped.
 */
export function applyUvEdit(doc: Document, inputJson: Json, edits: readonly UvEditOp[]): Array<{ mesh: number; primitive: number; uvSet: number; split: boolean; tangentRewritten: boolean }> {
  const problem = uvEditProblem(inputJson, edits);
  if (problem) throw new Error(problem);
  const meshes = doc.getRoot().listMeshes();
  const work: Array<{ edit: UvEditOp; prim: Primitive; data: Float32Array; tangents: Float32Array | null }> = [];
  for (const edit of edits) {
    if (isIdentity3x3(edit.matrix)) continue;
    const prim = meshes[edit.mesh]?.listPrimitives()[edit.primitive];
    const acc = prim?.getAttribute(`TEXCOORD_${edit.uvSet}`);
    const source = acc?.getArray();
    if (!prim || !acc || !(source instanceof Float32Array) || acc.getType() !== 'VEC2' || acc.getNormalized()) throw new Error(`Mesh ${edit.mesh}, primitive ${edit.primitive} has no plain float TEXCOORD_${edit.uvSet} to edit.`);
    const [a, b, , c, d, , tx, ty] = edit.matrix as [number, number, number, number, number, number, number, number];
    const data = new Float32Array(source.length);
    for (let i = 0; i + 1 < source.length; i += 2) {
      const u = source[i]!, v = source[i + 1]!;
      data[i] = a * u + c * v + tx;
      data[i + 1] = b * u + d * v + ty;
    }
    if (!data.every(Number.isFinite)) throw new Error(`The UV edit of mesh ${edit.mesh}, primitive ${edit.primitive} would produce values that are not finite numbers.`);
    work.push({ edit, prim, data, tangents: rewrittenTangents(prim, edit, data) });
  }
  const done: Array<{ mesh: number; primitive: number; uvSet: number; split: boolean; tangentRewritten: boolean }> = [];
  for (const { edit, prim, data, tangents } of work) {
    const semantic = `TEXCOORD_${edit.uvSet}`;
    const acc = prim.getAttribute(semantic)!;
    const split = usesOf(doc, acc) > 1;
    (split ? splitSharedUvAccessor(doc, prim, edit.uvSet) : acc).setArray(data);
    if (tangents) {
      const tangent = prim.getAttribute('TANGENT')!;
      (usesOf(doc, tangent) > 1 ? splitSharedAccessor(doc, prim, 'TANGENT') : tangent).setArray(tangents);
    }
    done.push({ mesh: edit.mesh, primitive: edit.primitive, uvSet: edit.uvSet, split, tangentRewritten: tangents !== null });
  }
  return done;
}
