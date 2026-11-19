// Public types of the Transform_Module. This folder is deliberately self-contained (no DOM, no Inspector imports) so it
// can be copied into another project (FurnishAR) as it is.

export type TransformName = 'textureResize' | 'dedup' | 'prune';

export interface ResizedImage {
  /** PNG or JPEG bytes produced by the resize worker. */
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  /** Byte length of the image this replaces, as the caller extracted it from the original (guards against index drift). */
  fromBytes: number;
}

export interface TransformOptions {
  dedup: boolean;
  prune: boolean;
  /** Replacement images keyed by glTF image index. Applied first. */
  resizedImages?: ReadonlyMap<number, ResizedImage>;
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
  resizedImages: Array<{ index: number; fromBytes: number; toBytes: number; toSize: [number, number] }>;
  library: { name: '@gltf-transform'; version: string };
}

/** On failure there is no `output` property at all. */
export type TransformResult =
  | { ok: true; output: Uint8Array; report: TransformReport }
  | { ok: false; error: TransformError };

export type ScanResult = { ok: true } | { ok: false; error: TransformError };