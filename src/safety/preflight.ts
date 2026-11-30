// Preflight: cheap, pure checks on the declared structure of a glTF that run BEFORE the glTF loader, the image
// decoder, the Khronos validator or any GPU upload. It reads declared counts and image HEADERS only and never
// allocates in proportion to a declared value. Estimates are conservative and are not measurements.
import { resolveBuffers, type Buffers } from '../analysis/accessors';
import { sniffImage } from '../analysis/images';
import type { GlbContainer } from '../glb';
import { LIMIT_NAMES, limitValue, type LimitName } from './limits';
import type { Violation } from './violation';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const index = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const MAX_VIOLATIONS = 20;
const SATURATE = 1e15;
/** Header bytes needed to read any supported image dimensions. */
const HEADER_BYTES = 96 * 1024;

export interface PreflightEstimates {
  nodes: number;
  vertices: number | null;
  indices: number | null;
  renderedTriangles: number | null;
  decodedTextureBytes: number | null;
  /** Upper bound of the bytes of every accessor the loader may allocate, plus the decoded size of meshopt views. */
  decodedGeometryBytes: number | null;
}

export interface PreflightResult {
  violations: Violation[];
  estimates: PreflightEstimates;
}

/** Returns (a view of) the image's first bytes, or null when they cannot be read. */
export type ImageHeaderReader = (imageIndex: number) => Uint8Array | null;

export function preflightGlb(json: Json, byteLength: number, imageHeader: ImageHeaderReader, jsonBytes?: number): PreflightResult {
  const found: Violation[] = [];
  const add = (v: Violation) => { found.push(v); };
  const exceed = (limit: LimitName, value: number, detail: string) => add({ kind: 'exceeds', limit, value, max: limitValue(limit), detail });
  const indeterminate = (limit: LimitName, detail: string) => add({ kind: 'indeterminate', limit, value: null, max: limitValue(limit), detail });

  if (byteLength > limitValue('maxFileBytes')) exceed('maxFileBytes', byteLength, 'The file is larger than the preview can safely hold in memory.');
  if (jsonBytes !== undefined && jsonBytes > limitValue('maxJsonBytes')) exceed('maxJsonBytes', jsonBytes, 'The JSON chunk is larger than it can be parsed safely.');

  const accessors = list(json.accessors);
  const countOf = (accessorIndex: unknown): number | null => {
    const i = index(accessorIndex);
    if (i === null) return null;
    const a = accessors[i];
    if (!isRecord(a)) return null;
    const c = a.count;
    return typeof c === 'number' && Number.isInteger(c) && c >= 0 && Number.isFinite(c) ? c : null;
  };

  // ---- nodes -------------------------------------------------------------------------------------------
  const nodes = list(json.nodes);
  const nodeCount = nodes.length;
  const nodesOk = nodeCount <= limitValue('maxNodes');
  if (!nodesOk) exceed('maxNodes', nodeCount, 'The scene graph is too large to build.');

  // ---- meshes: declared vertices, indices, triangles ---------------------------------------------------
  let vertexTotal = 0;
  let indexTotal = 0;
  let vertexOk = true;
  let indexOk = true;
  const meshTriangles: Array<number | null> = [];
  const meshes = list(json.meshes);
  const bufferViews = list(json.bufferViews);
  let draco = 0;
  let dracoDetail = '';
  let meshopt = 0;
  let meshoptDetail = '';
  const meshoptDecoded = new Map<number, number>(); // bufferView index -> count x byteStride
  const bufferLength = (i: unknown): number | null => {
    const k = index(i);
    const b = k === null ? undefined : list(json.buffers)[k];
    return isRecord(b) && typeof b.byteLength === 'number' && Number.isInteger(b.byteLength) && b.byteLength >= 0 ? b.byteLength : null;
  };
  /** The slice [byteOffset, byteOffset + byteLength) must be a positive range inside the buffer. */
  const rangeProblem = (what: string, bufferIndex: unknown, offset: unknown, length: unknown): string | null => {
    const total = bufferLength(bufferIndex);
    const o = offset === undefined ? 0 : index(offset);
    const l = index(length);
    if (total === null) return `${what} refers to a missing buffer.`;
    if (o === null || l === null || l === 0) return `${what} has no valid byteOffset and byteLength.`;
    if (o + l > total) return `${what} lies outside its buffer.`;
    return null;
  };
  const dracoProblem = (ext: unknown): string | null => {
    if (!isRecord(ext)) return 'KHR_draco_mesh_compression has no extension object.';
    const view = bufferViews[index(ext.bufferView) ?? -1];
    if (!isRecord(view)) return 'KHR_draco_mesh_compression has no valid bufferView.';
    if (!isRecord(ext.attributes)) return 'KHR_draco_mesh_compression declares no attributes.';
    return rangeProblem('The Draco bufferView', view.buffer, view.byteOffset, view.byteLength);
  };
  const MODES = ['ATTRIBUTES', 'TRIANGLES', 'INDICES'];
  const FILTERS = ['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'];
  const meshoptProblem = (ext: unknown): { decoded: number } | string => {
    if (!isRecord(ext)) return 'EXT_meshopt_compression has no extension object.';
    const count = index(ext.count);
    const stride = index(ext.byteStride);
    if (count === null || count < 1 || count > 2 ** 31) return 'EXT_meshopt_compression declares an unusable count.';
    if (stride === null || stride < 1 || stride > 256) return 'EXT_meshopt_compression declares an unusable byteStride.';
    if (typeof ext.mode !== 'string' || !MODES.includes(ext.mode)) return 'EXT_meshopt_compression declares an unknown mode.';
    if (ext.filter !== undefined && (typeof ext.filter !== 'string' || !FILTERS.includes(ext.filter))) return 'EXT_meshopt_compression declares an unknown filter.';
    if (ext.mode === 'ATTRIBUTES' ? stride % 4 !== 0 : stride !== 2 && stride !== 4) return 'EXT_meshopt_compression declares a byteStride that its mode does not allow.';
    const range = rangeProblem('The meshopt compressed data', ext.buffer, ext.byteOffset, ext.byteLength);
    return range ?? { decoded: count * stride };
  };
  for (let m = 0; m < meshes.length; m++) {
    const mesh = meshes[m];
    let triangles: number | null = 0;
    for (const prim of isRecord(mesh) ? list(mesh.primitives) : []) {
      const p = isRecord(prim) ? prim : {};
      if (isRecord(p.extensions) && 'KHR_draco_mesh_compression' in p.extensions) {
        // The accessors of a Draco primitive still declare count, type and componentType, so the normal path below bounds it.
        const problem = dracoProblem(p.extensions.KHR_draco_mesh_compression);
        if (problem !== null) { draco++; dracoDetail ||= problem; vertexOk = false; triangles = null; continue; }
      }
      const attributes = isRecord(p.attributes) ? p.attributes : {};
      const vertices = countOf(attributes.POSITION);
      if (vertices === null) { vertexOk = false; triangles = null; continue; }
      vertexTotal += vertices;
      let drawCount = vertices;
      if (p.indices !== undefined) {
        const idx = countOf(p.indices);
        if (idx === null) { indexOk = false; triangles = null; continue; }
        indexTotal += idx;
        drawCount = idx;
      }
      const mode = typeof p.mode === 'number' ? p.mode : 4;
      const t = mode === 4 ? Math.floor(drawCount / 3) : mode === 5 || mode === 6 ? Math.max(0, drawCount - 2) : 0;
      if (triangles !== null) triangles += t;
    }
    meshTriangles.push(triangles);
  }
  bufferViews.forEach((view, vi) => {
    if (!isRecord(view) || !isRecord(view.extensions) || !('EXT_meshopt_compression' in view.extensions)) return;
    const r = meshoptProblem(view.extensions.EXT_meshopt_compression);
    if (typeof r === 'string') { meshopt++; meshoptDetail ||= r; } else meshoptDecoded.set(vi, r.decoded);
  });
  for (const buffer of list(json.buffers)) {
    if (!isRecord(buffer) || !isRecord(buffer.extensions) || !('EXT_meshopt_compression' in buffer.extensions)) continue;
    const ext = buffer.extensions.EXT_meshopt_compression; // a fallback buffer: it holds no data, so only the flag is checked
    if (!isRecord(ext) || (ext.fallback !== undefined && typeof ext.fallback !== 'boolean')) { meshopt++; meshoptDetail ||= 'EXT_meshopt_compression on a buffer is not a valid object.'; }
  }
  if (draco > 0) indeterminate('maxVertices', `${draco} primitive(s) use KHR_draco_mesh_compression that cannot be bounded: ${dracoDetail}`);
  else if (!vertexOk) indeterminate('maxVertices', 'A primitive has no usable POSITION accessor count.');
  if (!indexOk) indeterminate('maxIndices', 'A primitive has no usable index accessor count.');
  if (meshopt > 0) indeterminate('maxIndices', `${meshopt} EXT_meshopt_compression declaration(s) cannot be bounded: ${meshoptDetail}`);
  if (vertexOk && vertexTotal > limitValue('maxVertices')) exceed('maxVertices', vertexTotal, 'Declared vertices across all primitives.');
  if (indexOk && indexTotal > limitValue('maxIndices')) exceed('maxIndices', indexTotal, 'Declared indices across all primitives.');

  // ---- every accessor the loader may allocate for -----------------------------------------------------------
  const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
  const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  let accessorTotal = 0;
  let accessorsReadable = true;
  accessors.forEach((a, i) => {
    if (!isRecord(a)) return;
    const count = a.count;
    const per = COMPONENTS[String(a.type)];
    const size = BYTES[a.componentType as number];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || !per || !size) { accessorsReadable = false; indeterminate('maxAccessorBytes', `Accessor ${i} has an unusable count, type or component type, so what the loader would allocate cannot be bounded.`); return; }
    const bytes = count * per * size;
    // An accessor on a meshopt view must fit inside the decoded size the extension declares (count x byteStride).
    const decodedView = meshoptDecoded.get(index(a.bufferView) ?? -1);
    if (decodedView !== undefined) {
      const offset = a.byteOffset === undefined ? 0 : index(a.byteOffset);
      const view = bufferViews[index(a.bufferView) ?? -1];
      const viewStride = isRecord(view) ? index(view.byteStride) : null;
      const step = viewStride !== null && viewStride > 0 ? viewStride : per * size;
      const needed = count === 0 ? 0 : (count - 1) * step + per * size;
      if (offset === null || offset + needed > decodedView) { accessorsReadable = false; indeterminate('maxDecodedGeometryBytes', `Accessor ${i} needs more bytes than its meshopt-compressed bufferView declares it decodes to.`); }
    } // exact in double precision up to 2^53; larger values are far above every limit
    accessorTotal = Math.min(SATURATE, accessorTotal + bytes);
    if (bytes > limitValue('maxAccessorBytes')) exceed('maxAccessorBytes', bytes, `Accessor ${i} would need this many bytes if the loader allocates it (no data is read to find out).`);
    const sparse = a.sparse;
    if (isRecord(sparse)) { const sc = sparse.count; if (typeof sc !== 'number' || !Number.isInteger(sc) || sc < 0 || sc > count) indeterminate('maxAccessorBytes', `Accessor ${i} declares an invalid sparse count.`); }
  });
  // Decoded meshopt views are added on top of the accessor sizes: conservative, and the view may hold more than its accessors.
  let meshoptBytes = 0;
  for (const d of meshoptDecoded.values()) meshoptBytes = Math.min(SATURATE, meshoptBytes + d);
  const geometryBytes = Math.min(SATURATE, accessorTotal + meshoptBytes);
  if (accessorsReadable && geometryBytes > limitValue('maxDecodedGeometryBytes')) exceed('maxDecodedGeometryBytes', geometryBytes, 'Sum of the bytes of every accessor the loader may allocate, plus decoded meshopt data.');
  // Attribute counts must agree before the loader sees them: a mismatch is a schema error found only after allocation.
  meshes.forEach((mesh, mi) => {
    for (const [pi, prim] of (isRecord(mesh) ? list(mesh.primitives) : []).entries()) {
      if (!isRecord(prim) || !isRecord(prim.attributes)) continue;
      const pos = countOf(prim.attributes.POSITION);
      const groups: Array<[string, Record<string, unknown>]> = [['attributes', prim.attributes], ...list(prim.targets).map((t, k): [string, Record<string, unknown>] => [`target ${k}`, isRecord(t) ? t : {}])];
      for (const [label, group] of groups) for (const [semantic, ref] of Object.entries(group)) {
        const c = countOf(ref);
        if (pos !== null && c !== null && c !== pos) indeterminate('maxVertices', `Mesh ${mi} primitive ${pi}: ${label} ${semantic} has ${c} entries but POSITION has ${pos}.`);
      }
    }
  });

  // ---- scene graph: iterative DFS, cycles, depth, reuse and instancing ---------------------------------
  let renderedTriangles: number | null = 0;
  if (nodesOk) {
    // The loader builds EVERY scene (and every camera and animation target), not just the default one, so the whole
    // node array is checked: every node is a potential start of a walk, whether or not a scene lists it.
    const sceneRoots: number[] = [];
    for (const scene of list(json.scenes)) if (isRecord(scene)) for (const n of list(scene.nodes)) { const i = index(n); if (i !== null && i < nodeCount) sceneRoots.push(i); }
    const roots: number[] = [...sceneRoots, ...Array.from({ length: nodeCount }, (_, i) => i)];
    const children = (n: number): number[] => {
      const node = nodes[n];
      const out: number[] = [];
      if (isRecord(node)) for (const c of list(node.children)) { const i = index(c); if (i !== null && i < nodeCount) out.push(i); }
      return out;
    };
    const colour = new Uint8Array(nodeCount);
    const post: number[] = [];
    let cycle = false;
    let maxDepth = 0;
    for (const root of roots) {
      if (colour[root] !== 0) continue;
      const stack: Array<{ n: number; kids: number[]; next: number }> = [{ n: root, kids: children(root), next: 0 }];
      colour[root] = 1;
      while (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        if (stack.length > maxDepth) maxDepth = stack.length;
        if (top.next >= top.kids.length) { colour[top.n] = 2; post.push(top.n); stack.pop(); continue; }
        const child = top.kids[top.next++]!;
        if (colour[child] === 1) { cycle = true; continue; }
        if (colour[child] === 0) {
          colour[child] = 1;
          stack.push({ n: child, kids: children(child), next: 0 });
        }
      }
    }
    if (cycle) exceed('maxNodeDepth', maxDepth, 'The node hierarchy contains a cycle.');
    else if (maxDepth > limitValue('maxNodeDepth')) exceed('maxNodeDepth', maxDepth, 'The node hierarchy is deeper than scene code can safely walk.');

    // paths from the roots to each node (a node reused by several parents is drawn several times)
    const paths = new Float64Array(nodeCount);
    for (const root of sceneRoots) paths[root] += 1; // drawn once per scene that lists it
    let total: number | null = cycle ? null : 0;
    if (!cycle) {
      for (let i = post.length - 1; i >= 0; i--) {
        const n = post[i]!;
        const p = Math.min(paths[n]!, SATURATE);
        paths[n] = p;
        for (const c of children(n)) paths[c] = Math.min(paths[c]! + p, SATURATE);
      }
      for (const n of post) {
        const node = nodes[n];
        if (!isRecord(node)) continue;
        const mesh = index(node.mesh);
        if (mesh === null || mesh >= meshTriangles.length) continue;
        let instances = 1;
        const inst = isRecord(node.extensions) && isRecord(node.extensions.EXT_mesh_gpu_instancing) ? node.extensions.EXT_mesh_gpu_instancing : null;
        if (inst) {
          const attrs = isRecord(inst.attributes) ? inst.attributes : {};
          const first = [attrs.TRANSLATION, attrs.ROTATION, attrs.SCALE].find((a) => index(a) !== null);
          const c = first === undefined ? null : countOf(first);
          if (c === null) indeterminate('maxInstancesPerNode', `Node ${n} uses EXT_mesh_gpu_instancing without a readable instance count.`);
          else {
            instances = c;
            if (c > limitValue('maxInstancesPerNode')) exceed('maxInstancesPerNode', c, `Node ${n} declares this many GPU instances.`);
          }
        }
        const t = meshTriangles[mesh];
        if (t === null || t === undefined) { total = null; continue; }
        if (total !== null) total = Math.min(SATURATE, total + t * instances * paths[n]!);
      }
    }
    renderedTriangles = total;
    if (total !== null && total > limitValue('maxRenderedTriangles')) exceed('maxRenderedTriangles', total, 'Triangles drawn per frame, counting node reuse and instancing.');
    if (total === null && !cycle && vertexOk && indexOk && draco === 0) indeterminate('maxRenderedTriangles', 'The rendered triangle count could not be computed from the declared data.');
  } else {
    renderedTriangles = null;
  }

  // ---- images and textures -------------------------------------------------------------------------------
  const images = list(json.images);
  const imageBytesEst: Array<number | null> = images.map(() => null);
  let imageOk = true;
  let largest = 0;
  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    const raw = isRecord(image) ? image : {};
    const hasBytes = index(raw.bufferView) !== null || (typeof raw.uri === 'string' && raw.uri.startsWith('data:'));
    if (!hasBytes) continue; // external or empty: nothing is decoded from it here
    const header = imageHeader(i);
    const sniffed = header ? sniffImage(header) : null;
    if (!sniffed || !sniffed.mime) { imageOk = false; indeterminate('maxImageSide', `Image ${i} has an unreadable or unknown header, so its dimensions cannot be bounded.`); continue; }
    if (sniffed.mime === 'image/ktx2') { imageOk = false; indeterminate('maxDecodedTextureBytes', `Image ${i} is KTX2/Basis data whose transcoded size cannot be bounded before decoding.`); continue; }
    if (!sniffed.width || !sniffed.height) { imageOk = false; indeterminate('maxImageSide', `Image ${i} (${sniffed.mime}) declares no readable dimensions.`); continue; }
    largest = Math.max(largest, sniffed.width, sniffed.height);
    if (sniffed.width > limitValue('maxImageSide') || sniffed.height > limitValue('maxImageSide')) {
      exceed('maxImageSide', Math.max(sniffed.width, sniffed.height), `Image ${i} declares ${sniffed.width} x ${sniffed.height} px; it was not decoded.`);
    }
    imageBytesEst[i] = Math.ceil(sniffed.width * sniffed.height * 4 * (4 / 3));
  }
  // one count per texture reference, plus images no material references (the analysis decodes those once)
  const refsPerTexture = new Map<number, number>();
  for (const material of list(json.materials)) countTextureRefs(material, refsPerTexture, 0);
  const textures = list(json.textures);
  const imageRefs = new Map<number, number>();
  for (const [texture, refs] of refsPerTexture) {
    const t = textures[texture];
    if (!isRecord(t)) continue;
    const candidates = [t.source, ...(isRecord(t.extensions) ? Object.values(t.extensions).map((e) => (isRecord(e) ? e.source : undefined)) : [])];
    const src = candidates.map(index).find((c): c is number => c !== null && c < images.length);
    if (src !== undefined) imageRefs.set(src, (imageRefs.get(src) ?? 0) + refs);
  }
  let decoded: number | null = 0;
  for (let i = 0; i < images.length; i++) {
    const est = imageBytesEst[i];
    const refs = Math.max(1, imageRefs.get(i) ?? 0);
    if (est === null) {
      const raw = images[i];
      const hasBytes = isRecord(raw) && (index(raw.bufferView) !== null || (typeof raw.uri === 'string' && raw.uri.startsWith('data:')));
      if (hasBytes) decoded = null;
      continue;
    }
    if (decoded !== null) decoded = Math.min(SATURATE, decoded + est * refs);
  }
  if (decoded !== null && imageOk && decoded > limitValue('maxDecodedTextureBytes')) {
    exceed('maxDecodedTextureBytes', decoded, `Estimated decoded size of all texture references (largest edge ${largest} px).`);
  }
  if (decoded !== null && !imageOk) decoded = null;

  found.sort((a, b) => LIMIT_NAMES.indexOf(a.limit) - LIMIT_NAMES.indexOf(b.limit));
  return {
    violations: found.slice(0, MAX_VIOLATIONS),
    estimates: {
      nodes: nodeCount,
      vertices: vertexOk ? vertexTotal : null,
      indices: indexOk ? indexTotal : null,
      renderedTriangles,
      decodedTextureBytes: decoded,
      decodedGeometryBytes: accessorsReadable ? geometryBytes : null,
    },
  };
}

function countTextureRefs(value: unknown, out: Map<number, number>, depth: number): void {
  if (!isRecord(value) || depth > 6) return;
  for (const [key, child] of Object.entries(value)) {
    if (!isRecord(child)) continue;
    if (key.endsWith('Texture') && index(child.index) !== null) {
      const t = child.index as number;
      out.set(t, (out.get(t) ?? 0) + 1);
    } else if (key === 'pbrMetallicRoughness' || key === 'extensions' || depth > 0) {
      countTextureRefs(child, out, depth + 1);
    }
  }
}

/** Header reader for a parsed container: buffer-view images are views, data URIs decode only a prefix. */
export function headerReaderFor(json: Json, buffers: Buffers): ImageHeaderReader {
  const images = list(json.images);
  return (i) => {
    const image = images[i];
    if (!isRecord(image)) return null;
    const view = index(image.bufferView) !== null ? bufferViews(json)[image.bufferView as number] : undefined;
    if (isRecord(view)) {
      const chunk = typeof view.buffer === 'number' ? buffers.chunks[view.buffer] : null;
      const offset = typeof view.byteOffset === 'number' ? view.byteOffset : 0;
      const length = typeof view.byteLength === 'number' ? view.byteLength : 0;
      if (!chunk || offset < 0 || length < 0 || offset + length > chunk.length) return null;
      return chunk.subarray(offset, offset + Math.min(length, HEADER_BYTES));
    }
    if (typeof image.uri === 'string') {
      const marker = image.uri.indexOf(';base64,');
      if (!image.uri.startsWith('data:') || marker < 0) return null;
      const start = marker + 8;
      const slice = image.uri.slice(start, start + Math.ceil((HEADER_BYTES * 4) / 3 / 4) * 4);
      try {
        const binary = atob(slice.length % 4 === 0 ? slice : slice.slice(0, slice.length - (slice.length % 4)));
        const out = new Uint8Array(binary.length);
        for (let k = 0; k < binary.length; k++) out[k] = binary.charCodeAt(k);
        return out;
      } catch {
        return null;
      }
    }
    return null;
  };
}
const bufferViews = (json: Json): unknown[] => list(json.bufferViews);

/** Convenience for a validated container. */
export function preflightContainer(buffer: ArrayBuffer, container: GlbContainer): PreflightResult {
  const { json, binChunk, chunks } = container;
  const bin = binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null;
  const buffers = resolveBuffers(json, bin);
  return preflightGlb(json, buffer.byteLength, headerReaderFor(json, buffers), chunks[0]?.length);
}