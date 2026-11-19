// Runs every analysis that needs the file's bytes and returns serialisable Measurements.
// Dependencies that touch the browser (image decoding, the validator) are injected, so this stays testable.
import { resolveBuffers } from './accessors';
import { analyzeGeometry } from './geometry';
import { analyzeSurfaces, SURFACE_CHECKS } from './surfaces';
import { imageBytes, sniffImage } from './images';
import { parseGlbContainer } from '../glb';
import { headerReaderFor, preflightGlb } from '../safety/preflight';
import { formatViolation, rejectionReason } from '../safety/violation';
import { readSourceModel, type SourceModel } from './source';
import { imageTarget, materialTarget, nodeLabel, nodeTarget, textureTarget } from './targets';
import { mapValidatorReport, type ValidatorRun } from './validatorReport';
import { CancelledError, type AnalysisProgress, type Finding, type MaterialMetric, type Measurements, type Metrics, type Outcome, type TextureMetric, type ValidatorSummary } from './types';

export interface MeasureDeps {
  /** Decode an image fully; reject when it cannot be decoded. Absent when the environment has no decoder. */
  decodeImage?: (bytes: Uint8Array, mimeType: string) => Promise<{ width: number; height: number }>;
  /** Run the Khronos validator with external resource loading disabled. */
  validate?: (bytes: Uint8Array) => Promise<ValidatorRun>;
  onProgress?: (progress: AnalysisProgress) => void;
  isCancelled?: () => boolean;
  now?: () => number;
}

const DECODABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const INTRINSIC_CHECKS = [
  'khronos-validator', 'geometry-validity', 'geometry-degenerate', 'uv-coverage', 'uv-values', 'uv-degenerate',
  'primitive-modes', 'unnamed-mesh', 'texture-decode', 'texture-usage',
  ...SURFACE_CHECKS,
] as const;

function allNotRun(reason: string): Record<string, Outcome> {
  return Object.fromEntries(INTRINSIC_CHECKS.map((id) => [id, { ran: false, reason } as Outcome]));
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function measureGlb(buffer: ArrayBuffer, deps: MeasureDeps = {}): Promise<Measurements> {
  const now = deps.now ?? (() => Date.now());
  const started = now();
  const check = () => { if (deps.isCancelled?.()) throw new CancelledError(); };
  const progress = (stage: string, fraction: number) => deps.onProgress?.({ stage, fraction: Math.max(0, Math.min(1, fraction)) });

  const container = parseGlbContainer(buffer);
  if (!container.ok) {
    return { outcomes: allNotRun('The file is not a valid GLB container.'), metrics: null, validator: null, limitations: [], durationMs: now() - started };
  }
  const { json, binChunk, chunks } = container.container;
  const bin = binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null;
  const buffers = resolveBuffers(json, bin);
  // Defence in depth: the controller already preflights, but this runs in a worker that may be given any buffer.
  const preflight = preflightGlb(json, buffer.byteLength, headerReaderFor(json, buffers), chunks[0]?.length);
  // Only real excesses stop the analysis: measureGlb never decodes geometry, Draco, meshopt or KTX2 data, so an
  // indeterminate estimate for those does not make it unsafe (the controller still refuses them for the 3D preview).
  const excesses = preflight.violations.filter((v) => v.kind === 'exceeds');
  if (excesses.length > 0) {
    return { outcomes: allNotRun(rejectionReason(excesses)), metrics: null, validator: null, limitations: excesses.map(formatViolation), durationMs: now() - started };
  }
  const model = readSourceModel(json);
  const limitations: string[] = [];
  const outcomes: Record<string, Outcome> = {};

  // 1. Khronos validator (external resources disabled by the injected function)
  progress('Khronos validator', 0);
  let validatorSummary: ValidatorSummary | null = null;
  if (deps.validate) {
    try {
      const run = await deps.validate(new Uint8Array(buffer));
      const mapped = mapValidatorReport(run, model);
      outcomes['khronos-validator'] = mapped.outcome;
      validatorSummary = mapped.summary;
    } catch (error) {
      outcomes['khronos-validator'] = { ran: false, reason: `The validator failed to run: ${errorText(error)}` };
    }
  } else {
    outcomes['khronos-validator'] = { ran: false, reason: 'The Khronos validator is not available in this environment.' };
  }
  check();
  progress('Geometry and UVs', 0.15);

  // 2. Geometry, UVs, bounds, triangle counts
  const geometry = analyzeGeometry(model, buffers, { isCancelled: deps.isCancelled, onProgress: (f) => progress('Geometry and UVs', 0.15 + f * 0.45) });
  Object.assign(outcomes, geometry.outcomes);
  // The validator reports a missing TEXCOORD as an error too; the inspector's finding is the same fact with better targets.
  const validatorOutcome = outcomes['khronos-validator'];
  if (validatorOutcome?.ran && validatorSummary && geometry.outcomes['uv-coverage'].ran) {
    const duplicates = validatorOutcome.findings.filter((f) => f.id === 'khronos-validator:MESH_PRIMITIVE_TOO_FEW_TEXCOORDS');
    if (duplicates.length > 0) {
      validatorOutcome.findings = validatorOutcome.findings.filter((f) => !duplicates.includes(f));
      validatorSummary.duplicatesSuppressed = ['MESH_PRIMITIVE_TOO_FEW_TEXCOORDS'];
    }
  }
  limitations.push(...geometry.limitations);
  check();

  // Mesh nodes without a name, read from the original glTF nodes (not from generated Three.js names).
  outcomes['unnamed-mesh'] = {
    ran: true,
    findings: model.order.filter((n) => model.nodes[n]!.mesh !== null && model.nodes[n]!.name === null).map((n): Finding => {
      const mesh = model.nodes[n]!.mesh!;
      const meshName = model.meshes[mesh]?.name ?? null;
      return {
        id: `unnamed-mesh:node=${n}`, checkId: 'unnamed-mesh', severity: 'warning', source: 'inspector', title: 'Mesh node has no name',
        summary: `${nodeLabel(model, n)} draws mesh ${mesh}${meshName ? ` (\u201c${meshName}\u201d)` : ''} but the node itself has no name. Catalogs and configurators address parts by node name.`,
        evidence: { node: n, mesh, meshName },
        targets: [nodeTarget(model, n)],
        action: 'Give the part a descriptive name in the modelling tool (for example \u201cSeat\u201d or \u201cLeftArm\u201d) and re-export.',
      };
    }),
  };

  // Surfaces: winding, edges, UV overlap, texel density and part intersections (budgeted; see surfaces.ts)
  check();
  progress('Surfaces and UV layout', 0.6);
  Object.assign(outcomes, analyzeSurfaces(model, buffers, { isCancelled: deps.isCancelled, onProgress: (f) => progress('Surfaces and UV layout', 0.6 + f * 0.1) }));
  check();

  // 3. Textures: sizes, encoded bytes, real decoding
  const textureMetrics: TextureMetric[] = [];
  const decodeFindings: Finding[] = [];
  const untested: string[] = [];
  let attempted = 0;
  for (const image of model.images) {
    check();
    progress('Textures', 0.7 + (model.images.length === 0 ? 0 : (image.index / model.images.length) * 0.3));
    const owners = model.textures.filter((t) => t.images.includes(image.index)).map((t) => t.index);
    const materialsUsing = model.materialsByImage.get(image.index) ?? [];
    const bytes = imageBytes(json, buffers, image);
    const sniffed = bytes ? sniffImage(bytes) : null;
    const metric: TextureMetric = {
      texture: owners[0] ?? null, image: image.index, name: image.name ?? model.textures[owners[0] ?? -1]?.name ?? `Image ${image.index}`,
      mimeType: image.mimeType, sniffedMimeType: sniffed?.mime ?? null, encodedBytes: bytes ? bytes.length : null,
      width: sniffed?.width ?? null, height: sniffed?.height ?? null, sizeSource: sniffed?.width ? 'header' : null,
      decode: 'not-attempted', decodeError: null, usedByMaterials: materialsUsing, estimatedGpuBytes: null,
    };
    const targets = [imageTarget(model, image.index), ...owners.map((t) => textureTarget(model, t)), ...materialsUsing.map((m) => materialTarget(model, m))];
    if (!bytes) {
      metric.decode = 'no-bytes';
      untested.push(`image ${image.index} has no embedded bytes`);
    } else if (!sniffed?.mime || !DECODABLE.has(sniffed.mime)) {
      metric.decode = 'unsupported';
      untested.push(`image ${image.index} (${sniffed?.mime ?? image.mimeType ?? 'unknown format'}) needs a decoder this build does not include`);
    } else if (!deps.decodeImage) {
      metric.decode = 'not-attempted';
    } else {
      attempted++;
      try {
        const size = await deps.decodeImage(bytes, sniffed.mime);
        metric.width = size.width;
        metric.height = size.height;
        metric.sizeSource = 'decoded';
        metric.decode = 'ok';
      } catch (error) {
        metric.decode = 'failed';
        metric.decodeError = errorText(error);
        decodeFindings.push({
          id: `texture-decode:image=${image.index}`, checkId: 'texture-decode', severity: 'error', source: 'inspector',
          title: 'Texture image cannot be decoded',
          summary: `Image ${image.index} (${sniffed.mime}, ${bytes.length} bytes) could not be decoded: ${metric.decodeError.replace(/[.\s]+$/, '')}. Viewers drop or blank a texture they cannot decode, so surfaces that use it will render without it.`,
          evidence: { image: image.index, mimeType: sniffed.mime, encodedBytes: bytes.length, headerWidth: sniffed.width, headerHeight: sniffed.height, error: metric.decodeError },
          targets,
          action: 'Re-export the texture as a valid PNG or JPEG (check that the file is complete) and embed it again.',
        });
      }
    }
    if (metric.width && metric.height) metric.estimatedGpuBytes = Math.round(metric.width * metric.height * 4 * (4 / 3));
    textureMetrics.push(metric);
  }
  if (model.images.length === 0) outcomes['texture-decode'] = { ran: true, findings: [] };
  else if (!deps.decodeImage && attempted === 0 && textureMetrics.every((m) => m.decode !== 'unsupported' && m.decode !== 'no-bytes')) outcomes['texture-decode'] = { ran: false, reason: 'Image decoding is not available in this environment.' };
  else outcomes['texture-decode'] = { ran: true, findings: decodeFindings, ...(untested.length ? { untested: `${untested.length} image(s) could not be tested: ${untested.join('; ')}` } : {}) };

  // 4. Unused data (information only)
  const usage: Finding[] = [];
  const usedTextures = new Set(model.materials.flatMap((m) => m.textureRefs.map((r) => r.texture)));
  const unusedTextures = model.textures.filter((t) => !usedTextures.has(t.index));
  if (unusedTextures.length > 0) {
    usage.push({
      id: 'texture-usage:unused-textures', checkId: 'texture-usage', severity: 'info', source: 'inspector', title: 'Textures that no material uses',
      summary: `${unusedTextures.length} texture(s) are not referenced by any material and only add file size.`,
      evidence: { textures: unusedTextures.map((t) => t.index) }, targets: unusedTextures.slice(0, 8).map((t) => textureTarget(model, t.index)),
      action: 'Remove unused textures from the file.',
    });
  }
  // A material is used when a primitive draws it directly OR can show it through a KHR_materials_variants mapping: a
  // material used only by a product variant (another fabric, another finish) is part of the product, never "unused".
  const usedMaterials = usedMaterialIndices(model);
  const unusedMaterials = model.materials.filter((m) => !usedMaterials.has(m.index));
  if (unusedMaterials.length > 0) {
    usage.push({
      id: 'texture-usage:unused-materials', checkId: 'texture-usage', severity: 'info', source: 'inspector', title: 'Materials that no primitive or variant uses',
      summary: `${unusedMaterials.length} material(s) are not assigned to any primitive and are not used by any material variant.`,
      evidence: { materials: unusedMaterials.map((m) => m.index) }, targets: unusedMaterials.slice(0, 8).map((m) => materialTarget(model, m.index)),
      action: 'Remove unused materials from the file.',
    });
  }
  outcomes['texture-usage'] = { ran: true, findings: usage };

  const metrics = buildMetrics(model, geometry, textureMetrics);
  limitations.push('Draco, meshopt and KTX2/Basis data are not decoded; affected checks are reported as not checked or partial.');
  progress('Done', 1);
  return { outcomes, metrics, validator: validatorSummary, limitations, durationMs: now() - started };
}

/** Materials a primitive draws directly or through a KHR_materials_variants mapping. */
export function usedMaterialIndices(model: SourceModel): Set<number> {
  const used = new Set<number>();
  for (const mesh of model.meshes) for (const p of mesh.primitives) {
    if (p.material !== null) used.add(p.material);
    for (const m of p.variantMaterials) used.add(m);
  }
  return used;
}

function buildMetrics(model: SourceModel, geometry: ReturnType<typeof analyzeGeometry>, textures: TextureMetric[]): Metrics {
  const primitives = model.meshes.reduce((sum, m) => sum + m.primitives.length, 0);
  const materialPrimitives = new Map<number, number>();
  for (const mesh of model.meshes) for (const p of mesh.primitives) if (p.material !== null) materialPrimitives.set(p.material, (materialPrimitives.get(p.material) ?? 0) + 1);
  const materials: MaterialMetric[] = model.materials.map((m) => ({
    material: m.index, name: m.name ?? `Material ${m.index}`, textures: model.texturesByMaterial.get(m.index) ?? [],
    primitives: materialPrimitives.get(m.index) ?? 0, triangles: geometry.triangles.complete ? (geometry.materialTriangles.get(m.index) ?? 0) : null,
    doubleSided: m.doubleSided, alphaMode: m.alphaMode,
  }));
  const gpu = textures.map((t) => t.estimatedGpuBytes);
  const encoded = textures.map((t) => t.encodedBytes);
  return {
    counts: {
      nodes: model.nodes.length, reachableNodes: model.order.length, meshes: model.meshes.length, primitives,
      materials: model.materials.length, materialsUsed: usedMaterialIndices(model).size, textures: model.textures.length, images: model.images.length,
      instancedNodes: model.nodes.filter((n) => n.instancing).length,
    },
    triangles: geometry.triangles,
    vertices: geometry.vertices,
    bounds: geometry.bounds,
    textures,
    materials,
    estimatedTextureGpuBytes: gpu.length === 0 ? 0 : gpu.every((n) => n !== null) ? gpu.reduce((a, b) => a! + b!, 0) : null,
    encodedTextureBytes: encoded.length === 0 ? 0 : encoded.every((n) => n !== null) ? encoded.reduce((a, b) => a! + b!, 0) : null,
  };
}