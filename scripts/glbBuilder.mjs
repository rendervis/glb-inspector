// Original, locally generated GLB content for GLB Inspector samples and tests.
// No external assets are used. Plain ESM so it runs under `node` without a build step.

import { encodePng } from './pngTools.mjs';

const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;

/** Pack a glTF JSON document and optional binary payload into a GLB 2.0 container. */
/** @param {unknown} json @param {Uint8Array | null} [bin] */
export function packGlb(json, bin) {
  const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonLen = jsonBytes.length + ((4 - (jsonBytes.length % 4)) % 4);
  const binBytes = bin ? Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength) : null;
  const binLen = binBytes ? binBytes.length + ((4 - (binBytes.length % 4)) % 4) : 0;
  const total = 12 + 8 + jsonLen + (binBytes ? 8 + binLen : 0);

  const out = Buffer.alloc(total); // zero-filled, so BIN padding is already 0x00
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.writeUInt32LE(JSON_CHUNK, 16);
  jsonBytes.copy(out, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLen); // JSON padding is spaces
  if (binBytes) {
    const o = 20 + jsonLen;
    out.writeUInt32LE(binLen, o);
    out.writeUInt32LE(BIN_CHUNK, o + 4);
    binBytes.copy(out, o + 8);
  }
  return out;
}

/** Copy a Node Buffer into a standalone ArrayBuffer (what File.arrayBuffer() returns). */
export function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

// ---- unit cube (24 vertices, flat normals, 36 uint16 indices) ----------------------------------
export function cubeData() {
  const faces = [
    { n: [1, 0, 0], u: [0, 0, -1], v: [0, 1, 0] },
    { n: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
    { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, -1] },
    { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
    { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
    { n: [0, 0, -1], u: [-1, 0, 0], v: [0, 1, 0] },
  ];
  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const indices = new Uint16Array(36);
  const uvs = new Float32Array(24 * 2);
  faces.forEach((f, fi) => {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    corners.forEach(([a, b], ci) => {
      const o = (fi * 4 + ci) * 3;
      for (let k = 0; k < 3; k++) {
        positions[o + k] = 0.5 * (f.n[k] + a * f.u[k] + b * f.v[k]);
        normals[o + k] = f.n[k];
      }
      uvs[(fi * 4 + ci) * 2] = (a + 1) / 2;
      uvs[(fi * 4 + ci) * 2 + 1] = 1 - (b + 1) / 2; // glTF UV origin is the top-left corner
    });
    const base = fi * 4;
    indices.set([base, base + 1, base + 2, base, base + 2, base + 3], fi * 6);
  });
  return { positions, normals, indices, uvs };
}

// ---- dense carved panel, used to make a valid GLB that exceeds the default 10 MiB limit --------
function panelData(n) {
  const half = 0.25;
  const amp = 0.006;
  const freq = 60;
  const positions = new Float32Array(n * n * 3);
  const normals = new Float32Array(n * n * 3);
  const indices = new Uint32Array((n - 1) * (n - 1) * 6);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const x = -half + (2 * half * i) / (n - 1);
      const z = -half + (2 * half * j) / (n - 1);
      const y = amp * Math.sin(x * freq) * Math.cos(z * freq);
      const dydx = amp * freq * Math.cos(x * freq) * Math.cos(z * freq);
      const dydz = -amp * freq * Math.sin(x * freq) * Math.sin(z * freq);
      const len = Math.hypot(dydx, 1, dydz);
      const o = (i * n + j) * 3;
      positions[o] = x; positions[o + 1] = y; positions[o + 2] = z;
      normals[o] = -dydx / len; normals[o + 1] = 1 / len; normals[o + 2] = -dydz / len;
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], positions[o + k]);
        max[k] = Math.max(max[k], positions[o + k]);
      }
    }
  }
  let t = 0;
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < n - 1; j++) {
      const a = i * n + j, b = a + 1, c = a + n, d = c + 1;
      indices.set([a, b, c, c, b, d], t);
      t += 6;
    }
  }
  return { positions, normals, indices, min, max };
}

function concat(...arrays) {
  const total = arrays.reduce((s, a) => s + a.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrays) {
    out.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o);
    o += a.byteLength;
  }
  return out;
}

const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

/**
 * An original side table: top, lower shelf and four legs, built from one shared cube mesh.
 * Parts are placed with node translation + non-uniform scale, so the viewer must keep node
 * transforms intact for the table to look right. Real-world size is about 0.6 x 0.74 x 0.6 m.
 *
 * `dense: true` adds a finely tessellated carved panel on the tabletop (valid, but > 10 MiB).
 */
/** @param {{ dense?: boolean, panelResolution?: number }} [options] */
export function buildFurnitureDocument({ dense = false, panelResolution = 520 } = {}) {
  const cube = cubeData();
  const parts = [cube.positions, cube.normals, cube.indices];
  const bufferViews = [
    { buffer: 0, byteOffset: 0, byteLength: 288, target: ARRAY_BUFFER },
    { buffer: 0, byteOffset: 288, byteLength: 288, target: ARRAY_BUFFER },
    { buffer: 0, byteOffset: 576, byteLength: 72, target: ELEMENT_ARRAY_BUFFER },
  ];
  const accessors = [
    { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
    { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
    { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
  ];
  const meshes = [
    { name: 'OakBox', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] },
    { name: 'DarkBox', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 1 }] },
  ];
  const materials = [
    { name: 'OakWood', pbrMetallicRoughness: { baseColorFactor: [0.62, 0.42, 0.24, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
    { name: 'DarkWood', pbrMetallicRoughness: { baseColorFactor: [0.24, 0.15, 0.11, 1], metallicFactor: 0, roughnessFactor: 0.8 } },
  ];

  const nodes = [
    { name: 'SideTable', children: [1, 2, 3] },
    { name: 'TableTop', mesh: 0, translation: [0, 0.72, 0], scale: [0.6, 0.04, 0.6] },
    { name: 'LowerShelf', mesh: 0, translation: [0, 0.25, 0], scale: [0.5, 0.02, 0.5] },
    { name: 'Legs', children: [4, 5, 6, 7] },
    { name: 'Leg_FrontLeft', mesh: 1, translation: [-0.27, 0.35, 0.27], scale: [0.04, 0.7, 0.04] },
    { name: 'Leg_FrontRight', mesh: 1, translation: [0.27, 0.35, 0.27], scale: [0.04, 0.7, 0.04] },
    { name: 'Leg_BackLeft', mesh: 1, translation: [-0.27, 0.35, -0.27], scale: [0.04, 0.7, 0.04] },
    { name: 'Leg_BackRight', mesh: 1, translation: [0.27, 0.35, -0.27], scale: [0.04, 0.7, 0.04] },
  ];

  if (dense) {
    const p = panelData(panelResolution);
    const base = 648;
    const posBytes = p.positions.byteLength;
    bufferViews.push(
      { buffer: 0, byteOffset: base, byteLength: posBytes, target: ARRAY_BUFFER },
      { buffer: 0, byteOffset: base + posBytes, byteLength: p.normals.byteLength, target: ARRAY_BUFFER },
      { buffer: 0, byteOffset: base + posBytes * 2, byteLength: p.indices.byteLength, target: ELEMENT_ARRAY_BUFFER },
    );
    accessors.push(
      { bufferView: 3, componentType: 5126, count: panelResolution * panelResolution, type: 'VEC3', min: p.min, max: p.max },
      { bufferView: 4, componentType: 5126, count: panelResolution * panelResolution, type: 'VEC3' },
      { bufferView: 5, componentType: 5125, count: p.indices.length, type: 'SCALAR' },
    );
    meshes.push({ name: 'CarvedPanelMesh', primitives: [{ attributes: { POSITION: 3, NORMAL: 4 }, indices: 5, material: 0 }] });
    nodes.push({ name: 'CarvedPanel', mesh: 2, translation: [0, 0.74, 0] });
    nodes[0].children.push(nodes.length - 1);
    parts.push(p.positions, p.normals, p.indices);
  }

  const bin = concat(...parts);
  const json = {
    asset: { version: '2.0', generator: 'GLB Inspector sample generator (original content)' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes, meshes, materials, accessors, bufferViews,
    buffers: [{ byteLength: bin.byteLength }],
  };
  return { json, bin };
}

export function buildSideTableGlb() {
  const { json, bin } = buildFurnitureDocument({ dense: false });
  return packGlb(json, bin);
}

export function buildDenseSideTableGlb() {
  const { json, bin } = buildFurnitureDocument({ dense: true });
  return packGlb(json, bin);
}

/**
 * A structurally valid GLB whose buffer and image reference resources outside the file.
 * Used only for tests and browser verification of request blocking (never shipped as a sample).
 */
/** @param {{ bufferUris?: string[], imageUris?: string[] }} [options] */
export function buildGlbWithExternalReferences({ bufferUris = [], imageUris = [] } = {}) {
  const { json } = buildFurnitureDocument({ dense: false });
  json.buffers = bufferUris.map((uri) => ({ uri, byteLength: 648 }));
  if (json.buffers.length === 0) json.buffers = [{ byteLength: 648 }];
  if (imageUris.length) {
    json.images = imageUris.map((uri) => ({ uri }));
    json.textures = imageUris.map((_, i) => ({ source: i }));
    json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
  }
  return packGlb(json, null);
}

// ---- embedded-texture fixture ---------------------------------------------------------------------------
export const CHECKER_COLORS = { teal: [31, 181, 163], pink: [224, 64, 127] };

/** An original 32x32 checkerboard (8 px cells, teal/pink) with a white marker block in the top-left corner. */
export function buildCheckerPng() {
  const size = 32;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const marker = x < 3 && y < 3;
      const [r, g, b] = marker ? [255, 255, 255] : (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 ? CHECKER_COLORS.teal : CHECKER_COLORS.pink;
      rgba.set([r, g, b, 255], (y * size + x) * 4);
    }
  }
  return encodePng(size, size, rgba);
}

/**
 * A small cube whose base-colour texture is a PNG embedded in the BIN chunk (image.bufferView).
 * Valid, self-contained, about 2.3 KB. Used as a test fixture; it is not offered as a sample in the UI.
 */
export function buildTexturedCubeGlb() {
  const cube = cubeData();
  const png = buildCheckerPng();
  const pngBytes = new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
  const bin = concat(cube.positions, cube.normals, cube.uvs, cube.indices, pngBytes);
  const json = {
    asset: { version: '2.0', generator: 'GLB Inspector sample generator (original content)' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name: 'TexturedCube', mesh: 0, translation: [0, 0.2, 0], scale: [0.4, 0.4, 0.4] }],
    meshes: [{ name: 'CubeMesh', primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    materials: [{ name: 'CheckerPaint', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.9 } }],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
    images: [{ bufferView: 4, mimeType: 'image/png' }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 24, type: 'VEC2' },
      { bufferView: 3, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 288, target: ARRAY_BUFFER },
      { buffer: 0, byteOffset: 288, byteLength: 288, target: ARRAY_BUFFER },
      { buffer: 0, byteOffset: 576, byteLength: 192, target: ARRAY_BUFFER },
      { buffer: 0, byteOffset: 768, byteLength: 72, target: ELEMENT_ARRAY_BUFFER },
      { buffer: 0, byteOffset: 840, byteLength: pngBytes.byteLength },
    ],
    buffers: [{ byteLength: bin.byteLength }],
  };
  return packGlb(json, bin);
}