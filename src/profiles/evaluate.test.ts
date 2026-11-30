import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildDataUriImageGlb, buildLoungeChairGlb, buildOptimizeFixtureGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { measureGlb } from '../analysis/measure';
import type { Metrics, ValidatorSummary } from '../analysis/types';
import { runKhronosValidator } from '../analysis/validatorAdapter';
import { parseGlbContainer } from '../glb';
import { DEFAULT_BUDGETS } from '../settings';
import { PROFILES, profileById } from './data';
import { evaluateProfile, evaluateRule, verdictOf, type EvalInput } from './evaluate';
import { factsOf, type Facts } from './facts';
import type { Profile, Rule, RuleId } from './types';

// ---- Property 1 -------------------------------------------------------------------------------------------------------

describe('verdictOf', () => {
  const result = fc.record({ kind: fc.constantFrom<'required' | 'advisory'>('required', 'advisory'), status: fc.constantFrom<'pass' | 'fail' | 'unknown'>('pass', 'fail', 'unknown') });
  it('Property 1: Not accepted iff a required rule fails; Cannot tell only when no required fail and a required is unknown', () => {
    // **Validates: Requirements 3.1, 3.2**
    fc.assert(fc.property(fc.array(result, { maxLength: 12 }), (rs) => {
      const v = verdictOf(rs);
      const reqFail = rs.some((r) => r.kind === 'required' && r.status === 'fail');
      const reqUnknown = rs.some((r) => r.kind === 'required' && r.status === 'unknown');
      const advFail = rs.some((r) => r.kind === 'advisory' && r.status === 'fail');
      expect(v === 'not-accepted').toBe(reqFail);
      expect(v === 'cannot-tell').toBe(!reqFail && reqUnknown);
      expect(v === 'accepted-with-warnings').toBe(!reqFail && !reqUnknown && advFail);
      expect(v === 'accepted').toBe(!reqFail && !reqUnknown && !advFail);
    }));
  });
  it('advisory unknowns do not change the verdict', () => {
    expect(verdictOf([{ kind: 'advisory', status: 'unknown' }, { kind: 'required', status: 'pass' }])).toBe('accepted');
  });
});

// ---- crafted inputs ---------------------------------------------------------------------------------------------------

const metrics = (over: Partial<Metrics> = {}): Metrics => ({
  counts: { nodes: 1, reachableNodes: 1, meshes: 1, primitives: 1, materials: 1, materialsUsed: 1, textures: 1, images: 1, instancedNodes: 0 },
  triangles: { authored: 1000, rendered: 1000, byMode: {}, nonTrianglePrimitives: 0, complete: true },
  vertices: 500, bounds: null, textures: [], materials: [], estimatedTextureGpuBytes: null, encodedTextureBytes: null, ...over,
});
const validator = (over: Partial<ValidatorSummary> = {}): ValidatorSummary => ({
  version: '2', numErrors: 0, numWarnings: 0, numInfos: 0, numHints: 0, truncated: false, externalResourceRequestsRefused: 0, duplicatesSuppressed: [], info: {}, ...over,
});
const goodFacts = (): Facts => ({
  textures: [{ image: 0, width: 2048, height: 2048, square: true, powerOfTwo: true, smallestSide: 2048, mimeType: 'image/png', dataUri: false }],
  materials: [{ index: 0, name: 'Wood', hasBaseColorTexture: true, hasMetallicRoughnessTexture: true, doubleSided: false, used: true, occlusionImage: 0, metallicRoughnessImage: 0 }],
  animations: 0, cameras: 0, lights: 0, extensionsUsed: ['KHR_materials_sheen'], maxUvSets: 1,
  placement: { minY: 0, cx: 0, cz: 0, approximate: false, restsOnFloor: true, centred: true },
  longestSide: 1,
});
const base = (over: Partial<EvalInput> = {}): EvalInput => ({
  facts: goodFacts(), metrics: metrics(), validator: validator(), fileBytes: 1_000_000, isGlb: true, budgets: { ...DEFAULT_BUDGETS }, ...over,
});
const withFacts = (f: Partial<Facts>): EvalInput => base({ facts: { ...goodFacts(), ...f } });
const tex = (over: Partial<Facts['textures'][number]>): Facts['textures'] => [{ ...goodFacts().textures[0]!, ...over }];
const mat = (over: Partial<Facts['materials'][number]>): Facts['materials'] => [{ ...goodFacts().materials[0]!, ...over }];

const ruleOf = (profile: Profile['id'], id: RuleId): Rule => {
  const r = profileById(profile).rules.find((x) => x.id === id);
  if (!r) throw new Error(`${profile} has no ${id}`);
  return r;
};

interface Case { profile: Profile['id']; id: RuleId; pass: EvalInput; fail: EvalInput; unknown?: EvalInput }
const MB = 1_000_000;
const cases: Case[] = [
  { profile: 'amazon', id: 'validator-errors', pass: base(), fail: base({ validator: validator({ numErrors: 2 }) }), unknown: base({ validator: null }) },
  { profile: 'amazon', id: 'triangles-max', pass: base(), fail: base({ metrics: metrics({ triangles: { authored: 1, rendered: 212_400, byMode: {}, nonTrianglePrimitives: 0, complete: true } }) }), unknown: base({ metrics: null }) },
  { profile: 'amazon', id: 'texture-max-side', pass: base(), fail: withFacts({ textures: tex({ width: 4096, height: 8192, smallestSide: 4096 }) }), unknown: withFacts({ textures: tex({ width: null, height: null, square: null, powerOfTwo: null, smallestSide: null }) }) },
  { profile: 'amazon', id: 'texture-min-side', pass: base(), fail: withFacts({ textures: tex({ width: 1024, height: 1024, smallestSide: 1024 }) }), unknown: withFacts({ textures: tex({ smallestSide: null }) }) },
  { profile: 'amazon', id: 'texture-square-pot', pass: base(), fail: withFacts({ textures: tex({ width: 2048, height: 1024, square: false }) }), unknown: withFacts({ textures: tex({ square: null, powerOfTwo: null }) }) },
  { profile: 'amazon', id: 'texture-format', pass: base(), fail: withFacts({ textures: tex({ mimeType: 'image/webp' }) }), unknown: withFacts({ textures: tex({ mimeType: null }) }) },
  { profile: 'amazon', id: 'required-pbr-maps', pass: base(), fail: withFacts({ materials: mat({ hasMetallicRoughnessTexture: false }) }) },
  { profile: 'amazon', id: 'no-animation-camera-light', pass: base(), fail: withFacts({ cameras: 1 }) },
  { profile: 'amazon', id: 'extensions-allowed', pass: base(), fail: withFacts({ extensionsUsed: ['KHR_materials_unlit'] }), unknown: withFacts({ extensionsUsed: ['KHR_texture_transform'] }) },
  { profile: 'amazon', id: 'resting-on-floor', pass: base(), fail: withFacts({ placement: { minY: 0.5, cx: 0, cz: 0, approximate: false, restsOnFloor: false, centred: true } }), unknown: withFacts({ placement: null }) },
  { profile: 'amazon', id: 'no-double-sided', pass: base(), fail: withFacts({ materials: mat({ doubleSided: true }) }) },
  { profile: 'amazon', id: 'file-size-max', pass: base({ budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: 5 } }), fail: base({ fileBytes: 6 * 1_048_576, budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: 5 } }) },
  { profile: 'amazon', id: 'materials-max', pass: base(), fail: base({ metrics: metrics({ counts: { ...metrics().counts, materials: 6 } }) }), unknown: base({ metrics: null }) },
  { profile: 'shopify', id: 'format-glb', pass: base(), fail: base({ isGlb: false }) },
  { profile: 'shopify', id: 'file-size-max', pass: base({ fileBytes: 499 * MB }), fail: base({ fileBytes: 501 * MB }) },
  { profile: 'shopify', id: 'file-size-auto-optimize', pass: base({ fileBytes: 15 * MB }), fail: base({ fileBytes: 15 * MB + 1 }) },
  { profile: 'shopify', id: 'file-size-recommended', pass: base({ fileBytes: 4 * MB }), fail: base({ fileBytes: 5 * MB }) },
  { profile: 'shopify', id: 'texture-max-side', pass: base(), fail: withFacts({ textures: tex({ width: 4096, height: 2048, smallestSide: 2048 }) }) },
  { profile: 'shopify', id: 'one-uv-set', pass: base(), fail: withFacts({ maxUvSets: 2 }) },
  {
    profile: 'shopify', id: 'orm-packed', pass: base(),
    fail: withFacts({ materials: mat({ occlusionImage: 1, metallicRoughnessImage: 2 }) }),
    unknown: withFacts({ materials: [{ index: 0, name: null, hasBaseColorTexture: true, hasMetallicRoughnessTexture: true, doubleSided: false }] }),
  },
  { profile: 'shopify', id: 'real-world-scale', pass: base(), fail: withFacts({ longestSide: 1000 }), unknown: withFacts({ longestSide: null }) },
  { profile: 'shopify', id: 'origin-at-base', pass: base(), fail: withFacts({ placement: { minY: 0, cx: 2, cz: 0, approximate: false, restsOnFloor: true, centred: false } }), unknown: withFacts({ placement: { minY: 0, cx: 0, cz: 0, approximate: true, restsOnFloor: null, centred: null } }) },
  { profile: 'shopify', id: 'triangles-max', pass: base(), fail: base({ metrics: metrics({ triangles: { authored: 1, rendered: 100_001, byMode: {}, nonTrianglePrimitives: 0, complete: true } }) }), unknown: base({ metrics: metrics({ triangles: { authored: 1, rendered: 10, byMode: {}, nonTrianglePrimitives: 0, complete: false } }) }) },
  { profile: 'custom', id: 'texture-max-side', pass: base(), fail: base({ budgets: { ...DEFAULT_BUDGETS, maxTextureDimension: 1024 } }) },
];

describe('each rule against crafted input', () => {
  for (const c of cases) {
    const rule = ruleOf(c.profile, c.id);
    it(`${c.profile} ${c.id}: passes`, () => { expect(evaluateRule(rule, c.pass).status).toBe('pass'); });
    it(`${c.profile} ${c.id}: fails`, () => {
      const r = evaluateRule(rule, c.fail);
      expect(r.status).toBe('fail');
      expect(r.value).toBeTruthy();
    });
    if (c.unknown) it(`${c.profile} ${c.id}: unknown when an input is missing`, () => { expect(evaluateRule(rule, c.unknown!).status).toBe('unknown'); });
  }

  it('covers every rule id used by a profile', () => {
    const covered = new Set(cases.map((c) => c.id));
    for (const p of PROFILES) for (const r of p.rules) expect(covered.has(r.id), `${p.id}/${r.id}`).toBe(true);
  });

  it('formats values for people', () => {
    const tri = evaluateRule(ruleOf('amazon', 'triangles-max'), cases[1]!.fail);
    expect(tri.value).toBe('212,400 triangles');
    expect(tri.limit).toBe('200,000 triangles');
    const t = evaluateRule(ruleOf('amazon', 'texture-max-side'), cases[2]!.fail);
    expect(t.value).toBe('4096 \u00d7 8192 px (image 0)');
    expect(evaluateRule(ruleOf('amazon', 'file-size-max'), base({ fileBytes: 6_500_000 })).value).toBe('6.20 MiB');
  });

  it('a texture failure wins over an unknown one; an unknown one alone cannot pass', () => {
    const textures = [...tex({ width: 4096, height: 4096, smallestSide: 4096 }), { ...goodFacts().textures[0]!, image: 1, width: null, height: null, smallestSide: null }];
    expect(evaluateRule(ruleOf('amazon', 'texture-max-side'), withFacts({ textures })).status).toBe('unknown');
    textures[0]!.width = 8192;
    expect(evaluateRule(ruleOf('amazon', 'texture-max-side'), withFacts({ textures })).status).toBe('fail');
  });

  it('a truncated validator without errors cannot tell; with errors it fails', () => {
    const rule = ruleOf('web-ar', 'validator-errors');
    expect(evaluateRule(rule, base({ validator: validator({ truncated: true }) })).status).toBe('unknown');
    expect(evaluateRule(rule, base({ validator: validator({ truncated: true, numErrors: 1 }) })).status).toBe('fail');
  });

  it('extensions: the note explains the unsure ones; a real extra extension fails even beside them', () => {
    const rule = ruleOf('amazon', 'extensions-allowed');
    expect(evaluateRule(rule, withFacts({ extensionsUsed: ['KHR_materials_variants'] })).reason).toBe(rule.note);
    const r = evaluateRule(rule, withFacts({ extensionsUsed: ['KHR_texture_transform', 'EXT_foo'] }));
    expect(r.status).toBe('fail');
    expect(r.value).toBe('EXT_foo');
  });

  it('a material nothing uses is ignored by the PBR rule', () => {
    expect(evaluateRule(ruleOf('amazon', 'required-pbr-maps'), withFacts({ materials: mat({ hasBaseColorTexture: false, used: false }) })).status).toBe('pass');
  });

  it('Custom and tool-recommended rules follow the live budgets; published rules keep their own limit', () => {
    const input = base({ budgets: { ...DEFAULT_BUDGETS, maxTriangles: 500 } });
    expect(evaluateRule(ruleOf('custom', 'triangles-max'), input).status).toBe('fail');
    expect(evaluateRule(ruleOf('amazon', 'triangles-max'), input).status).toBe('pass');
    expect(evaluateRule(ruleOf('web-ar', 'triangles-max'), input).status).toBe('fail');
  });
});

// ---- bundled samples --------------------------------------------------------------------------------------------------

async function sample(glb: Uint8Array): Promise<EvalInput> {
  const bytes = toArrayBuffer(glb) as ArrayBuffer;
  const parsed = parseGlbContainer(bytes);
  if (!parsed.ok) throw new Error(parsed.errors.join(';'));
  const m = await measureGlb(bytes, { validate: runKhronosValidator });
  return { facts: factsOf(parsed.container.json, m.metrics), metrics: m.metrics, validator: m.validator, fileBytes: glb.byteLength, isGlb: true, budgets: { ...DEFAULT_BUDGETS } };
}

describe('bundled samples against each profile (verdict status pinned)', () => {
  const expected: Array<[string, () => Uint8Array, Record<Profile['id'], string>]> = [
    // Amazon: textures under 2048 px, no metallicRoughness map and a model not resting on Y=0 fail required or advisory rules.
    ['lounge chair', buildLoungeChairGlb, { custom: 'accepted', amazon: 'not-accepted', shopify: 'accepted-with-warnings', 'web-ar': 'accepted' }],
    ['optimize fixture', buildOptimizeFixtureGlb, { custom: 'accepted', amazon: 'not-accepted', shopify: 'accepted-with-warnings', 'web-ar': 'accepted' }],
    ['data: URI image', buildDataUriImageGlb, { custom: 'accepted', amazon: 'not-accepted', shopify: 'accepted-with-warnings', 'web-ar': 'accepted' }],
  ];
  for (const [name, build, statuses] of expected) {
    it(name, async () => {
      const input = await sample(build());
      for (const p of PROFILES) expect(evaluateProfile(p, input).status, name + ' / ' + p.id).toBe(statuses[p.id]);
    });
  }

  it('the data: URI sample fails Amazon\u2019s texture-format rule and the others do not', async () => {
    const input = await sample(buildDataUriImageGlb());
    const amazon = evaluateProfile(profileById('amazon'), input);
    expect(amazon.results.find((r) => r.ruleId === 'texture-format')?.status).toBe('fail');
    const lounge = evaluateProfile(profileById('amazon'), await sample(buildLoungeChairGlb()));
    expect(lounge.results.find((r) => r.ruleId === 'texture-format')?.status).toBe('pass');
    expect(lounge.results.find((r) => r.ruleId === 'extensions-allowed')?.status).toBe('unknown');
  });

  it('rulesRead is the latest published read date, null for a tool-only profile', async () => {
    const input = await sample(buildLoungeChairGlb());
    expect(evaluateProfile(profileById('shopify'), input).rulesRead).toBe('2026-11-19');
    expect(evaluateProfile(profileById('amazon'), input).rulesRead).toBe('2026-09-18');
    expect(evaluateProfile(profileById('web-ar'), input).rulesRead).toBeNull();
  });
});