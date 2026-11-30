// Small deterministic GLB fixtures with known defects and clean controls. Original content, generated locally.
// Each builder documents the exact values the analysis is expected to report.
import { buildCheckerPng, buildFurnitureDocument, cubeData, packGlb } from './glbBuilder.mjs';
import { encodePng } from './pngTools.mjs';

const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const FLOAT = 5126, UNSIGNED_SHORT = 5123, UNSIGNED_INT = 5125;
const ASSET = { version: '2.0', generator: 'GLB Inspector fixture generator (original content)' };

class Writer {
  constructor() { this.parts = []; this.length = 0; this.bufferViews = []; this.accessors = []; }
  bytes(u8, target) {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) { this.parts.push(new Uint8Array(pad)); this.length += pad; }
    const view = { buffer: 0, byteOffset: this.length, byteLength: u8.byteLength };
    if (target) view.target = target;
    this.parts.push(u8);
    this.length += u8.byteLength;
    this.bufferViews.push(view);
    return this.bufferViews.length - 1;
  }
  typed(array, target) { return this.bytes(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), target); }
  accessor(view, componentType, count, type, extra = {}) { this.accessors.push({ bufferView: view, componentType, count, type, ...extra }); return this.accessors.length - 1; }
  vec3(array, withBounds = true) {
    const extra = {};
    if (withBounds) {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < array.length; i += 3) for (let k = 0; k < 3; k++) if (Number.isFinite(array[i + k])) { min[k] = Math.min(min[k], array[i + k]); max[k] = Math.max(max[k], array[i + k]); }
      if (min.every(Number.isFinite)) { extra.min = min; extra.max = max; }
    }
    return this.accessor(this.typed(array, ARRAY_BUFFER), FLOAT, array.length / 3, 'VEC3', extra);
  }
  vec2(array) { return this.accessor(this.typed(array, ARRAY_BUFFER), FLOAT, array.length / 2, 'VEC2'); }
  vec4(array) { return this.accessor(this.typed(array, ARRAY_BUFFER), FLOAT, array.length / 4, 'VEC4'); }
  indices(array, componentType = UNSIGNED_SHORT) {
    const typed = componentType === UNSIGNED_INT ? Uint32Array.from(array) : Uint16Array.from(array);
    return this.accessor(this.typed(typed, ELEMENT_ARRAY_BUFFER), componentType, typed.length, 'SCALAR');
  }
  image(png) { return this.bytes(new Uint8Array(png.buffer, png.byteOffset, png.byteLength)); }
  finish(json) {
    const bin = new Uint8Array(this.length + ((4 - (this.length % 4)) % 4));
    let o = 0;
    for (const part of this.parts) { bin.set(part, o); o += part.byteLength; }
    return packGlb({ asset: ASSET, ...json, buffers: [{ byteLength: bin.length }], bufferViews: this.bufferViews, accessors: this.accessors }, bin);
  }
}

/** Unit cube geometry; `uv` can be 'normal', 'none' or 'nan' (first UV value is NaN). Returns accessor indices. */
function addCube(w, { uv = 'normal' } = {}) {
  const c = cubeData();
  const attributes = { POSITION: w.vec3(c.positions), NORMAL: w.vec3(c.normals, false) };
  if (uv !== 'none') {
    const uvs = Float32Array.from(c.uvs);
    if (uv === 'nan') uvs[0] = NaN;
    attributes.TEXCOORD_0 = w.vec2(uvs);
  }
  return { attributes, indices: w.indices(c.indices) };
}

const texturedMaterial = (name, texture) => ({ name, pbrMetallicRoughness: { baseColorTexture: { index: texture }, metallicFactor: 0, roughnessFactor: 0.8 } });
const plainMaterial = (name, color = [0.6, 0.5, 0.4, 1]) => ({ name, pbrMetallicRoughness: { baseColorFactor: color, metallicFactor: 0, roughnessFactor: 0.8 } });
const QUARTER_TURN_Y = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

/** Clean control: named parts, valid UVs, one valid embedded texture. Expected: no errors, no warnings. */
export function buildCleanTexturedGlb() {
  const w = new Writer();
  const cube = addCube(w);
  const image = w.image(buildCheckerPng());
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Block', mesh: 0, scale: [0.5, 0.5, 0.5] }],
    meshes: [{ name: 'BlockMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [texturedMaterial('Checker', 0)],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/** Three nodes draw the cube: one named, one with no name, one whose name is only whitespace; a nameless group without a mesh is fine. */
export function buildUnnamedMeshGlb() {
  const w = new Writer();
  const cube = addCube(w);
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Group', children: [1, 2, 3, 4] }, { name: 'Named', mesh: 0 }, { mesh: 0, translation: [2, 0, 0] }, { name: '   ', mesh: 0, translation: [4, 0, 0] }, { children: [] }],
    meshes: [{ name: 'CubeMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [plainMaterial('Plain')],
  });
}

/** Material 0 uses a texture on TEXCOORD_0, but node 0's primitive has no TEXCOORD_0 -> one uv-missing error. Node 1 is a clean control. */
export function buildMissingUvGlb() {
  const w = new Writer();
  const noUv = addCube(w, { uv: 'none' });
  const withUv = addCube(w);
  const image = w.image(buildCheckerPng());
  return w.finish({
    scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'SeatCushion', mesh: 0 }, { name: 'Frame', mesh: 1, translation: [2, 0, 0] }],
    meshes: [{ name: 'SeatMesh', primitives: [{ ...noUv, material: 0 }] }, { name: 'FrameMesh', primitives: [{ ...withUv, material: 1 }] }],
    materials: [texturedMaterial('Upholstery', 0), plainMaterial('Wood')],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/** POSITION[0] is NaN, TEXCOORD_0[0] is NaN, and one index (99) points past the 24 vertices. */
export function buildInvalidDataGlb() {
  const w = new Writer();
  const c = cubeData();
  const positions = Float32Array.from(c.positions);
  positions[0] = NaN;
  const uvs = Float32Array.from(c.uvs);
  uvs[0] = NaN;
  const indices = Array.from(c.indices);
  indices[35] = 99;
  const attributes = { POSITION: w.vec3(positions), NORMAL: w.vec3(c.normals, false), TEXCOORD_0: w.vec2(uvs) };
  const image = w.image(buildCheckerPng());
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Corrupt', mesh: 0 }],
    meshes: [{ name: 'CorruptMesh', primitives: [{ attributes, indices: w.indices(indices), material: 0 }] }],
    materials: [texturedMaterial('Checker', 0)],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/**
 * 7 vertices, 4 triangles: [0,1,2] ok, [2,1,3] ok, [0,0,1] has no 3D area (sample triangle 2),
 * [4,5,6] has a real 3D area but all three UVs are identical (sample triangle 3).
 * Expected: degenerate triangles = 1, UV-degenerate triangles = 1.
 */
export function buildDegenerateGlb() {
  const w = new Writer();
  const positions = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1]);
  const uvs = Float32Array.from([0, 0, 1, 0, 0, 1, 1, 1, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const attributes = { POSITION: w.vec3(positions), TEXCOORD_0: w.vec2(uvs) };
  const image = w.image(buildCheckerPng());
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Panel', mesh: 0 }],
    meshes: [{ name: 'PanelMesh', primitives: [{ attributes, indices: w.indices([0, 1, 2, 2, 1, 3, 0, 0, 1, 4, 5, 6]), material: 0 }] }],
    materials: [texturedMaterial('Checker', 0)],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/** The PNG header is valid (32x32) but the data is cut short, so decoding must fail. */
export function buildCorruptTextureGlb() {
  const w = new Writer();
  const cube = addCube(w);
  const whole = buildCheckerPng();
  const image = w.image(new Uint8Array(whole.buffer, whole.byteOffset, 70));
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Panel', mesh: 0 }],
    meshes: [{ name: 'PanelMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [texturedMaterial('Fabric', 0)],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/** A valid 2560x256 PNG: over a 2048 texture budget, and not power-of-two. */
export function buildWideTextureGlb() {
  const w = new Writer();
  const cube = addCube(w);
  const rgba = new Uint8Array(2560 * 256 * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([180, 140, 90, 255], i);
  const png = encodePng(2560, 256, rgba);
  const image = w.image(new Uint8Array(png.buffer, png.byteOffset, png.byteLength));
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Trim', mesh: 0 }],
    meshes: [{ name: 'TrimMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [texturedMaterial('Veneer', 0)],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/**
 * Root (translate 10,0,0; rotate 90 deg about Y) -> child (translate 1,0,0; scale 1,2,3) holding a unit cube.
 * Hand-computed world bounds: x 8.5..11.5, y -1..1, z -1.5..-0.5 (size 3 x 2 x 1).
 */
export function buildTransformedGlb() {
  const w = new Writer();
  const cube = addCube(w);
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Root', translation: [10, 0, 0], rotation: QUARTER_TURN_Y, children: [1] }, { name: 'Box', mesh: 0, translation: [1, 0, 0], scale: [1, 2, 3] }],
    meshes: [{ name: 'BoxMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [plainMaterial('Plain')],
  });
}

/**
 * One cube mesh (12 triangles) instanced at (0,0,0), (2,0,0), (0,3,0) with EXT_mesh_gpu_instancing.
 * Expected: authored 12, rendered 36; bounds x -0.5..2.5, y -0.5..3.5, z -0.5..0.5 (approximate).
 */
export function buildInstancedGlb() {
  const w = new Writer();
  const cube = addCube(w);
  const translation = w.vec3(Float32Array.from([0, 0, 0, 2, 0, 0, 0, 3, 0]), false);
  return w.finish({
    extensionsUsed: ['EXT_mesh_gpu_instancing'],
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Instances', mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translation } } } }],
    meshes: [{ name: 'CubeMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [plainMaterial('Plain')],
  });
}

/**
 * Five vertices; five primitives: TRIANGLES (6 indices = 2), TRIANGLE_STRIP (5 = 3), TRIANGLE_FAN (5 = 3),
 * LINES (4 indices) and POINTS. Expected: authored triangles 8, non-triangle primitives 2.
 */
export function buildPrimitiveModesGlb() {
  const w = new Writer();
  const positions = w.vec3(Float32Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.5, 2, 0]));
  const attributes = { POSITION: positions };
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Shapes', mesh: 0 }],
    meshes: [{
      name: 'ShapeMesh',
      primitives: [
        { attributes, indices: w.indices([0, 1, 2, 0, 2, 3]), mode: 4 },
        { attributes, indices: w.indices([0, 1, 3, 2, 4]), mode: 5 },
        { attributes, indices: w.indices([0, 1, 2, 3, 4]), mode: 6 },
        { attributes, indices: w.indices([0, 1, 2, 3]), mode: 1 },
        { attributes, mode: 0 },
      ],
    }],
  });
}

/**
 * Geometry marked as Draco-compressed (no readable data). Accessor counts still give 36 indices = 12 triangles, and the
 * textured material still lacks TEXCOORD_0 so uv-coverage can decide from JSON. Data-dependent checks must be "not checked".
 */
export function buildDracoLikeGlb() {
  const w = new Writer();
  const image = w.image(buildCheckerPng());
  const fakeView = w.bytes(new Uint8Array(8));
  w.accessors.push({ componentType: FLOAT, count: 24, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }); // 0 POSITION
  w.accessors.push({ componentType: UNSIGNED_SHORT, count: 36, type: 'SCALAR' }); // 1 indices
  return w.finish({
    extensionsUsed: ['KHR_draco_mesh_compression'], extensionsRequired: ['KHR_draco_mesh_compression'],
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Packed', mesh: 0 }],
    meshes: [{ name: 'PackedMesh', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, extensions: { KHR_draco_mesh_compression: { bufferView: fakeView, attributes: { POSITION: 0 } } } }] }],
    materials: [texturedMaterial('Fabric', 0)],
    textures: [{ source: 0 }], images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/**
 * Demo chair-like arrangement of four cubes with known problems, used as an optional sample:
 *  - Seat: textured material but no UV set            -> error (missing UV set)
 *  - Backrest: texture image is truncated             -> error (cannot be decoded; the viewer silently drops it)
 *  - Armrest: valid but 2560x256 texture               -> warning (texture budget) and a validator NPOT warning
 *  - Base: plain material with UVs                    -> clean
 */
export function buildDefectsDemoGlb() {
  const w = new Writer();
  const noUv = addCube(w, { uv: 'none' });
  const withUv = addCube(w);
  const good = buildCheckerPng();
  const goodImage = w.image(new Uint8Array(good.buffer, good.byteOffset, good.byteLength));
  const corruptImage = w.image(new Uint8Array(good.buffer, good.byteOffset, 70));
  const rgba = new Uint8Array(2560 * 256 * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([150, 110, 70, 255], i);
  const wide = encodePng(2560, 256, rgba);
  const wideImage = w.image(new Uint8Array(wide.buffer, wide.byteOffset, wide.byteLength));
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'Demo chair', children: [1, 2, 3, 4] },
      { name: 'Seat', mesh: 0, translation: [0, 0.45, 0], scale: [0.6, 0.12, 0.6] },
      { name: 'Backrest', mesh: 1, translation: [0, 0.85, -0.26], scale: [0.6, 0.7, 0.08] },
      { name: 'Armrest', mesh: 2, translation: [0.36, 0.62, 0], scale: [0.08, 0.1, 0.5] },
      { name: 'Base', mesh: 3, translation: [0, 0.2, 0], scale: [0.45, 0.4, 0.45] },
    ],
    meshes: [
      { name: 'SeatMesh', primitives: [{ ...noUv, material: 0 }] },
      { name: 'BackrestMesh', primitives: [{ ...withUv, material: 1 }] },
      { name: 'ArmrestMesh', primitives: [{ ...withUv, material: 2 }] },
      { name: 'BaseMesh', primitives: [{ ...withUv, material: 3 }] },
    ],
    materials: [texturedMaterial('Upholstery', 0), texturedMaterial('Fabric', 1), texturedMaterial('Trim', 2), plainMaterial('Wood', [0.45, 0.3, 0.18, 1])],
    textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
    images: [{ name: 'upholstery', bufferView: goodImage, mimeType: 'image/png' }, { name: 'fabric', bufferView: corruptImage, mimeType: 'image/png' }, { name: 'trim', bufferView: wideImage, mimeType: 'image/png' }],
  });
}

/** A tiny GLB whose embedded PNG only DECLARES 20000 x 20000 pixels in its header; there is no pixel data at all. */
export function buildForgedImageGlb(width = 20000, height = 20000) {
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  const json = {
    asset: ASSET, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Forged' }],
    buffers: [{ byteLength: png.length }], bufferViews: [{ buffer: 0, byteLength: png.length }],
    images: [{ bufferView: 0, mimeType: 'image/png' }], textures: [{ source: 0 }],
    materials: [{ name: 'M', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  };
  return packGlb(json, png);
}

// ---- optimize workflow fixtures ---------------------------------------------------------------------------------------------
/** A deterministic RGBA PNG: smooth gradient, optional alpha ramp. */
export function gradientPng(width, height, { alpha = false, detail = false } = {}) {
  const rgba = new Uint8Array(width * height * 4);
  let seed = 12345; // deterministic detail, so the demo texture is not trivially compressible
  const noise = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % 5 - 2; };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    const n = detail ? noise() : 0;
    rgba[i] = Math.max(0, Math.min(255, Math.round((x * 255) / Math.max(1, width - 1)) + n));
    rgba[i + 1] = Math.max(0, Math.min(255, Math.round((y * 255) / Math.max(1, height - 1)) + n));
    rgba[i + 2] = Math.max(0, Math.min(255, 96 + n));
    rgba[i + 3] = alpha ? Math.round((x * 255) / Math.max(1, width - 1)) : 255;
  }
  return encodePng(width, height, rgba);
}

function optimizeParts(w, sizes = [64, 32, 16], detail = false) {
  const c = cubeData();
  const geomA = addCube(w);
  const geomB = addCube(w); // identical bytes to geomA, written separately: exact duplicate data
  const geomC = addCube(w);
  geomC.attributes.TEXCOORD_1 = w.vec2(Float32Array.from(c.uvs));
  const tangents = new Float32Array(24 * 4);
  for (let i = 0; i < 24; i++) tangents.set([1, 0, 0, 1], i * 4);
  geomC.attributes.TANGENT = w.vec4(tangents);
  const geomD = addCube(w);
  const geomU = addCube(w); // belongs to the unreferenced mesh
  const times = w.accessor(w.typed(Float32Array.of(0, 1)), FLOAT, 2, 'SCALAR', { min: [0], max: [1] });
  // animation output is not vertex data: no ARRAY_BUFFER target, or the Khronos validator reports BUFFER_VIEW_TARGET_OVERRIDE
  const moves = w.accessor(w.typed(Float32Array.of(0, 0, 0, 0, 0.1, 0)), FLOAT, 2, 'VEC3');
  const images = sizes.map((s) => gradientPng(s, s, { detail })).map((png) => w.image(png));
  return { geomA, geomB, geomC, geomD, geomU, times, moves, images };
}

function optimizeJson(w, parts) {
  const prim = (g, material, extra = {}) => ({ attributes: g.attributes, indices: g.indices, material, ...extra });
  return {
    scene: 0,
    scenes: [{ name: 'Showroom', nodes: [0], extras: { room: 'demo' } }],
    nodes: [
      { name: 'Root', translation: [0, 0, 0.5], rotation: QUARTER_TURN_Y, scale: [1, 1, 1], children: [1, 2, 3, 4, 5] },
      { name: 'TableTop', mesh: 0, translation: [0, 0.7, 0] },
      { name: 'TableTopCopy', mesh: 1, translation: [0, 0.71, 0] },
      { name: 'Leg', mesh: 2, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.3, 0.35, 0.3, 1] },
      { name: 'Cushion', mesh: 3, translation: [0.1, 0.8, 0], extras: { sku: 'C-1' } },
      { name: 'EmptyLeaf' },
    ],
    meshes: [
      { name: 'TopMesh', primitives: [prim(parts.geomA, 0, { extensions: { KHR_materials_variants: { mappings: [{ material: 0, variants: [0] }, { material: 1, variants: [1] }] } } })] },
      { name: 'TopMeshCopy', primitives: [prim(parts.geomB, 1)] },
      { name: 'LegMesh', primitives: [prim(parts.geomC, 2)] },
      { name: 'CushionMesh', primitives: [prim(parts.geomD, 3)] },
      { name: 'UnusedMesh', primitives: [prim(parts.geomU, 4)] },
    ],
    materials: [
      { name: 'Oak', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.5, 0.4, 1], metallicFactor: 0, roughnessFactor: 0.8 }, extras: { finish: 'oiled' } },
      { name: 'OakCopy', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.5, 0.4, 1], metallicFactor: 0, roughnessFactor: 0.8 }, extras: { finish: 'oiled' } },
      {
        name: 'Leather',
        pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.25, 0], scale: [2, 2] } } }, metallicFactor: 0, roughnessFactor: 0.6 },
        normalTexture: { index: 2 },
      },
      { name: 'Shared', pbrMetallicRoughness: { baseColorTexture: { index: 1 }, metallicFactor: 0, roughnessFactor: 0.7 } },
      { name: 'Unused', pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } },
    ],
    textures: [{ source: 0, sampler: 0 }, { source: 0 }, { source: 1 }, { source: 2 }],
    images: [
      { name: 'wood', bufferView: parts.images[0], mimeType: 'image/png' },
      { name: 'weave', bufferView: parts.images[1], mimeType: 'image/png' },
      { name: 'unusedImage', bufferView: parts.images[2], mimeType: 'image/png' },
    ],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    animations: [{ name: 'Slide', samplers: [{ input: parts.times, output: parts.moves, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 4, path: 'translation' } }] }],
    extensionsUsed: ['KHR_materials_variants', 'KHR_texture_transform'],
    extensions: { KHR_materials_variants: { variants: [{ name: 'Oak' }, { name: 'OakCopy' }] } },
  };
}

/**
 * Optimize fixture. Known content:
 * - TopMesh/TopMeshCopy have byte-identical geometry in separate accessors (exact duplicates), and materials Oak/OakCopy
 *   with identical values but different names (must NOT be merged).
 * - Materials Leather and Shared use different textures that point at the SAME image (64x64); Leather's normal map is
 *   another image (32x32). Texture 3 and image 2 (16x16), mesh UnusedMesh and material Unused are unreferenced.
 * - Names, a matrix node, extras, KHR_materials_variants, KHR_texture_transform, a second UV set, tangents, an animation.
 */
export function buildOptimizeFixtureGlb() {
  const w = new Writer();
  const parts = optimizeParts(w);
  return w.finish(optimizeJson(w, parts));
}

/** The optimize fixture with one unsupported structure added. kind: draco | nested-unknown-extension | avif-image | external-uri | required-unknown | instancing | not-glb */
export function buildUnsupportedOptimizeGlb(kind) {
  const w = new Writer();
  const parts = optimizeParts(w);
  const json = optimizeJson(w, parts);
  switch (kind) {
    case 'draco':
      json.extensionsUsed.push('KHR_draco_mesh_compression');
      json.extensionsRequired = ['KHR_draco_mesh_compression'];
      break;
    case 'nested-unknown-extension':
      json.materials[0].extensions = { VENDOR_unknown_shine: { amount: 1 } }; // not declared in extensionsUsed
      break;
    case 'avif-image':
      json.images[0].mimeType = 'image/avif'; // WebP is supported since 0.6.0
      break;
    case 'external-uri':
      json.images[0] = { name: 'wood', uri: 'textures/wood.png' };
      break;
    case 'required-unknown':
      json.extensionsUsed.push('VENDOR_required_thing');
      json.extensionsRequired = ['VENDOR_required_thing'];
      break;
    case 'instancing':
      json.extensionsUsed.push('EXT_mesh_gpu_instancing');
      json.nodes[1].extensions = { EXT_mesh_gpu_instancing: { attributes: {} } };
      break;
    case 'not-glb':
      return Buffer.from('this is not a glb');
    default:
      throw new Error(`unknown unsupported-fixture kind: ${kind}`);
  }
  return w.finish(json);
}

/** The optimize sample shown in the Samples menu: the optimize fixture with larger (512 and 256 px) textures. */
export function buildOptimizeDemoGlb() {
  const w = new Writer();
  const parts = optimizeParts(w, [512, 256, 16], true);
  return w.finish(optimizeJson(w, parts));
}

/**
 * One cube per image, each with its own material "Mat<i>" using the image in the given slot. An entry with `reuse: n`
 * makes a new texture + material that points at the SAME image as entry n (a shared image).
 * entries: [{ bytes, mimeType, slot: 'baseColorTexture' | 'normalTexture' | 'metallicRoughnessTexture' | 'occlusionTexture' } | { reuse, slot }]
 */
export function buildTextureProbeGlb(entries) {
  const w = new Writer();
  const images = [], imageOfEntry = [], textures = [], materials = [], nodes = [], meshes = [];
  entries.forEach((e, i) => {
    let image;
    if (e.reuse !== undefined) image = imageOfEntry[e.reuse];
    else { image = images.length; images.push({ name: `img${i}`, bufferView: w.image(e.bytes), mimeType: e.mimeType }); }
    imageOfEntry.push(image);
    textures.push({ source: image });
    const ref = { index: textures.length - 1 };
    const m = { name: `Mat${i}` };
    if (e.slot === 'baseColorTexture') m.pbrMetallicRoughness = { baseColorTexture: ref, metallicFactor: 0 };
    else if (e.slot === 'metallicRoughnessTexture') m.pbrMetallicRoughness = { metallicRoughnessTexture: ref };
    else m[e.slot] = ref;
    materials.push(m);
    const cube = addCube(w);
    meshes.push({ name: `Mesh${i}`, primitives: [{ attributes: cube.attributes, indices: cube.indices, material: i }] });
    nodes.push({ name: `Part${i}`, mesh: i, translation: [i * 1.2, 0, 0] });
  });
  return w.finish({ scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, textures, images });
}

/**
 * Two cube parts: a unit "Frame" at the origin and a "Peg" moved by `offsetX`. With `penetrate` the peg is smaller and
 * offset on every axis, so its faces really cross the frame's (a peg pushed into a frame). Without it, offset 1 makes two
 * equal cubes touch face to face, and 3 keeps them apart.
 */
export function buildTwoPartsGlb(offsetX = 0.5, penetrate = offsetX < 1) {
  const w = new Writer();
  const a = addCube(w), b = addCube(w);
  return w.finish({
    scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'Frame', mesh: 0 }, penetrate ? { name: 'Peg', mesh: 1, translation: [offsetX, 0.13, 0.07], scale: [0.6, 0.6, 0.6] } : { name: 'Peg', mesh: 1, translation: [offsetX, 0, 0] }],
    meshes: [{ name: 'FrameMesh', primitives: [{ attributes: a.attributes, indices: a.indices, material: 0 }] }, { name: 'PegMesh', primitives: [{ attributes: b.attributes, indices: b.indices, material: 0 }] }],
    materials: [plainMaterial('Wood')],
  });
}

/** A cube with its top face removed: an open box with 4 boundary edges (after welding). */
export function buildOpenBoxGlb() {
  const w = new Writer();
  const c = cubeData();
  // faces are 4 vertices / 6 indices each, in the order +x, -x, +y, -y, +z, -z; drop +y (face 2)
  const indices = [...c.indices.slice(0, 12), ...c.indices.slice(18)];
  const attributes = { POSITION: w.vec3(c.positions), NORMAL: w.vec3(c.normals, false) };
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Box', mesh: 0 }],
    meshes: [{ name: 'BoxMesh', primitives: [{ attributes, indices: w.indices(indices), material: 0 }] }],
    materials: [plainMaterial('Wood')],
  });
}

/** A closed cube whose +x face (indices 0..5) is wound backwards: one winding-consistency finding (4 conflicting edges). */
export function buildFlippedFaceGlb() {
  const w = new Writer();
  const c = cubeData();
  const indices = [...c.indices];
  for (const t of [0, 3]) { const a = indices[t + 1]; indices[t + 1] = indices[t + 2]; indices[t + 2] = a; }
  const attributes = { POSITION: w.vec3(c.positions), NORMAL: w.vec3(c.normals, false) };
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Box', mesh: 0 }],
    meshes: [{ name: 'BoxMesh', primitives: [{ attributes, indices: w.indices(indices), material: 0 }] }],
    materials: [plainMaterial('Wood')],
  });
}

// ---- audit 0.4.0 reproductions (P1-01, P1-02, P2-04, P2-05) ---------------------------------------------------------------

/**
 * P1-01: `nodes` scene nodes that all reuse ONE mesh of `triangles` non-indexed triangles, all at the same place, so every
 * part's box overlaps every other (the worst case for the intersection test). With the defaults the file is about 300 KB and
 * passes preflight (9,000 vertices, 18,000,000 rendered triangles), but materializing every node's world-space triangles as
 * Float64 would take nodes x triangles x 72 = 1,296,000,000 bytes.
 */
export function buildReusedMeshGlb(nodes = 6000, triangles = 3000) {
  const w = new Writer();
  const positions = new Float32Array(triangles * 9);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  for (let t = 0; t < triangles; t++) {
    const c = [rnd(), rnd(), rnd()];
    for (let v = 0; v < 3; v++) for (let a = 0; a < 3; a++) positions[t * 9 + v * 3 + a] = Math.min(1, Math.max(0, c[a] + (a === v ? 0.05 : -0.02) + rnd() * 0.01));
  }
  const attributes = { POSITION: w.vec3(positions) };
  return w.finish({
    scene: 0, scenes: [{ nodes: Array.from({ length: nodes }, (_, i) => i) }],
    nodes: Array.from({ length: nodes }, (_, i) => ({ name: `P${i}`, mesh: 0 })),
    meshes: [{ name: 'Soup', primitives: [{ attributes, material: 0 }] }],
    materials: [plainMaterial('Wood')],
  });
}

/**
 * P1-02: two textured parts. Node 0 "Readable" is a normal cube; node 1 "SparsePart" is a cube whose POSITION is a valid
 * SPARSE accessor (one vertex replaced by the same value), which the analysis does not decode. Valid for the Khronos validator.
 */
export function buildSparseTexturedPartsGlb() {
  const w = new Writer();
  const c = cubeData();
  const image = w.image(buildCheckerPng());
  const a = addCube(w);
  const base = w.typed(Float32Array.from(c.positions), ARRAY_BUFFER);
  const sparseIndices = w.typed(Uint16Array.from([0, 0]).subarray(0, 1));
  const sparseValues = w.typed(Float32Array.from(c.positions.slice(0, 3)));
  const min = [-0.5, -0.5, -0.5], max = [0.5, 0.5, 0.5];
  const sparsePos = w.accessor(base, FLOAT, c.positions.length / 3, 'VEC3', { min, max, sparse: { count: 1, indices: { bufferView: sparseIndices, componentType: UNSIGNED_SHORT }, values: { bufferView: sparseValues } } });
  const attributes = { POSITION: sparsePos, NORMAL: w.vec3(c.normals, false), TEXCOORD_0: w.vec2(Float32Array.from(c.uvs)) };
  return w.finish({
    scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'Readable', mesh: 0 }, { name: 'SparsePart', mesh: 1, translation: [3, 0, 0] }],
    meshes: [{ name: 'ReadableMesh', primitives: [{ attributes: a.attributes, indices: a.indices, material: 0 }] }, { name: 'SparseMesh', primitives: [{ attributes, indices: w.indices(c.indices), material: 0 }] }],
    materials: [texturedMaterial('Fabric', 0)],
    textures: [{ source: 0, sampler: 0 }], samplers: [{}],
    images: [{ bufferView: image, mimeType: 'image/png' }],
  });
}

/**
 * P2-04: a unit cube (1 m faces, each face mapped to the full UV square) with a 32 x 32 base-colour texture: 32 px/m.
 * `transform` is put on the baseColorTexture as KHR_texture_transform (for example { scale: [10, 10] } -> 320 px/m).
 * @param {Record<string, unknown> | null} [transform]
 */
export function buildTextureTransformDensityGlb(transform = null) {
  const w = new Writer();
  const cube = addCube(w);
  const image = w.image(buildCheckerPng());
  const baseColorTexture = transform ? { index: 0, extensions: { KHR_texture_transform: transform } } : { index: 0 };
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Panel', mesh: 0 }],
    meshes: [{ name: 'PanelMesh', primitives: [{ attributes: cube.attributes, indices: cube.indices, material: 0 }] }],
    materials: [{ name: 'Oak', pbrMetallicRoughness: { baseColorTexture, metallicFactor: 0, roughnessFactor: 0.8 } }],
    textures: [{ source: 0, sampler: 0 }], samplers: [{}],
    images: [{ bufferView: image, mimeType: 'image/png' }],
    ...(transform ? { extensionsUsed: ['KHR_texture_transform'] } : {}),
  });
}

/**
 * P2-05: material 0 "Default" is drawn by the primitive; material 1 "UsedInVariant" is reachable ONLY through the
 * primitive's KHR_materials_variants mapping and has its own texture (texture 0); material 2 "TrulyUnused" is referenced by
 * nothing and has its own texture (texture 1). Only material 2 (and, after a prune, texture 1) is unused.
 */
export function buildVariantOnlyMaterialGlb() {
  const w = new Writer();
  const cube = addCube(w);
  const img0 = w.image(buildCheckerPng());
  const img1 = w.image(buildCheckerPng());
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Seat', mesh: 0 }],
    meshes: [{ name: 'SeatMesh', primitives: [{ attributes: cube.attributes, indices: cube.indices, material: 0, extensions: { KHR_materials_variants: { mappings: [{ material: 1, variants: [1] }] } } }] }],
    materials: [plainMaterial('Default'), texturedMaterial('UsedInVariant', 0), texturedMaterial('TrulyUnused', 1)],
    textures: [{ source: 0, sampler: 0 }, { source: 1, sampler: 0 }], samplers: [{}],
    images: [{ bufferView: img0, mimeType: 'image/png' }, { bufferView: img1, mimeType: 'image/png' }],
    extensionsUsed: ['KHR_materials_variants'],
    extensions: { KHR_materials_variants: { variants: [{ name: 'Default' }, { name: 'Velvet' }] } },
  });
}

// ---- audit 0.4.0 compatibility reproductions (P2-03) -----------------------------------------------------------------------

/**
 * P2-03 A: a skinned cube. Node 0 "Body" draws the mesh with skin 0; node 1 "Root" is its only joint. JOINTS_0 is
 * UNSIGNED_SHORT VEC4, WEIGHTS_0 FLOAT VEC4 (all weight on joint 0) and inverseBindMatrices is one FLOAT MAT4 (the joint is
 * moved by +2 on y, so the inverse bind matrix translates by -2: a non-identity value a broken reader would get wrong).
 * @param {number} [ibmY] y translation of the inverse bind matrix (a different value changes only the skin data)
 */
export function buildSkinnedGlb(ibmY = -2) {
  const w = new Writer();
  const c = cubeData();
  const n = c.positions.length / 3;
  const joints = w.accessor(w.typed(new Uint16Array(n * 4), ARRAY_BUFFER), UNSIGNED_SHORT, n, 'VEC4');
  const weights = w.vec4(Float32Array.from({ length: n * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)));
  const ibm = w.accessor(w.typed(Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, ibmY, 0, 1])), FLOAT, 1, 'MAT4');
  const attributes = { POSITION: w.vec3(c.positions), NORMAL: w.vec3(c.normals, false), JOINTS_0: joints, WEIGHTS_0: weights };
  return w.finish({
    scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'Body', mesh: 0, skin: 0 }, { name: 'Root', translation: [0, 2, 0] }],
    meshes: [{ name: 'BodyMesh', primitives: [{ attributes, indices: w.indices(c.indices), material: 0 }] }],
    skins: [{ name: 'Rig', joints: [1], inverseBindMatrices: ibm }],
    materials: [plainMaterial('Wood')],
  });
}

/**
 * P2-03 B: the clean textured cube, but its PNG is embedded as a data:image/png;base64 URI instead of a bufferView.
 * @param {Uint8Array} [png] the embedded image (defaults to the 32 x 32 checker)
 */
export function buildDataUriImageGlb(png = buildCheckerPng()) {
  const w = new Writer();
  const cube = addCube(w);
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Block', mesh: 0 }],
    meshes: [{ name: 'BlockMesh', primitives: [{ attributes: cube.attributes, indices: cube.indices, material: 0 }] }],
    materials: [texturedMaterial('Checker', 0)],
    textures: [{ source: 0, sampler: 0 }], samplers: [{}],
    images: [{ name: 'checker', uri: `data:image/png;base64,${Buffer.from(png).toString('base64')}` }],
  });
}

// ---- realistic sample: a lounge chair --------------------------------------------------------------------------------------
// Original procedural content (MIT, like the rest of this repository). Real-world proportions in metres, named parts in a
// hierarchy, oak and fabric textures, a fabric normal map, separate seat and back fabric slots (configurable on their own)
// and two fabric variants. Legs are set 1 cm into the seat frame, as a real joint would be.

function hash2(x, y, seed) { let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 2246822519)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
function valueNoise(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const s = (t) => t * t * (3 - 2 * t);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed), c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return (a + (b - a) * s(xf)) + ((c + (d - c) * s(xf)) - (a + (b - a) * s(xf))) * s(yf);
}
function oakPng(size) {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const warp = valueNoise(x / 64, y / 256, 7) * 6 + valueNoise(x / 16, y / 64, 3) * 1.5;
    const ring = 0.5 + 0.5 * Math.sin((x / size) * 90 + warp * 3);
    const fleck = valueNoise(x / 3, y / 24, 11) > 0.82 ? 0.88 : 1;
    const k = (0.78 + 0.22 * ring) * fleck;
    const i = (y * size + x) * 4;
    rgba[i] = Math.round(176 * k); rgba[i + 1] = Math.round(128 * k); rgba[i + 2] = Math.round(82 * k); rgba[i + 3] = 255;
  }
  return encodePng(size, size, rgba);
}
function weaveHeight(x, y) { const u = (x >> 2) & 1, v = (y >> 2) & 1; const thread = u ^ v ? Math.sin(((x % 4) / 4) * Math.PI) : Math.sin(((y % 4) / 4) * Math.PI); return 0.5 + 0.5 * thread; }
function fabricPng(size) {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const k = 0.82 + 0.12 * weaveHeight(x, y) + 0.06 * valueNoise(x / 8, y / 8, 5);
    const i = (y * size + x) * 4;
    rgba[i] = Math.round(78 * k); rgba[i + 1] = Math.round(98 * k); rgba[i + 2] = Math.round(118 * k); rgba[i + 3] = 255;
  }
  return encodePng(size, size, rgba);
}
function fabricNormalPng(size) {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (weaveHeight(x + 1, y) - weaveHeight(x - 1, y)) * 1.5, dy = (weaveHeight(x, y + 1) - weaveHeight(x, y - 1)) * 1.5;
    const l = Math.hypot(dx, dy, 1);
    const i = (y * size + x) * 4;
    rgba[i] = Math.round((-dx / l * 0.5 + 0.5) * 255); rgba[i + 1] = Math.round((-dy / l * 0.5 + 0.5) * 255); rgba[i + 2] = Math.round((1 / l * 0.5 + 0.5) * 255); rgba[i + 3] = 255;
  }
  return encodePng(size, size, rgba);
}

/** A box (optionally narrower at the bottom) around the origin, with outward winding and a 3x2 UV atlas (no overlaps). */
function addBox(w, [sx, sy, sz], bottomScale = 1) {
  const corner = (ix, iy, iz) => { const k = iy ? 1 : bottomScale; return [(ix ? 0.5 : -0.5) * sx * k, (iy ? 0.5 : -0.5) * sy, (iz ? 0.5 : -0.5) * sz * k]; };
  const faces = [
    [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]], [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]],
    [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]], [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]],
  ];
  const pos = [], nor = [], uv = [], tan = [], idx = [];
  faces.forEach((f, fi) => {
    let q = f.map((c) => corner(...c));
    const n0 = (() => { const a = q[0], b = q[1], c = q[2]; const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]; return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; })();
    const centre = q.reduce((s, c) => [s[0] + c[0] / 4, s[1] + c[1] / 4, s[2] + c[2] / 4], [0, 0, 0]);
    if (n0[0] * centre[0] + n0[1] * centre[1] + n0[2] * centre[2] < 0) q = [q[0], q[3], q[2], q[1]];
    const a = q[0], b = q[1], c = q[2];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...n); n = n.map((x) => x / l);
    const base = pos.length / 3;
    const cellU = (fi % 3) / 3, cellV = Math.floor(fi / 3) / 2, pad = 0.02;
    const cu = [[0, 0], [1, 0], [1, 1], [0, 1]];
    // tangent: along +U (corner 0 -> 1); handedness so that cross(N, T) * w points along +V (corner 0 -> 3)
    const tl = Math.hypot(...u); const tg = u.map((x) => x / tl);
    const dv = [q[3][0] - a[0], q[3][1] - a[1], q[3][2] - a[2]];
    const bt = [n[1] * tg[2] - n[2] * tg[1], n[2] * tg[0] - n[0] * tg[2], n[0] * tg[1] - n[1] * tg[0]];
    const hand = bt[0] * dv[0] + bt[1] * dv[1] + bt[2] * dv[2] >= 0 ? 1 : -1;
    q.forEach((p, k) => { pos.push(...p); nor.push(...n); tan.push(tg[0], tg[1], tg[2], hand); uv.push(cellU + pad + cu[k][0] * (1 / 3 - 2 * pad), cellV + pad + cu[k][1] * (1 / 2 - 2 * pad)); });
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
  return { attributes: { POSITION: w.vec3(Float32Array.from(pos)), NORMAL: w.vec3(Float32Array.from(nor), false), TANGENT: w.vec4(Float32Array.from(tan)), TEXCOORD_0: w.vec2(Float32Array.from(uv)) }, indices: w.indices(idx) };
}

export function buildLoungeChairGlb() {
  const w = new Writer();
  const deg = (d) => [Math.sin((d * Math.PI) / 360), 0, 0, Math.cos((d * Math.PI) / 360)];
  const images = [w.image(oakPng(1024)), w.image(fabricPng(512)), w.image(fabricNormalPng(512))];
  const parts = [
    // name, size, translation, rotation, material, group, bottomScale
    ['Leg_FrontLeft', [0.05, 0.27, 0.05], [-0.31, 0.135, 0.29], null, 0, 'Legs', 0.7],
    ['Leg_FrontRight', [0.05, 0.27, 0.05], [0.31, 0.135, 0.29], null, 0, 'Legs', 0.7],
    ['Leg_BackLeft', [0.05, 0.27, 0.05], [-0.31, 0.135, -0.29], null, 0, 'Legs', 0.7],
    ['Leg_BackRight', [0.05, 0.27, 0.05], [0.31, 0.135, -0.29], null, 0, 'Legs', 0.7],
    ['SeatFrame', [0.70, 0.08, 0.68], [0, 0.30, 0], null, 0, 'Frame', 1],
    ['Armrest_Left', [0.06, 0.29, 0.70], [-0.36, 0.485, 0], null, 0, 'Frame', 1],
    ['Armrest_Right', [0.06, 0.29, 0.70], [0.36, 0.485, 0], null, 0, 'Frame', 1],
    ['BackFrame', [0.62, 0.48, 0.05], [0, 0.58, -0.32], deg(-10), 0, 'Frame', 1],
    ['SeatCushion', [0.62, 0.12, 0.60], [0, 0.40, 0.03], null, 1, 'Upholstery', 1],
    ['BackCushion', [0.56, 0.38, 0.10], [0, 0.60, -0.25], deg(-10), 2, 'Upholstery', 1],
  ];
  const meshes = [], nodes = [{ name: 'LoungeChair', children: [], extras: { sku: 'LC-01', collection: 'GLB Inspector sample' } }];
  const groups = new Map();
  for (const [name, size, t, r, material, group, bottom] of parts) {
    if (!groups.has(group)) { groups.set(group, nodes.length); nodes[0].children.push(nodes.length); nodes.push({ name: group, children: [] }); }
    const box = addBox(w, size, bottom);
    const prim = { attributes: box.attributes, indices: box.indices, material };
    if (material !== 0) prim.extensions = { KHR_materials_variants: { mappings: [{ material, variants: [0] }, { material: 3, variants: [1] }] } };
    meshes.push({ name: `${name}Mesh`, primitives: [prim] });
    nodes[groups.get(group)].children.push(nodes.length);
    nodes.push({ name, mesh: meshes.length - 1, translation: t, ...(r ? { rotation: r } : {}) });
  }
  const fabric = (name, color) => ({ name, pbrMetallicRoughness: { baseColorTexture: { index: 1 }, baseColorFactor: color, metallicFactor: 0, roughnessFactor: 0.92 }, normalTexture: { index: 2, scale: 0.6 } });
  return w.finish({
    asset: { version: '2.0', generator: 'GLB Inspector sample generator (original content)', copyright: 'GLB Inspector contributors, MIT License' },
    scene: 0, scenes: [{ name: 'Showroom', nodes: [0] }], nodes, meshes,
    materials: [
      { name: 'Oak', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.55 } },
      fabric('SeatFabric', [1, 1, 1, 1]), fabric('BackFabric', [1, 1, 1, 1]), fabric('SandFabric', [1.9, 1.6, 1.25, 1].map((v, i) => (i < 3 ? Math.min(1, v * 0.5) : 1))),
    ],
    textures: [{ source: 0, sampler: 0 }, { source: 1, sampler: 0 }, { source: 2, sampler: 0 }],
    images: [{ name: 'oak_albedo', bufferView: images[0], mimeType: 'image/png' }, { name: 'fabric_albedo', bufferView: images[1], mimeType: 'image/png' }, { name: 'fabric_normal', bufferView: images[2], mimeType: 'image/png' }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    extensionsUsed: ['KHR_materials_variants'],
    extensions: { KHR_materials_variants: { variants: [{ name: 'Slate blue' }, { name: 'Sand' }] } },
  });
}

/**
 * The side table exported in centimetres and lifted 30 cm off the floor: an export root node scales the whole table
 * by 100 and raises it by 30 file units. Read as metres it measures 60 x 74 x 60 and its lowest point is Y = 30.
 * Expected: size [60, 74, 60], min Y 30, not on the floor and not in metres. With "Place on floor and centre" and
 * "Centimetres -> metres" it becomes 0.60 x 0.74 x 0.60 m on Y = 0.
 */
export function buildCentimetreTableGlb() {
  const { json, bin } = buildFurnitureDocument({ dense: false });
  json.nodes.push({ name: 'ExportRoot', children: [0], translation: [0, 30, 0], scale: [100, 100, 100] });
  json.scenes[0].nodes = [json.nodes.length - 1];
  return packGlb(json, bin);
}
/**
 * A side table whose tabletop wood texture is tiled: the top maps one 0.2 m square tile per UV unit (UVs run 0..3) and the sampler repeats.
 * Parts: TableTop (textured, tiled), LowerShelf and four legs (plain, UVs 0..1 and no texture). One mesh per part.
 */
export function buildTiledTableGlb() {
  const w = new Writer();
  const png = w.image(oakPng(256));
  const part = (size, tiled = false) => {
    const c = cubeData();
    const pos = Float32Array.from(c.positions, (v, i) => v * size[i % 3]);
    // `tiled`: a world mapping, one 0.2 m square tile per UV unit on every face. Otherwise the cube's own 0..1 UVs.
    const uv = Float32Array.from(c.uvs);
    if (tiled) {
      for (let k = 0; k < uv.length / 2; k++) {
        const n = [0, 1, 2].map((a) => Math.abs(c.normals[k * 3 + a]));
        const axes = [0, 1, 2].filter((a) => a !== n.indexOf(Math.max(...n)));
        uv[k * 2] = (pos[k * 3 + axes[0]] + 0.3) / 0.2; uv[k * 2 + 1] = (pos[k * 3 + axes[1]] + 0.3) / 0.2;
      }
    }
    return { POSITION: w.vec3(pos), NORMAL: w.vec3(c.normals, false), TEXCOORD_0: w.vec2(uv), indices: w.indices(c.indices) };
  };
  const defs = [
    ['TableTop', [0.6, 0.04, 0.6], [0, 0.72, 0], 0, true],
    ['LowerShelf', [0.5, 0.02, 0.5], [0, 0.25, 0], 1, false],
    ['Leg_FrontLeft', [0.04, 0.7, 0.04], [-0.27, 0.35, 0.27], 1, false],
    ['Leg_FrontRight', [0.04, 0.7, 0.04], [0.27, 0.35, 0.27], 1, false],
    ['Leg_BackLeft', [0.04, 0.7, 0.04], [-0.27, 0.35, -0.27], 1, false],
    ['Leg_BackRight', [0.04, 0.7, 0.04], [0.27, 0.35, -0.27], 1, false],
  ];
  const meshes = [], nodes = [{ name: 'TiledTable', children: [] }];
  for (const [name, size, t, material, tiled] of defs) {
    const { indices, ...attributes } = part(size, tiled);
    meshes.push({ name: `${name}Mesh`, primitives: [{ attributes, indices, material }] });
    nodes[0].children.push(nodes.length);
    nodes.push({ name, mesh: meshes.length - 1, translation: t });
  }
  return w.finish({
    asset: { version: '2.0', generator: 'GLB Inspector sample generator (original content)', copyright: 'GLB Inspector contributors, MIT License' },
    scene: 0, scenes: [{ name: 'Scene', nodes: [0] }], nodes, meshes,
    materials: [
      { name: 'TiledOak', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.6 } },
      plainMaterial('DarkWood', [0.24, 0.15, 0.11, 1]),
    ],
    textures: [{ source: 0, sampler: 0 }],
    images: [{ name: 'oak_tiled', bufferView: png, mimeType: 'image/png' }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
  });
}

/**
 * A cube whose only top-level node ("Slider") is moved by an animation (translation, 0 s to 1 s). Moving that node would
 * conflict with the animation, so the editor's pivot controls must be disabled with a reason that names "Slider".
 * Bounds (rest pose): x, y and z -0.5..0.5.
 */
export function buildAnimatedRootGlb() {
  const w = new Writer();
  const cube = addCube(w);
  const times = w.accessor(w.typed(Float32Array.from([0, 1])), FLOAT, 2, 'SCALAR', { min: [0], max: [1] });
  const values = w.vec3(Float32Array.from([0, 0, 0, 1, 0, 0]));
  return w.finish({
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Slider', mesh: 0 }],
    meshes: [{ name: 'SliderMesh', primitives: [{ ...cube, material: 0 }] }],
    materials: [plainMaterial('Plain')],
    animations: [{ name: 'Slide', samplers: [{ input: times, output: values, interpolation: 'LINEAR' }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }],
  });
}

/**
 * UV flow fixture (task 29.2): two tiled parts that share ONE texture (oak, 256 px) at different densities, plus an unused material
 * so that "Create optimized copy" always has something to clean up.
 *  - TiledQuad : a 2-triangle quad 1.2 m x 0.6 m in the XY plane (z = -1), 4 vertices, UV = ((x + 0.6) / 1.2 * 6, y / 0.6 * 3)
 *                -> one repeat is 0.2 m x 0.2 m (1280 px/m).
 *  - DenseTop  : a flat 20 x 20 grid (800 triangles, 441 vertices), 1 m x 1 m in the XZ plane at y = 0.8, UV = ((x + 0.5) * 2, (z + 0.5) * 2)
 *                -> one repeat is 0.5 m x 0.5 m (512 px/m). The grid is exactly flat, so it simplifies with no shape change.
 * Both UV mappings are affine in the position, which is how the browser script computes the expected UVs of any (also simplified) copy.
 * Total: 802 triangles. World bounds: x -0.6..0.6, y 0..0.8, z -1..0.5.
 */
export function buildUvFlowsGlb() {
  const w = new Writer();
  const png = w.image(oakPng(256));
  const quad = (() => {
    const pos = Float32Array.from([-0.6, 0, 0, 0.6, 0, 0, 0.6, 0.6, 0, -0.6, 0.6, 0]);
    const uv = Float32Array.from([0, 0, 6, 0, 6, 3, 0, 3]);
    const nrm = Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    return { POSITION: w.vec3(pos), NORMAL: w.vec3(nrm, false), TEXCOORD_0: w.vec2(uv), indices: w.indices([0, 1, 2, 0, 2, 3]) };
  })();
  const N = 20;
  const dense = (() => {
    const pos = new Float32Array((N + 1) * (N + 1) * 3), uv = new Float32Array((N + 1) * (N + 1) * 2), nrm = new Float32Array((N + 1) * (N + 1) * 3);
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const k = j * (N + 1) + i, x = i / N - 0.5, z = j / N - 0.5;
      pos.set([x, 0, z], k * 3); uv.set([(x + 0.5) * 2, (z + 0.5) * 2], k * 2); nrm.set([0, 1, 0], k * 3);
    }
    const idx = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, b = a + 1, c = a + (N + 1), d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    return { POSITION: w.vec3(pos), NORMAL: w.vec3(nrm, false), TEXCOORD_0: w.vec2(uv), indices: w.indices(idx) };
  })();
  const prim = ({ indices, ...attributes }) => ({ attributes, indices, material: 0 });
  return w.finish({
    scene: 0, scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name: 'UvFlows', children: [1, 2] }, { name: 'TiledQuad', mesh: 0, translation: [0, 0, -1] }, { name: 'DenseTop', mesh: 1, translation: [0, 0.8, 0] }],
    meshes: [{ name: 'TiledQuadMesh', primitives: [prim(quad)] }, { name: 'DenseTopMesh', primitives: [prim(dense)] }],
    materials: [
      { name: 'TiledOak', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.6 } },
      plainMaterial('UnusedGrey', [0.5, 0.5, 0.5, 1]),
    ],
    textures: [{ source: 0, sampler: 0 }],
    images: [{ name: 'oak_tiled', bufferView: png, mimeType: 'image/png' }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
  });
}

/**
 * A single 1.2 m x 1.2 m quad "NormalQuad", tilted 30 degrees about X, with a tiled oak base colour and a tiled fabric normal map
 * (requirement 15.6: the shading of a rotated UV mapping must match between the Working_Preview and the reopened download).
 * UV = ((x + 0.6) / 0.6, (y + 0.6) / 0.6) (two repeats each way), so the mapping is affine in the position. With `tangent` the
 * primitive carries an authored TANGENT attribute (1, 0, 0, 1); without it the viewer derives the tangent frame from the UVs.
 * Two triangles, so no simplification applies.
 */
export function buildNormalMappedUvGlb({ tangent = true } = {}) {
  const w = new Writer();
  const colour = w.image(oakPng(128)), normal = w.image(fabricNormalPng(128));
  const pos = Float32Array.from([-0.6, -0.6, 0, 0.6, -0.6, 0, 0.6, 0.6, 0, -0.6, 0.6, 0]);
  const attributes = {
    POSITION: w.vec3(pos),
    NORMAL: w.vec3(Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), false),
    TEXCOORD_0: w.vec2(Float32Array.from([0, 0, 2, 0, 2, 2, 0, 2])),
  };
  if (tangent) attributes.TANGENT = w.vec4(Float32Array.from([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]));
  const indices = w.indices([0, 1, 2, 0, 2, 3]);
  const half = (-30 * Math.PI) / 360;
  return w.finish({
    scene: 0, scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name: 'NormalMapped', children: [1] }, { name: 'NormalQuad', mesh: 0, rotation: [Math.sin(half), 0, 0, Math.cos(half)] }],
    meshes: [{ name: 'NormalQuadMesh', primitives: [{ attributes, indices, material: 0 }] }],
    materials: [{ name: 'Fabric', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.6 }, normalTexture: { index: 1, scale: 1 } }],
    textures: [{ source: 0, sampler: 0 }, { source: 1, sampler: 0 }],
    images: [{ name: 'oak_colour', bufferView: colour, mimeType: 'image/png' }, { name: 'fabric_normal', bufferView: normal, mimeType: 'image/png' }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
  });
}
