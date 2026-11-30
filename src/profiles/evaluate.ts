// Rule evaluation and the verdict. Pure; no DOM, no Three.js. A rule returns 'unknown' whenever an input is missing; nothing is guessed.
import type { Metrics, ValidatorSummary } from '../analysis/types';
import { formatCount, formatLength } from '../format';
import type { Budgets } from '../settings';
import { BYTES_PER_MIB, formatBytes } from '../sizeCheck';
import type { Facts } from './facts';
import type { Profile, ProfileId, Rule, RuleId, RuleKind } from './types';

export type RuleStatus = 'pass' | 'fail' | 'unknown';
export type VerdictStatus = 'accepted' | 'accepted-with-warnings' | 'not-accepted' | 'cannot-tell';

export interface RuleResult {
  ruleId: RuleId;
  kind: RuleKind;
  label: string;
  status: RuleStatus;
  value: string | null;
  limit: string | null;
  reason?: string;
  source: Rule['source'];
}

export interface Verdict {
  profile: ProfileId;
  status: VerdictStatus;
  results: RuleResult[];
  /** Latest read date among the profile's published sources; null when every rule is a tool recommendation. */
  rulesRead: string | null;
}

export interface EvalInput {
  facts: Facts;
  metrics: Metrics | null;
  validator: ValidatorSummary | null;
  fileBytes: number;
  isGlb: boolean;
  budgets: Budgets;
}

/** Same range as the "world-dimensions" check in inspection.ts. */
const SIZE_UNUSUAL = { min: 0.05, max: 5 };
/** Shopify publishes its limits in MB; those are decimal megabytes. */
const MB = 1_000_000;
const SHOW = 3;
const UNSURE_EXTENSIONS: readonly string[] = ['KHR_texture_transform', 'KHR_materials_variants'];

interface Outcome { status: RuleStatus; value: string | null; limit: string | null; reason?: string }
const pass = (value: string | null, limit: string | null): Outcome => ({ status: 'pass', value, limit });
const fail = (value: string | null, limit: string | null, reason?: string): Outcome => ({ status: 'fail', value, limit, ...(reason ? { reason } : {}) });
const unknown = (reason: string, limit: string | null = null, value: string | null = null): Outcome => ({ status: 'unknown', value, limit, reason });

const first = (items: string[]): string => (items.length > SHOW ? `${items.slice(0, SHOW).join(', ')} and ${items.length - SHOW} more` : items.join(', '));
const plural = (n: number, one: string, many = `${one}s`): string => `${formatCount(n)} ${n === 1 ? one : many}`;

/** A published limit is used as written; a tool recommendation follows the live budget. */
const hasSource = (rule: Rule): boolean => rule.source !== 'tool-recommendation';
const numericLimit = (rule: Rule, live: number): number => (hasSource(rule) && typeof rule.limit === 'number' ? rule.limit : live);

function fileSize(rule: Rule, input: EvalInput): Outcome {
  const published = hasSource(rule) && typeof rule.limit === 'number';
  const limitBytes = published ? (rule.limit as number) * MB : input.budgets.fileSizeMiB * BYTES_PER_MIB;
  const limit = published ? `${formatCount(rule.limit as number)} MB` : formatBytes(Math.round(limitBytes));
  const value = formatBytes(input.fileBytes);
  return input.fileBytes <= limitBytes ? pass(value, limit) : fail(value, limit);
}

function triangles(rule: Rule, input: EvalInput): Outcome {
  const limitN = numericLimit(rule, input.budgets.maxTriangles);
  const limit = plural(limitN, 'triangle');
  if (!input.metrics) return unknown('The model was not measured.', limit);
  const t = input.metrics.triangles;
  const value = plural(t.rendered, 'triangle');
  if (t.rendered > limitN) return fail(value, limit);
  if (!t.complete) return unknown('Some primitives\u2019 sizes could not be determined, so the total is incomplete.', limit, value);
  return pass(value, limit);
}

function materialsMax(rule: Rule, input: EvalInput): Outcome {
  const limitN = numericLimit(rule, input.budgets.maxMaterials);
  const limit = plural(limitN, 'material');
  if (!input.metrics) return unknown('The model was not measured.', limit);
  const n = input.metrics.counts.materials;
  return n > limitN ? fail(plural(n, 'material'), limit) : pass(plural(n, 'material'), limit);
}

const describeTexture = (t: Facts['textures'][number]): string => `${t.width} \u00d7 ${t.height} px (image ${t.image})`;

/** Shared by the max-side, min-side and square/power-of-two rules. Failure beats unknown beats pass. */
function textureRule(input: EvalInput, limit: string | null, failsOn: (t: Facts['textures'][number]) => boolean | null, extra?: (t: Facts['textures'][number]) => string): Outcome {
  const failed: string[] = [];
  let unknownCount = 0;
  for (const t of input.facts.textures) {
    const r = failsOn(t);
    if (r === null) unknownCount++;
    else if (r) failed.push(extra ? extra(t) : describeTexture(t));
  }
  if (failed.length > 0) return fail(first(failed), limit, `${plural(failed.length, 'texture')} out of range.`);
  if (unknownCount > 0) return unknown(`The size of ${plural(unknownCount, 'texture')} is unknown.`, limit);
  return pass(input.facts.textures.length === 0 ? 'No textures' : plural(input.facts.textures.length, 'texture'), limit);
}

function textureMaxSide(rule: Rule, input: EvalInput): Outcome {
  const max = numericLimit(rule, input.budgets.maxTextureDimension);
  return textureRule(input, `${formatCount(max)} px`, (t) => (t.width === null || t.height === null ? null : Math.max(t.width, t.height) > max));
}

function textureMinSide(rule: Rule, input: EvalInput): Outcome {
  const min = typeof rule.limit === 'number' ? rule.limit : 0;
  return textureRule(input, `${formatCount(min)} px`, (t) => (t.smallestSide === null ? null : t.smallestSide < min));
}

function textureSquarePot(_rule: Rule, input: EvalInput): Outcome {
  return textureRule(input, 'square, power of two', (t) => (t.square === null || t.powerOfTwo === null ? null : !(t.square && t.powerOfTwo)));
}

function textureFormat(rule: Rule, input: EvalInput): Outcome {
  const allowed = Array.isArray(rule.limit) ? (rule.limit as readonly string[]) : ['image/png', 'image/jpeg'];
  const limit = allowed.map((m) => m.replace('image/', '').toUpperCase()).join(' or ') + ', not data: URIs';
  const failed: string[] = [];
  let unknownCount = 0;
  for (const t of input.facts.textures) {
    if (t.dataUri) failed.push(`image ${t.image} (data: URI)`);
    else if (t.mimeType === null) unknownCount++;
    else if (!allowed.includes(t.mimeType)) failed.push(`image ${t.image} (${t.mimeType})`);
  }
  if (failed.length > 0) return fail(first(failed), limit, `${plural(failed.length, 'image')} not allowed.`);
  if (unknownCount > 0) return unknown(`The type of ${plural(unknownCount, 'image')} is unknown.`, limit);
  return pass(input.facts.textures.length === 0 ? 'No textures' : plural(input.facts.textures.length, 'texture'), limit);
}

const usedMaterials = (facts: Facts) => facts.materials.filter((m) => m.used !== false);
const materialName = (m: Facts['materials'][number]): string => (m.name ? `${m.name} (material ${m.index})` : `material ${m.index}`);

function requiredPbrMaps(_rule: Rule, input: EvalInput): Outcome {
  const missing = usedMaterials(input.facts).filter((m) => !m.hasBaseColorTexture || !m.hasMetallicRoughnessTexture).map((m) => {
    const what = [!m.hasBaseColorTexture ? 'baseColor' : '', !m.hasMetallicRoughnessTexture ? 'metallicRoughness' : ''].filter(Boolean).join(' and ');
    return `${materialName(m)} lacks ${what}`;
  });
  const limit = 'baseColor and metallicRoughness textures';
  return missing.length > 0 ? fail(first(missing), limit, `${plural(missing.length, 'material')} without the required maps.`) : pass(plural(usedMaterials(input.facts).length, 'material'), limit);
}

function noAnimationCameraLight(_rule: Rule, input: EvalInput): Outcome {
  const { animations, cameras, lights } = input.facts;
  const found = [animations > 0 ? plural(animations, 'animation') : '', cameras > 0 ? plural(cameras, 'camera') : '', lights > 0 ? plural(lights, 'light') : ''].filter(Boolean);
  return found.length > 0 ? fail(found.join(', '), 'none') : pass('none', 'none');
}

function extensionsAllowed(rule: Rule, input: EvalInput): Outcome {
  const allowed = Array.isArray(rule.limit) ? (rule.limit as readonly string[]) : [];
  const extra = input.facts.extensionsUsed.filter((e) => !allowed.includes(e));
  const limit = allowed.join(', ');
  if (extra.length === 0) return pass(input.facts.extensionsUsed.join(', ') || 'none', limit);
  const hard = extra.filter((e) => !UNSURE_EXTENSIONS.includes(e));
  if (hard.length > 0) return fail(first(hard), limit, `${plural(hard.length, 'extension')} not in the list.`);
  return unknown(rule.note ?? 'These extensions are not in the quoted list.', limit, extra.join(', '));
}

function restingOnFloor(_rule: Rule, input: EvalInput): Outcome {
  const p = input.facts.placement;
  if (!p || p.restsOnFloor === null || p.centred === null) return unknown('The model\u2019s exact bounds are not known.');
  const value = `lowest point ${formatLength(p.minY)}, base centre at X ${formatLength(p.cx)}, Z ${formatLength(p.cz)}`;
  return p.restsOnFloor && p.centred ? pass(value, 'Y=0, centred within 1 cm') : fail(value, 'Y=0, centred within 1 cm');
}

function realWorldScale(_rule: Rule, input: EvalInput): Outcome {
  const longest = input.facts.longestSide;
  const limit = `${SIZE_UNUSUAL.min} m to ${SIZE_UNUSUAL.max} m on the longest side`;
  if (longest === null) return unknown('The model\u2019s bounds are not known.', limit);
  const value = formatLength(longest);
  return longest >= SIZE_UNUSUAL.min && longest <= SIZE_UNUSUAL.max ? pass(value, limit) : fail(value, limit);
}

function oneUvSet(rule: Rule, input: EvalInput): Outcome {
  const max = typeof rule.limit === 'number' ? rule.limit : 1;
  const n = input.facts.maxUvSets;
  return n <= max ? pass(plural(n, 'UV set'), `${max}`) : fail(plural(n, 'UV set'), `${max}`);
}

function ormPacked(_rule: Rule, input: EvalInput): Outcome {
  const limit = 'one image for occlusion and metallicRoughness';
  const used = usedMaterials(input.facts);
  if (used.some((m) => m.occlusionImage === undefined || m.metallicRoughnessImage === undefined)) return unknown('The texture links were not read.', limit);
  const split = used.filter((m) => m.occlusionImage !== null && m.metallicRoughnessImage !== null && m.occlusionImage !== m.metallicRoughnessImage).map(materialName);
  return split.length > 0 ? fail(first(split), limit, `${plural(split.length, 'material')} use separate occlusion and metallicRoughness images.`) : pass('packed or not used', limit);
}

function noDoubleSided(_rule: Rule, input: EvalInput): Outcome {
  const two = usedMaterials(input.facts).filter((m) => m.doubleSided).map(materialName);
  return two.length > 0 ? fail(first(two), 'none', `${plural(two.length, 'material')} double-sided.`) : pass('none', 'none');
}

function validatorErrors(_rule: Rule, input: EvalInput): Outcome {
  const v = input.validator;
  if (!v) return unknown('The glTF validator did not run.', '0 errors');
  if (v.numErrors > 0) return fail(plural(v.numErrors, 'error'), '0 errors');
  if (v.truncated) return unknown('The validator stopped early, so it may have missed errors.', '0 errors', plural(v.numErrors, 'error'));
  return pass(plural(0, 'error'), '0 errors');
}

function formatGlb(_rule: Rule, input: EvalInput): Outcome {
  return input.isGlb ? pass('GLB', 'GLB') : fail('not a GLB', 'GLB');
}

const EVALUATORS: Record<RuleId, (rule: Rule, input: EvalInput) => Outcome> = {
  'format-glb': formatGlb,
  'validator-errors': validatorErrors,
  'triangles-max': triangles,
  'texture-max-side': textureMaxSide,
  'texture-min-side': textureMinSide,
  'texture-square-pot': textureSquarePot,
  'texture-format': textureFormat,
  'required-pbr-maps': requiredPbrMaps,
  'no-animation-camera-light': noAnimationCameraLight,
  'extensions-allowed': extensionsAllowed,
  'resting-on-floor': restingOnFloor,
  'no-double-sided': noDoubleSided,
  'file-size-max': fileSize,
  'file-size-auto-optimize': fileSize,
  'file-size-recommended': fileSize,
  'one-uv-set': oneUvSet,
  'orm-packed': ormPacked,
  'real-world-scale': realWorldScale,
  'origin-at-base': restingOnFloor,
  'materials-max': materialsMax,
};

export function evaluateRule(rule: Rule, input: EvalInput): RuleResult {
  const o = EVALUATORS[rule.id](rule, input);
  return { ruleId: rule.id, kind: rule.kind, label: rule.label, status: o.status, value: o.value, limit: o.limit, ...(o.reason ? { reason: o.reason } : {}), source: rule.source };
}

export function verdictOf(results: readonly Pick<RuleResult, 'kind' | 'status'>[]): VerdictStatus {
  const has = (kind: RuleKind, status: RuleStatus) => results.some((r) => r.kind === kind && r.status === status);
  if (has('required', 'fail')) return 'not-accepted';
  if (has('required', 'unknown')) return 'cannot-tell';
  if (has('advisory', 'fail')) return 'accepted-with-warnings';
  return 'accepted';
}

export function evaluateProfile(profile: Profile, input: EvalInput): Verdict {
  const results = profile.rules.map((rule) => evaluateRule(rule, input));
  let rulesRead: string | null = null;
  for (const rule of profile.rules) if (rule.source !== 'tool-recommendation' && (rulesRead === null || rule.source.read > rulesRead)) rulesRead = rule.source.read;
  return { profile: profile.id, status: verdictOf(results), results, rulesRead };
}
