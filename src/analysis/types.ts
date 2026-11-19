// Shared, serialisable result types. Nothing here depends on Three.js or the DOM.

/** error = definitive defect; warning = a configurable limit or a known non-fatal problem; review = needs a human look; info = context. */
export type Severity = 'error' | 'warning' | 'review' | 'info';

export type EvidenceValue = string | number | boolean | null | string[] | number[];

/** Where a finding points, expressed in glTF (source) indices, never in generated Three.js names. */
export type Target =
  | { kind: 'file'; label: string }
  | { kind: 'node'; node: number; label: string }
  | { kind: 'primitive'; node: number; mesh: number; primitive: number; label: string }
  | { kind: 'material'; material: number; label: string }
  | { kind: 'texture'; texture: number; label: string }
  | { kind: 'image'; image: number; label: string };

export interface Finding {
  /** Stable across runs for the same file and settings, e.g. `uv-missing:material=2:mesh=0:prim=0`. */
  id: string;
  checkId: string;
  severity: Severity;
  title: string;
  summary: string;
  evidence: Record<string, EvidenceValue>;
  targets: Target[];
  /** What the publisher should do about it. */
  action: string;
  source: 'inspector' | 'khronos-validator';
}

/** `not-checked` is never shown or counted as a pass. */
/** pending = waiting for the analysis; it is never counted as passed. */
export type CheckStatus = 'passed' | 'issues' | 'not-checked' | 'pending';

/**
 * How much of what the check applies to was actually tested. Independent of the status, so a partial run keeps its findings:
 * complete = everything relevant was tested; partial = some relevant items were tested (results shown) and others were not
 * (the reason lists them); untested = nothing relevant could be tested; not-applicable = the model has nothing this check
 * applies to. Only `complete` can stand behind a plain pass.
 */
export type Coverage = 'complete' | 'partial' | 'untested' | 'not-applicable';

export interface CheckResult {
  id: string;
  title: string;
  group: string;
  status: CheckStatus;
  /** Why a check was not performed or only partly performed. */
  reason?: string;
  /** Absent only while the check is pending. */
  coverage?: Coverage;
  findings: Finding[];
}

/** Result of running one intrinsic check inside the analysis (budget checks are derived later). */
export type Outcome =
  | { ran: true; findings: Finding[]; /** Items the check could not test; prevents a plain pass. */ untested?: string }
  | { ran: false; reason: string; /** The model has nothing this check applies to (as opposed to: could not be tested). */ notApplicable?: boolean };

export interface TextureMetric {
  texture: number | null;
  image: number;
  name: string;
  mimeType: string | null;
  sniffedMimeType: string | null;
  encodedBytes: number | null;
  width: number | null;
  height: number | null;
  /** How the size was obtained. */
  sizeSource: 'decoded' | 'header' | null;
  decode: 'ok' | 'failed' | 'unsupported' | 'not-attempted' | 'no-bytes';
  decodeError: string | null;
  usedByMaterials: number[];
  /** Rough GPU estimate in bytes (RGBA8 plus a full mip chain); null when the size is unknown. */
  estimatedGpuBytes: number | null;
}

export interface MaterialMetric {
  material: number;
  name: string;
  textures: number[];
  primitives: number;
  /** Rendered triangles that use this material (node reuse and instancing included). */
  triangles: number | null;
  doubleSided: boolean;
  alphaMode: string;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
  /** True when some geometry could only be bounded by its accessor min/max or by instance bounding boxes. */
  approximate: boolean;
  units: string;
}

export interface TriangleMetrics {
  /** Triangles in the unique meshes, each mesh counted once. */
  authored: number;
  /** Triangles drawn: node reuse and EXT_mesh_gpu_instancing multiply a mesh's triangles. */
  rendered: number;
  byMode: Record<string, number>;
  /** Primitives drawn as points or lines (not counted as triangles). */
  nonTrianglePrimitives: number;
  /** False when a primitive's size could not be determined. */
  complete: boolean;
}

export interface Metrics {
  counts: {
    nodes: number;
    reachableNodes: number;
    meshes: number;
    primitives: number;
    materials: number;
    materialsUsed: number;
    textures: number;
    images: number;
    instancedNodes: number;
  };
  triangles: TriangleMetrics;
  vertices: number | null;
  bounds: Bounds | null;
  textures: TextureMetric[];
  materials: MaterialMetric[];
  estimatedTextureGpuBytes: number | null;
  encodedTextureBytes: number | null;
}

export interface ValidatorSummary {
  version: string | null;
  numErrors: number;
  numWarnings: number;
  numInfos: number;
  numHints: number;
  truncated: boolean;
  /** Times the validator asked for an external resource; every one was refused. */
  externalResourceRequestsRefused: number;
  /** Validator codes left out of the findings because an inspector finding already states the same fact. */
  duplicatesSuppressed: string[];
  /**
   * One key per ERROR occurrence: the code plus its location with indices replaced by stable names where possible
   * (for example KHR_X@/meshes[TopMesh]/primitives/0/attributes/POSITION). Used to find errors a copy introduced even when
   * the same code disappeared elsewhere. Optional so older stored measurements stay readable.
   */
  errorOccurrences?: string[];
  info: Record<string, unknown>;
}

export interface Measurements {
  outcomes: Record<string, Outcome>;
  metrics: Metrics | null;
  validator: ValidatorSummary | null;
  limitations: string[];
  durationMs: number;
}

export interface AnalysisProgress {
  stage: string;
  /** 0..1 over the whole analysis. */
  fraction: number;
}

export class CancelledError extends Error {
  constructor() {
    super('The analysis was cancelled.');
    this.name = 'CancelledError';
  }
}