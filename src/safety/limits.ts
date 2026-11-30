// Hard safety limits. These are NOT the user-editable Budgets (src/settings.ts): a budget is a quality
// threshold that produces a warning; a hard limit stops the browser from starting work that could freeze or
// crash the tab. Nothing in settings, storage or the URL can raise them.
export const LIMIT_NAMES = [
  'maxFileBytes', 'maxJsonBytes', 'maxNodes', 'maxNodeDepth', 'maxVertices', 'maxIndices',
  'maxRenderedTriangles', 'maxInstancesPerNode', 'maxImageSide', 'maxDecodedTextureBytes',
  'readDeadlineMs', 'parseDeadlineMs', 'analysisDeadlineMs',
  // optimization workflow
  'maxOptimizeMemoryBytes', 'maxConcurrentResizes', 'maxResizeImagePixels', 'maxOptimizeTextures',
  'resizeTaskDeadlineMs', 'optimizeDeadlineMs', 'maxAbandonedParsers',
  // compressed geometry
  'decompressDeadlineMs',
  // Edit mode live preview
  'editModeMaxTriangles',
  // every accessor the loader may allocate for
  'maxAccessorBytes', 'maxDecodedGeometryBytes',
] as const;
export type LimitName = (typeof LIMIT_NAMES)[number];

export interface LimitInfo {
  readonly value: number;
  readonly unit: 'bytes' | 'count' | 'pixels' | 'ms';
  readonly rationale: string;
}

const MiB = 1024 * 1024;

function deepFreeze<T extends object>(o: T): T {
  for (const v of Object.values(o)) if (typeof v === 'object' && v !== null) deepFreeze(v);
  return Object.freeze(o);
}

export const HARD_LIMITS: Readonly<Record<LimitName, LimitInfo>> = deepFreeze({
  maxFileBytes: { value: 100 * MiB, unit: 'bytes', rationale: 'The whole file is held in memory, then copied for the analysis worker.' },
  maxJsonBytes: { value: 16 * MiB, unit: 'bytes', rationale: 'The JSON chunk is decoded and parsed on the main thread, which cannot be interrupted.' },
  maxNodes: { value: 50_000, unit: 'count', rationale: 'Scene-graph construction and the hierarchy panel scale with the node count.' },
  maxNodeDepth: { value: 512, unit: 'count', rationale: 'Deep or cyclic hierarchies make recursive scene code unsafe.' },
  maxVertices: { value: 3_000_000, unit: 'count', rationale: 'Declared vertex data is uploaded to the GPU.' },
  maxIndices: { value: 12_000_000, unit: 'count', rationale: 'Declared index data is uploaded to the GPU.' },
  maxRenderedTriangles: { value: 20_000_000, unit: 'count', rationale: 'Triangles drawn per frame, instances included.' },
  maxInstancesPerNode: { value: 100_000, unit: 'count', rationale: 'EXT_mesh_gpu_instancing multiplies drawn triangles.' },
  maxImageSide: { value: 8192, unit: 'pixels', rationale: 'Largest texture edge most GPUs accept; larger images are decoded for nothing.' },
  maxDecodedTextureBytes: { value: 512 * MiB, unit: 'bytes', rationale: 'Estimated decoded size of all texture references with a full mip chain (width x height x 4 x 4/3).' },
  readDeadlineMs: { value: 30_000, unit: 'ms', rationale: 'A read that never finishes must not block the next file.' },
  parseDeadlineMs: { value: 60_000, unit: 'ms', rationale: 'Parsing is abandoned (its result is released) after this time; synchronous work cannot be interrupted.' },
  analysisDeadlineMs: { value: 45_000, unit: 'ms', rationale: 'The analysis worker is terminated after this time.' },
  maxOptimizeMemoryBytes: { value: 1024 * MiB, unit: 'bytes', rationale: 'Estimated aggregate of the original, worker copies, working document, output, image processing and both preview models.' },
  maxConcurrentResizes: { value: 2, unit: 'count', rationale: 'Each resize holds the encoded image, the decoded pixels, a resampled copy and the encoded result at once.' },
  maxResizeImagePixels: { value: 16_777_216, unit: 'pixels', rationale: 'Per-image decoded size cap for resizing (4096 x 4096); larger images are listed but cannot be resized here.' },
  maxOptimizeTextures: { value: 256, unit: 'count', rationale: 'Bounds the texture table and the number of resize tasks; above it only dedup and prune are offered.' },
  resizeTaskDeadlineMs: { value: 30_000, unit: 'ms', rationale: 'One image must not hold a worker for the whole run.' },
  optimizeDeadlineMs: { value: 180_000, unit: 'ms', rationale: 'Whole optimization run including the verification analysis, which keeps its own limit.' },
  maxAccessorBytes: { value: 128 * MiB, unit: 'bytes', rationale: 'The loader allocates count x components x size bytes for an accessor that has no data (and copies sparse ones), whatever the file size.' },
  maxDecodedGeometryBytes: { value: 512 * MiB, unit: 'bytes', rationale: 'Sum of every accessor the loader may allocate, attributes, morph targets, animation and skin data included.' },
  decompressDeadlineMs: { value: 30_000, unit: 'ms', rationale: 'Decoding Draco or Meshopt geometry runs in a worker that is terminated after this time; the file is then shown as not decoded.' },
  editModeMaxTriangles: { value: 2_000_000, unit: 'count', rationale: 'Edit detail keeps the original geometry in a worker and simplifies it on every slider move; above this many triangles to simplify it is not offered.' },
  maxAbandonedParsers: { value: 1, unit: 'count', rationale: 'At most one parser that outlived its deadline is tolerated; further loads are refused until it settles.' },
});

export function limitValue(name: LimitName): number {
  return HARD_LIMITS[name].value;
}

const KiB = 1024;
export function formatLimit(name: LimitName, value: number = limitValue(name)): string {
  const info = HARD_LIMITS[name];
  if (info.unit === 'bytes') return value >= MiB ? `${trim(value / MiB)} MiB` : value >= KiB ? `${trim(value / KiB)} KiB` : `${value} bytes`;
  if (info.unit === 'ms') return value >= 1000 ? `${trim(value / 1000)} s` : `${value} ms`;
  if (info.unit === 'pixels') return `${value.toLocaleString('en-US')} px`;
  return value.toLocaleString('en-US');
}
function trim(n: number): string {
  return String(Math.round(n * 100) / 100);
}