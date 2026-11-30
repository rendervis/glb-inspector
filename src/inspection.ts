// Turns the load state, the analysis results and the budgets into the list of checks the UI and the report show.
// Pure. A check is "passed" only when it actually ran and found nothing; anything that did not run is "not-checked",
// and anything still waiting for the analysis is "pending".
import type { InspectorState } from './controller';
import { describeCategory } from './externalRefs';
import { formatLength } from './format';
import type { Budgets } from './settings';
import { checkFileSize, formatBytes } from './sizeCheck';
import { imageTarget, fileTarget, materialTarget, textureTarget } from './analysis/targets';
import { formatViolation, rejectionReason } from './safety/violation';
import type { SourceModel } from './analysis/source';
import { parseGlbContainer } from './glb';
import { evaluateProfile, type RuleResult, type Verdict } from './profiles/evaluate';
import { factsOf, type Facts } from './profiles/facts';
import type { Profile, Rule } from './profiles/types';
import type { CheckResult, CheckStatus, Coverage, Finding, Measurements, Metrics, Outcome, Severity, ValidatorSummary } from './analysis/types';

export type AnalysisState =
  | { status: 'idle' }
  | { status: 'running'; stage: string; fraction: number }
  | { status: 'done'; measurements: Measurements }
  | { status: 'cancelled' }
  /** The worker was terminated at the analysis deadline. No partial results are used. */
  | { status: 'timed-out'; deadlineMs: number }
  | { status: 'failed'; message: string };

export interface Summary {
  errors: number;
  warnings: number;
  review: number;
  info: number;
  passed: number;
  /** Checks that tested nothing (coverage "untested"). Partly checked and not applicable are counted separately. */
  notChecked: number;
  /** Checks that tested only part of what they apply to; never counted as passed. */
  partial: number;
  /** Checks that do not apply to this model. */
  notApplicable: number;
  pending: number;
}

export interface Inspection {
  fileName: string;
  fileSize: number | null;
  checks: CheckResult[];
  summary: Summary;
  metrics: Metrics | null;
  validator: ValidatorSummary | null;
  limitations: string[];
  analysis: 'pending' | 'complete' | 'cancelled' | 'failed' | 'timed-out';
  /** The active destination's verdict; present only when a non-Custom destination was given and the analysis is done. */
  verdict?: Verdict;
}

/** Checks listed so coverage is explicit. They are not implemented, so they are never "passed". */
export const NOT_IMPLEMENTED: Array<{ id: string; title: string; group: string; reason: string }> = [];
/** Formerly listed as not performed; now analysed (see analysis/surfaces.ts). Kept for the history of the report schema. */
export const FORMERLY_NOT_IMPLEMENTED: Array<{ id: string; title: string; group: string; reason: string }> = [
  { id: 'winding-consistency', title: 'Face winding consistency', group: 'Not performed', reason: 'Not implemented. Use the Normals view to look for inverted faces.' },
  { id: 'non-manifold-edges', title: 'Open or non-manifold surfaces', group: 'Not performed', reason: 'Not implemented. Open surfaces are often intentional, so this needs a human decision anyway.' },
  { id: 'uv-overlap', title: 'Overlapping UV islands', group: 'Not performed', reason: 'Not implemented. Use the UV checker view to inspect texture mapping.' },
  { id: 'texel-density', title: 'Texel density', group: 'Not performed', reason: 'Not implemented.' },
  { id: 'part-intersection', title: 'Intersecting furniture parts', group: 'Not performed', reason: 'Not implemented. A naive all-pairs triangle scan was deliberately not built; intersecting parts are often intentional (joints, cushions).' },
];

const SIZE_UNUSUAL = { min: 0.05, max: 5 };
const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, review: 2, info: 3 };

const sortFindings = (list: Finding[]) => [...list].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id));

function statusOf(findings: Finding[]): CheckStatus {
  return findings.some((f) => f.severity !== 'info') ? 'issues' : 'passed';
}

interface Context {
  state: InspectorState;
  analysis: AnalysisState;
  budgets: Budgets;
  source: SourceModel | null;
  /** The active destination. Custom is not passed: its budget checks already exist above. */
  destination?: { profile: Profile; label: string };
}

class Builder {
  readonly checks: CheckResult[] = [];
  add(id: string, title: string, group: string, result: { findings?: Finding[]; reason?: string; status?: CheckStatus; coverage?: Coverage }): void {
    const findings = sortFindings(result.findings ?? []);
    const status = result.status ?? statusOf(findings);
    // Checks that do not report their coverage: not-checked means nothing was tested; a result means it was complete.
    const coverage = status === 'pending' ? undefined : result.coverage ?? (status === 'not-checked' ? 'untested' : 'complete');
    this.checks.push({ id, title, group, status, findings, ...(result.reason ? { reason: result.reason } : {}), ...(coverage ? { coverage } : {}) });
  }
}

const finding = (f: Omit<Finding, 'source'> & { source?: Finding['source'] }): Finding => ({ source: 'inspector', ...f });

/** What an analysis-backed check can show right now. */
function fromAnalysis(ctx: Context, hasData: boolean, pick: (m: Measurements) => Outcome | undefined, extra?: (m: Measurements) => Finding[]): { findings?: Finding[]; reason?: string; status?: CheckStatus; coverage?: Coverage } {
  if (!hasData) {
    if (ctx.state.status === 'rejected') return { status: 'not-checked', reason: rejectionReason(ctx.state.violations) };
    return { status: 'not-checked', reason: 'There is no readable GLB data to analyse.' };
  }
  switch (ctx.analysis.status) {
    case 'idle':
    case 'running': return { status: 'pending', reason: 'Waiting for the analysis to finish.' };
    case 'cancelled': return { status: 'not-checked', reason: 'Analysis cancelled: it was stopped before it finished.' };
    case 'timed-out': return { status: 'not-checked', reason: `The analysis timed out after ${Math.round(ctx.analysis.deadlineMs / 100) / 10} s and was stopped.` };
    case 'failed': return { status: 'not-checked', reason: `The analysis failed: ${ctx.analysis.message}` };
    case 'done': {
      const outcome = pick(ctx.analysis.measurements);
      if (!outcome) return { status: 'not-checked', reason: 'This check did not run.' };
      if (!outcome.ran) return { status: 'not-checked', reason: outcome.reason, coverage: outcome.notApplicable ? 'not-applicable' : 'untested' };
      const findings = [...outcome.findings, ...(extra?.(ctx.analysis.measurements) ?? [])];
      const status = statusOf(findings);
      // A partial run keeps its findings and its reason, but never becomes a plain pass.
      if (status === 'passed' && outcome.untested) return { findings, status: 'not-checked', reason: outcome.untested, coverage: 'partial' };
      return { findings, ...(outcome.untested ? { reason: outcome.untested, coverage: 'partial' as const } : { coverage: 'complete' as const }) };
    }
  }
}

export function buildInspection(ctx: Context): Inspection | null {
  const { state, budgets } = ctx;
  if (state.status === 'idle' || state.status === 'loading') return null;
  const b = new Builder();
  const hasData = state.status === 'ready' || state.status === 'blocked' || (state.status === 'error' && state.buffer !== null);
  const containerValid = state.status !== 'invalid' && !(state.status === 'error' && state.fileSize === null);
  const measurements = ctx.analysis.status === 'done' ? ctx.analysis.measurements : null;
  const metrics = measurements?.metrics ?? null;
  const metricsResult = (check: () => { findings?: Finding[]; reason?: string; status?: CheckStatus }) => {
    const base = fromAnalysis(ctx, hasData, () => ({ ran: true, findings: [] }));
    if (base.status === 'pending' || base.status === 'not-checked') return base;
    if (!metrics) return { status: 'not-checked' as const, reason: 'The file could not be measured.' };
    return check();
  };

  // ---- File ----
  const rejected = state.status === 'rejected' ? state : null;
  const containerChecked = !rejected || rejected.stage === 'preflight';
  const refs = state.status === 'blocked' || state.status === 'rejected' ? state.references : [];
  if (rejected && !containerChecked) {
    b.add('glb-container', 'GLB container', 'File', { status: 'not-checked', reason: rejected.stage === 'size' ? 'The file was refused by its size before it was read, so its container was not checked.' : 'The JSON chunk was refused by its size and was not parsed.' });
  } else if (state.status === 'invalid') {
    b.add('glb-container', 'GLB container', 'File', { findings: [finding({ id: 'glb-container:invalid', checkId: 'glb-container', severity: 'error', title: 'Not a valid GLB 2.0 file', summary: state.errors.join(' '), evidence: { errors: state.errors }, targets: [fileTarget()], action: 'Re-export the model as a binary glTF 2.0 (.glb) file, or choose a different file.' })] });
  } else if (!containerValid) {
    b.add('glb-container', 'GLB container', 'File', { findings: [finding({ id: 'glb-container:unreadable', checkId: 'glb-container', severity: 'error', title: 'The file could not be read', summary: (state as Extract<InspectorState, { status: 'error' }>).message, evidence: {}, targets: [fileTarget()], action: 'Check that the file is accessible and try opening it again.' })] });
  } else {
    b.add('glb-container', 'GLB container', 'File', { findings: [] });
  }

  if (!containerValid || !containerChecked) b.add('external-references', 'External references', 'File', { status: 'not-checked', reason: containerChecked ? 'The file is not a readable GLB container.' : 'The file contents were not parsed, so references were not checked.' });
  else if (refs.length > 0) {
    b.add('external-references', 'External references', 'File', {
      findings: refs.map((r) => finding({
        id: `external-reference:${r.kind}:${r.index}`, checkId: 'external-references', severity: 'error',
        title: `External ${r.kind} reference`,
        summary: `${r.kind} ${r.index} points to a ${describeCategory(r.category)}: ${r.uri}. It was not requested, so the 3D preview is unavailable.`,
        evidence: { kind: r.kind, index: r.index, category: r.category, uri: r.uri },
        targets: r.kind === 'image' ? [ctx.source ? imageTarget(ctx.source, r.index) : fileTarget()] : [fileTarget()],
        action: 'Embed the resource in the GLB (export as .glb with textures and buffers packed in) and open it again.',
      })),
    });
  } else b.add('external-references', 'External references', 'File', { findings: [] });

  if (state.fileSize === null) b.add('file-size', 'File size', 'File', { status: 'not-checked', reason: 'The file size is unknown because the file could not be read.' });
  else {
    const size = checkFileSize(state.fileSize, budgets.fileSizeMiB);
    b.add('file-size', 'File size', 'File', {
      findings: size.status === 'warning' ? [finding({
        id: 'file-size', checkId: 'file-size', severity: 'warning', title: 'File size over budget', summary: size.message,
        evidence: { bytes: state.fileSize, limitMiB: budgets.fileSizeMiB, limitBytes: Math.round(budgets.fileSizeMiB * 1_048_576) },
        targets: [fileTarget()], action: 'Reduce texture resolution, remove unused data or simplify geometry in the modelling tool, then re-export.',
      })] : [],
    });
  }

  // Present only for a file whose geometry was decoded to be inspected (the other checks then ran on the decoded copy).
  if (state.status === 'ready' && state.compression) {
    const codec = state.compression === 'both' ? 'Draco and Meshopt' : state.compression === 'draco' ? 'Draco' : 'Meshopt';
    b.add('geometry-compression', 'Geometry compression', 'File', {
      findings: [finding({
        id: 'geometry-compression', checkId: 'geometry-compression', severity: 'info', title: 'Geometry is stored compressed',
        summary: `Geometry is stored compressed (${codec}); it was decoded here for inspection.`,
        evidence: { codec: state.compression, fileBytes: state.fileSize, decodedBytes: state.buffer.byteLength },
        targets: [fileTarget()], action: 'No action needed. The file itself was not changed.',
      })],
    });
  }

  if (!rejected && !containerValid) {
    b.add('resource-safety', 'Safety limits', 'File', { status: 'not-checked', reason: 'The file is not a readable GLB container, so declared sizes could not be estimated.' });
  } else {
    b.add('resource-safety', 'Safety limits', 'File', {
      findings: (rejected?.violations ?? []).map((v) => finding({
        id: `resource-safety:${v.limit}:${v.kind}`, checkId: 'resource-safety', severity: 'error',
        title: v.kind === 'exceeds' ? `Safety limit exceeded: ${v.limit}` : `Size cannot be estimated: ${v.limit}`,
        summary: `The 3D preview and the analyses were not started. ${formatViolation(v)}`,
        evidence: { limit: v.limit, kind: v.kind, value: v.value, max: v.max },
        targets: [fileTarget()],
        action: 'Reduce the file in the modelling tool (fewer or smaller textures, less geometry, a flatter hierarchy) and export it again. The limits protect the browser and cannot be changed in the Budgets.',
      })),
    });
  }
  // ---- Structure ----
  b.add('khronos-validator', 'Khronos glTF Validator', 'Structure', fromAnalysis(ctx, hasData, (m) => m.outcomes['khronos-validator']));

  // ---- Geometry ----
  b.add('world-dimensions', 'World-space dimensions', 'Geometry', metricsResult(() => {
    const bounds = metrics!.bounds;
    if (!bounds) return { status: 'not-checked', reason: 'Bounds could not be measured for every primitive.' };
    const fs: Finding[] = [];
    const longest = Math.max(...bounds.size);
    const dims = `${formatLength(bounds.size[0])} \u00d7 ${formatLength(bounds.size[1])} \u00d7 ${formatLength(bounds.size[2])}`;
    const flat = (['X (width)', 'Y (height)', 'Z (depth)'] as const).filter((_, i) => bounds.size[i] === 0);
    if (flat.length > 0) fs.push(finding({ id: 'world-dimensions:flat', checkId: 'world-dimensions', severity: 'review', title: 'Model has no extent on an axis', summary: `The model measures ${dims}; it is flat along ${flat.join(', ')}.`, evidence: { size: bounds.size }, targets: [fileTarget()], action: 'Check in the viewport whether a flat model is intended.' }));
    if (longest > 0 && (longest < SIZE_UNUSUAL.min || longest > SIZE_UNUSUAL.max)) {
      fs.push(finding({ id: 'world-dimensions:unusual-size', checkId: 'world-dimensions', severity: 'review', title: 'Unusual model size', summary: `The longest side is ${formatLength(longest)}. glTF units are metres, and furniture normally measures between ${SIZE_UNUSUAL.min} m and ${SIZE_UNUSUAL.max} m. A wrong export scale (centimetres or millimetres exported as metres) is a common cause.`, evidence: { size: bounds.size, longest }, targets: [fileTarget()], action: 'Compare the measured size with the product\u2019s real dimensions and fix the export scale if they differ.' }));
    }
    if (bounds.approximate) fs.push(finding({ id: 'world-dimensions:approximate', checkId: 'world-dimensions', severity: 'info', title: 'Bounds are approximate', summary: 'Some geometry (instanced or unreadable data) was bounded by its bounding box rather than vertex by vertex.', evidence: {}, targets: [fileTarget()], action: 'No action needed unless the exact size matters.' }));
    return { findings: fs };
  }));

  b.add('triangle-budget', 'Triangle budget', 'Geometry', metricsResult(() => {
    const t = metrics!.triangles;
    const over = t.rendered > budgets.maxTriangles;
    if (!over && !t.complete) return { status: 'not-checked', reason: 'Some primitives\u2019 sizes could not be determined, so the total is incomplete.' };
    return { findings: over ? [finding({ id: 'triangle-budget', checkId: 'triangle-budget', severity: 'warning', title: 'Triangle count over budget', summary: `${t.complete ? '' : 'At least '}${t.rendered.toLocaleString('en-US')} triangles are drawn (node reuse and instancing included), over the limit of ${budgets.maxTriangles.toLocaleString('en-US')}.`, evidence: { rendered: t.rendered, authored: t.authored, limit: budgets.maxTriangles }, targets: [fileTarget()], action: 'Simplify the geometry or remove hidden detail in the modelling tool, then re-export.' })] : [] };
  }));

  b.add('material-budget', 'Material budget', 'Geometry', metricsResult(() => {
    const count = metrics!.counts.materials;
    return { findings: count > budgets.maxMaterials ? [finding({ id: 'material-budget', checkId: 'material-budget', severity: 'warning', title: 'Material count over budget', summary: `The file has ${count} materials, over the limit of ${budgets.maxMaterials}. Each material can add a draw call.`, evidence: { materials: count, limit: budgets.maxMaterials }, targets: metrics!.materials.slice(0, 8).map((m) => ctx.source ? materialTarget(ctx.source, m.material) : fileTarget()), action: 'Share materials between parts that look the same, where that does not change the product.' })] : [] };
  }));

  for (const [id, title] of [['geometry-validity', 'Geometry data is valid'], ['geometry-degenerate', 'Zero-area triangles'], ['primitive-modes', 'Primitive types'], ['unnamed-mesh', 'Mesh nodes have names']] as const) {
    b.add(id, title, 'Geometry', fromAnalysis(ctx, hasData, (m) => m.outcomes[id]));
  }

  // ---- Textures and UVs ----
  const failedImages = new Set((metrics?.textures ?? []).filter((t) => t.decode === 'failed').map((t) => t.image));
  const dropped = state.status === 'ready' ? state.model.index.droppedTextures : [];
  const droppedLabel = (d: (typeof dropped)[number]) => (ctx.source ? materialTarget(ctx.source, d.material).label : `Material ${d.material}`);

  if (state.status === 'ready') {
    const unexplained = dropped.filter((d) => !(ctx.source?.textures[d.texture]?.images ?? []).some((i) => failedImages.has(i)));
    const loaderFindings = unexplained.map((d) => finding({
      id: `texture-load:material=${d.material}:slot=${d.slot}`, checkId: 'texture-load', severity: 'error', title: 'Texture missing in the viewer',
      summary: `${droppedLabel(d)} declares texture ${d.texture} in ${d.slot}, but the loaded material has no ${d.property}: the loader could not load or decode the image and carried on without it, so the preview shows this surface without the texture.`,
      evidence: { material: d.material, slot: d.slot, texture: d.texture, property: d.property },
      targets: [...(ctx.source ? [materialTarget(ctx.source, d.material), textureTarget(ctx.source, d.texture)] : [])],
      action: 'Re-export the texture as a valid PNG or JPEG and embed it again.',
    }));
    const stray = state.model.loaderErrors.length > 0 && dropped.length === 0 ? [finding({ id: 'texture-load:loader-errors', checkId: 'texture-load', severity: 'error', title: 'The loader reported failed resources', summary: `${state.model.loaderErrors.length} resource(s) failed to load in the viewer.`, evidence: { failedResources: state.model.loaderErrors.length }, targets: [fileTarget()], action: 'Re-export the model with all textures embedded as valid images.' })] : [];
    b.add('texture-load', 'Textures applied in the viewer', 'Textures & UVs', { findings: [...loaderFindings, ...stray] });
  } else b.add('texture-load', 'Textures applied in the viewer', 'Textures & UVs', { status: 'not-checked', reason: 'No preview was created, so the loaded materials could not be compared with the file.' });

  b.add('texture-decode', 'Texture images decode', 'Textures & UVs', fromAnalysis(ctx, hasData, (m) => m.outcomes['texture-decode'], undefined));
  const decodeCheck = b.checks[b.checks.length - 1]!;
  if (dropped.length > 0) {
    decodeCheck.findings = decodeCheck.findings.map((f) => {
      const confirmed = dropped.filter((d) => (ctx.source?.textures[d.texture]?.images ?? []).includes(Number(f.evidence.image)));
      if (confirmed.length === 0) return f;
      const labels = confirmed.map(droppedLabel);
      return { ...f, summary: `${f.summary} The viewer confirmed it: ${labels.join(', ')} rendered without this texture.`, evidence: { ...f.evidence, viewerDroppedSlots: confirmed.map((d) => `${droppedLabel(d)} \u2192 ${d.slot}`) } };
    });
  }

  b.add('texture-budget', 'Texture size budget', 'Textures & UVs', metricsResult(() => {
    const fs: Finding[] = [];
    let unknown = 0;
    for (const t of metrics!.textures) {
      if (!t.width || !t.height) { unknown++; continue; }
      if (Math.max(t.width, t.height) > budgets.maxTextureDimension) {
        fs.push(finding({
          id: `texture-budget:image=${t.image}`, checkId: 'texture-budget', severity: 'warning', title: 'Texture exceeds the size budget',
          summary: `${t.name} is ${t.width} \u00d7 ${t.height} px (${formatBytes(t.encodedBytes ?? 0)} encoded), over the limit of ${budgets.maxTextureDimension} px on its longest side.`,
          evidence: { image: t.image, width: t.width, height: t.height, limit: budgets.maxTextureDimension, encodedBytes: t.encodedBytes, estimatedGpuBytes: t.estimatedGpuBytes },
          targets: ctx.source ? [imageTarget(ctx.source, t.image), ...ctx.source.textures.filter((x) => x.images.includes(t.image)).map((x) => textureTarget(ctx.source!, x.index)), ...t.usedByMaterials.map((m) => materialTarget(ctx.source!, m))] : [fileTarget()],
          action: `Re-export the texture at no more than ${budgets.maxTextureDimension} px on its longest side.`,
        }));
      }
    }
    if (fs.length === 0 && unknown > 0) return { status: 'not-checked', reason: `${unknown} texture(s) have an unknown size, so the budget could not be applied.` };
    return { findings: fs };
  }));

  for (const [id, title] of [['uv-coverage', 'UV sets required by materials'], ['uv-values', 'UV values'], ['uv-degenerate', 'UV triangles with no area'], ['texture-usage', 'Unused materials and textures']] as const) {
    b.add(id, title, 'Textures & UVs', fromAnalysis(ctx, hasData, (m) => m.outcomes[id]));
  }

  // Surface diagnostics: ambiguous results are review items with evidence; nothing is repaired.
  b.add('winding-consistency', 'Face winding consistency', 'Geometry', fromAnalysis(ctx, hasData, (m) => m.outcomes['winding-consistency']));
  b.add('non-manifold-edges', 'Open or non-manifold surfaces', 'Geometry', fromAnalysis(ctx, hasData, (m) => m.outcomes['non-manifold-edges']));
  b.add('part-intersection', 'Intersecting furniture parts', 'Geometry', fromAnalysis(ctx, hasData, (m) => m.outcomes['part-intersection']));
  b.add('uv-overlap', 'Overlapping UV islands', 'Textures & UVs', fromAnalysis(ctx, hasData, (m) => m.outcomes['uv-overlap']));
  b.add('texel-density', 'Texel density', 'Textures & UVs', fromAnalysis(ctx, hasData, (m) => m.outcomes['texel-density']));
  for (const n of NOT_IMPLEMENTED) b.add(n.id, n.title, n.group, { status: 'not-checked', reason: n.reason });

  let verdict: Verdict | undefined;
  if (ctx.destination && ctx.destination.profile.id !== 'custom' && hasData) verdict = addDestinationChecks(b, ctx, ctx.destination, measurements);
  const all = b.checks.flatMap((c) => c.findings);
  const count = (s: Severity) => all.filter((f) => f.severity === s).length;
  const summary: Summary = {
    errors: count('error'), warnings: count('warning'), review: count('review'), info: count('info'),
    passed: b.checks.filter((c) => c.status === 'passed').length,
    notChecked: b.checks.filter((c) => c.status === 'not-checked' && c.coverage !== 'partial' && c.coverage !== 'not-applicable').length,
    partial: b.checks.filter((c) => c.coverage === 'partial').length,
    notApplicable: b.checks.filter((c) => c.coverage === 'not-applicable').length,
    pending: b.checks.filter((c) => c.status === 'pending').length,
  };
  const limitations = measurements?.limitations ?? [];
  return {
    fileName: state.fileName, fileSize: state.fileSize, checks: b.checks, summary, metrics,
    validator: measurements?.validator ?? null, limitations, ...(verdict ? { verdict } : {}),
    analysis: ctx.analysis.status === 'done' ? 'complete' : ctx.analysis.status === 'cancelled' ? 'cancelled' : ctx.analysis.status === 'timed-out' ? 'timed-out' : ctx.analysis.status === 'failed' ? 'failed' : 'pending',
  };
}
const used = (facts: Facts) => facts.materials.filter((m) => m.used !== false);
/** The objects a failed destination rule is about. File-level rules, and any rule whose offenders cannot be named, keep the file target. */
export function destinationTargets(r: RuleResult, rule: Rule | undefined, facts: Facts, ctx: Pick<Context, 'source' | 'budgets'>): Finding['targets'] {
  const model = ctx.source;
  if (!model || !rule) return [fileTarget()];
  const imagesOut = (images: number[]): Finding['targets'] => images.flatMap((image) => !model.images[image] ? [] : [imageTarget(model, image), ...model.textures.filter((x) => x.images.includes(image)).map((x) => textureTarget(model, x.index))]);
  const materialsOut = (list: { index: number }[]): Finding['targets'] => list.filter((m) => model.materials[m.index]).slice(0, 8).map((m) => materialTarget(model, m.index));
  const live = (n: number) => (rule.source !== 'tool-recommendation' && typeof rule.limit === 'number' ? rule.limit : n);
  let out: Finding['targets'] = [];
  switch (r.ruleId) {
    case 'texture-max-side': { const max = live(ctx.budgets.maxTextureDimension); out = imagesOut(facts.textures.filter((t) => t.width !== null && t.height !== null && Math.max(t.width, t.height) > max).map((t) => t.image)); break; }
    case 'texture-min-side': { const min = typeof rule.limit === 'number' ? rule.limit : 0; out = imagesOut(facts.textures.filter((t) => t.smallestSide !== null && t.smallestSide < min).map((t) => t.image)); break; }
    case 'texture-square-pot': out = imagesOut(facts.textures.filter((t) => t.square !== null && t.powerOfTwo !== null && !(t.square && t.powerOfTwo)).map((t) => t.image)); break;
    case 'texture-format': { const allowed = Array.isArray(rule.limit) ? (rule.limit as readonly string[]) : ['image/png', 'image/jpeg']; out = imagesOut(facts.textures.filter((t) => t.dataUri || (t.mimeType !== null && !allowed.includes(t.mimeType))).map((t) => t.image)); break; }
    case 'required-pbr-maps': out = materialsOut(used(facts).filter((m) => !m.hasBaseColorTexture || !m.hasMetallicRoughnessTexture)); break;
    case 'no-double-sided': out = materialsOut(used(facts).filter((m) => m.doubleSided)); break;
    case 'orm-packed': out = materialsOut(used(facts).filter((m) => m.occlusionImage != null && m.metallicRoughnessImage != null && m.occlusionImage !== m.metallicRoughnessImage)); break;
    default: break;
  }
  return out.length > 0 ? out : [fileTarget()];
}
const PLACEMENT_RULES: ReadonlySet<string> = new Set(['resting-on-floor', 'origin-at-base', 'real-world-scale']);
function destinationFinding(r: RuleResult, id: string, group: string, target: Finding['targets']): Finding {
  const src = r.source === 'tool-recommendation' ? 'tool recommendation' : r.source.url;
  return finding({
    id, checkId: id, severity: r.kind === 'required' ? 'warning' : 'review', title: r.label,
    summary: `${r.value ?? 'no value'}${r.limit ? ` (limit ${r.limit})` : ''}${r.reason ? `. ${r.reason}` : ''}`,
    evidence: { value: r.value, limit: r.limit, kind: r.kind, source: src, group },
    targets: target,
    action: PLACEMENT_RULES.has(r.ruleId) ? (r.ruleId === 'real-world-scale' ? 'Use Fix units in Reduce file size \u2192 Advanced.' : 'Use Set pivot \u2192 Floor in the editor (Edit), then Create.') : `Change the model so that "${r.label}" is met${r.limit ? ` (${r.limit})` : ''}, then re-export it.`,
  });
}

/** One check per rule of the destination's profile. Returns the verdict once the analysis is done. */
function addDestinationChecks(b: Builder, ctx: Context, destination: { profile: Profile; label: string }, measurements: Measurements | null): Verdict | undefined {
  const group = `Destination: ${destination.label}`;
  const { profile } = destination;
  const idOf = (ruleId: string) => `destination:${ruleId}`;
  const notRun = (reason: string, status: CheckStatus) => { for (const rule of profile.rules) b.add(idOf(rule.id), rule.label, group, { status, reason }); };
  const state = ctx.state;
  if (ctx.analysis.status === 'idle' || ctx.analysis.status === 'running') { notRun('Waiting for the analysis to finish.', 'pending'); return undefined; }
  if (ctx.analysis.status !== 'done' || !measurements) { notRun('The analysis did not finish, so the rules could not be checked.', 'not-checked'); return undefined; }
  const buffer = 'buffer' in state ? state.buffer : null;
  const parsed = buffer ? parseGlbContainer(buffer) : null;
  if (!buffer || !parsed || !parsed.ok) { notRun('The file is not a readable GLB container.', 'not-checked'); return undefined; }
  const metrics = measurements.metrics ?? null;
  // A decoded file: the extension rules judge the extensions of the file as opened.
  const openedBytes = 'originalBuffer' in state ? state.originalBuffer : undefined;
  const opened = openedBytes ? parseGlbContainer(openedBytes) : null;
  const facts = factsOf(parsed.container.json, metrics, opened && opened.ok ? opened.container.json : null);
  const verdict = evaluateProfile(profile, { facts, metrics, validator: measurements.validator ?? null, fileBytes: ('fileSize' in state ? state.fileSize : null) ?? buffer.byteLength, isGlb: true, budgets: ctx.budgets });
  for (const r of verdict.results) {
    const id = idOf(r.ruleId);
    if (r.status === 'fail') b.add(id, r.label, group, { findings: [destinationFinding(r, id, group, destinationTargets(r, profile.rules.find((x) => x.id === r.ruleId), facts, ctx))] });
    else if (r.status === 'unknown') b.add(id, r.label, group, { status: 'not-checked', reason: r.reason ?? 'This rule could not be checked.' });
    else b.add(id, r.label, group, { findings: [] });
  }
  return verdict;
}