// Public types of the Transform_Module. This folder is deliberately self-contained (no DOM, no Inspector imports) so it
// can be copied into another project (FurnishAR) as it is.

export type TransformName = 'textureResize' | 'simplify' | 'dedup' | 'prune' | 'uvEdit' | 'placement' | 'compression' | 'orientFaces';
export type CompressionKind = 'none' | 'draco' | 'meshopt';
/** Quantization bits per attribute kind, as written (position and normal bits are what the tolerance is derived from). */
export interface QuantizationBits { position: number; normal: number; texCoord: number; color: number; generic: number }
/** Loaders for the encoders; each is called only when that compression is requested (in the app they load WebAssembly in the worker). */
export interface CompressionCodecs {
  /** Resolves with the draco3dgltf encoder module. */
  draco?(): Promise<unknown>;
  /** Resolves with the ready MeshoptEncoder. */
  meshopt?(): Promise<unknown>;
}

export interface ResizedImage {
  /** PNG, JPEG or WebP bytes produced by the resize/encode worker. May differ from the MIME type of the image it replaces. */
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
  /** Byte length of the image this replaces, as the caller extracted it from the original (guards against index drift). */
  fromBytes: number;
}

/** Moves and scales the root nodes of the default scene: t' = factor * t + offset, s' = factor * s. */
export interface PlacementOptions { factor: number; offset: [number, number, number] }

/** One triangle primitive offered to the injected simplifier (typed arrays copied out of the document; nothing is shared). */
export interface SimplifyPrimitiveInput {
  /** Index of the primitive in its mesh, as in the input file. */
  primitive: number;
  /** Mesh-space xyz per vertex. */
  positions: Float32Array;
  indices: Uint32Array;
  normals?: Float32Array;
  uvs?: Float32Array[];
}
/** A mesh the module may simplify: not skinned, no morph targets, drawn by at least one node, triangles only. */
export interface SimplifyMeshInput {
  /** Index of the mesh in the input file. */
  mesh: number;
  /** Largest world scale among the nodes that draw the mesh. */
  worldScale: number;
  /** Number of nodes that draw the mesh (each one renders every triangle again). */
  drawCount: number;
  primitives: SimplifyPrimitiveInput[];
}
export interface SimplifyContext {
  /** Triangles drawn by everything that cannot be simplified (skipped meshes, other modes). */
  fixedTriangles: number;
}
export interface SimplifiedPart { mesh: number; primitive: number; fromTriangles: number; toTriangles: number; deviationM: number; /** Set by an Edit-mode ratio the user chose: applied as asked, even above the shape-change limit. */ explicit?: boolean }
export interface SimplifySkipped { mesh: number; reason: string }
/** What the simplifier did, for the report and the "What was done" lines. Shape-change values are in metres of the ORIGINAL scene. */
export interface SimplifyReport {
  parts: SimplifiedPart[];
  skipped: SimplifySkipped[];
  /** Rendered triangles (node reuse counted) before and after. */
  trianglesBefore: number;
  trianglesAfter: number;
  /** Largest measured two-way shape change, and the limit it was held to. */
  maxDeviationM: number;
  limitM: number;
  /** The triangle budget the run aimed at, or null when it ran for explicit ratios only. */
  budget: number | null;
  budgetReached: boolean | null;
  /** The sentence for a budget that could not be reached; null otherwise. */
  message: string | null;
}
/** Result of the injected simplifier: new indices per primitive, keyed `${mesh}/${primitive}` with the INPUT file's indices. */
export interface SimplifyOutcome { replacements: Map<string, Uint32Array>; report: SimplifyReport }
/** Injected by the caller (the worker holds the WebAssembly simplifier); this folder never imports it. */
export type SimplifyFunction = (meshes: readonly SimplifyMeshInput[], context: SimplifyContext) => SimplifyOutcome;

/** A baked UV change for one primitive (indices of the INPUT file). matrix is a 3x3 affine, column-major: [a, b, 0, c, d, 0, tx, ty, 1], u' = a*u + c*v + tx, v' = b*u + d*v + ty. */
export interface UvEditOp { mesh: number; primitive: number; uvSet: number; matrix: number[] }

export interface TransformOptions {
  /** Turn triangles whose winding points against their own vertex normals (flipped faces). */
  orientFaces?: boolean;
  /** Bakes an affine transform into TEXCOORD_n of the listed primitives. Applied after simplify, before cleanup (and so before compression). */
  uvEdits?: readonly UvEditOp[];
  /** Replaces the indices of simplified primitives, then drops the vertices nothing uses. Applied after resize/encode, before cleanup. */
  simplify?: SimplifyFunction;
  dedup: boolean;
  prune: boolean;
  /** Replacement images keyed by glTF image index. Applied first. */
  resizedImages?: ReadonlyMap<number, ResizedImage>;
  /** Placement / unit fix on the default scene's root nodes. Applied after cleanup and before compression. */
  placement?: PlacementOptions;
  /** Geometry compression, written LAST (after resize/encode and cleanup). Default 'none'. */
  compression?: CompressionKind;
  /** Needed when compression is not 'none'. */
  codecs?: CompressionCodecs;
}

export interface UnsupportedItem {
  kind: 'extension' | 'required-extension' | 'image-mime' | 'external-uri';
  name: string;
  /** JSON pointer, for example /meshes/0/primitives/0/extensions. */
  where: string;
  /** Plain-language reason shown to the user. */
  reason: string;
}

export type TransformError =
  | { kind: 'invalid-glb'; message: string }
  | { kind: 'unsupported-content'; message: string; items: UnsupportedItem[] }
  | { kind: 'no-operations'; message: string }
  | { kind: 'transform-failed'; message: string };

export interface PropertyCounts {
  nodes: number;
  meshes: number;
  primitives: number;
  materials: number;
  textures: number;
  accessors: number;
  animations: number;
}

export interface TransformReport {
  /** The steps that ran, in the order they ran. */
  applied: TransformName[];
  inputBytes: number;
  outputBytes: number;
  /** Counted from the parsed input document. */
  before: PropertyCounts;
  /** Counted from the output after it was written and read back. */
  after: PropertyCounts;
  resizedImages: Array<{ index: number; fromBytes: number; toBytes: number; toSize: [number, number]; fromMime: string; toMime: string }>;
  /** The compression the output really declares (read back from the written file), or null. */
  compression: 'draco' | 'meshopt' | null;
  /** Why a requested compression was not kept (it did not make the file smaller); null or absent otherwise. */
  compressionSkipped?: string | null;
  /** The quantization the compression applied; null without compression. */
  quantization: QuantizationBits | null;
  /** The placement that was applied, or null / absent. */
  placement?: PlacementOptions | null;
  /** The primitives whose TEXCOORD data was rewritten; split is true when a shared accessor was copied first. tangentRewritten is true when the primitive's TANGENT values were changed (false when absent or left byte-identical). Absent or empty without UV edits. */
  /** Primitives whose flipped triangles were turned (original indices). */
  oriented?: Array<{ mesh: number; primitive: number; flipped: number; /** Vertices whose normal was turned with an inside-out part. */ normalsNegated?: number }>;
  uvEdited?: Array<{ mesh: number; primitive: number; uvSet: number; split: boolean; tangentRewritten?: boolean }>;
  /** Present when the simplifier ran (even when it changed nothing). */
  simplified?: SimplifyReport | null;
  library: { name: '@gltf-transform'; version: string };
}

/** On failure there is no `output` property at all. */
export type TransformResult =
  | { ok: true; output: Uint8Array; report: TransformReport }
  | { ok: false; error: TransformError };

export type ScanResult = { ok: true } | { ok: false; error: TransformError };