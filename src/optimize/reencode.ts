// Pure decision logic for re-encoding textures into a smaller format (no DOM, no canvas).
// Which roles an image plays, how far a decoded candidate may differ from the decoded source, and which candidate wins.
import type { ImageType } from '../profiles/types';

export type Role = 'color' | 'normal' | 'orm';
export type AlphaMode = 'OPAQUE' | 'MASK' | 'BLEND';
export interface AlphaUse { mode: AlphaMode; cutoff: number }

export interface RGBA { width: number; height: number; data: Uint8ClampedArray | Uint8Array }

export interface Result {
  ok: boolean;
  meanError: number;
  p99Error: number;
  meanAngleDeg?: number;
  p99AngleDeg?: number;
  maskAgreement?: number;
  reason?: string;
}

export const TOLERANCES = {
  color: { mean: 3, p99: 24 },
  orm: { mean: 2, p99: 16 },
  normal: { meanDeg: 1, p99Deg: 4 },
  maskAgreement: 0.999,
  blendMean: 2,
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------------------------------

type Json = Record<string, any>;

const EXT_SLOT_ROLES: Record<string, Role> = {
  clearcoatTexture: 'orm',
  clearcoatRoughnessTexture: 'orm',
  clearcoatNormalTexture: 'normal',
  sheenColorTexture: 'color',
  sheenRoughnessTexture: 'orm',
  transmissionTexture: 'orm',
  thicknessTexture: 'orm',
  specularTexture: 'orm',
  specularColorTexture: 'color',
};

function textureSource(tex: Json | undefined): number | undefined {
  if (!tex || typeof tex !== 'object') return undefined;
  if (Number.isInteger(tex.source)) return tex.source;
  const ext = tex.extensions;
  if (ext && typeof ext === 'object') {
    for (const key of ['EXT_texture_webp', 'KHR_texture_basisu', 'MSFT_texture_dds']) {
      const s = ext[key]?.source;
      if (Number.isInteger(s)) return s;
    }
  }
  return undefined;
}

interface Slot { role: Role; alpha?: AlphaUse; imageIndex: number | undefined }

function* slotsOf(json: Json): Generator<Slot> {
  const textures: Json[] = Array.isArray(json?.textures) ? json.textures : [];
  const src = (info: Json | undefined) => (info && Number.isInteger(info.index) ? textureSource(textures[info.index]) : undefined);
  const materials: Json[] = Array.isArray(json?.materials) ? json.materials : [];
  for (const m of materials) {
    if (!m || typeof m !== 'object') continue;
    const pbr = m.pbrMetallicRoughness ?? {};
    const mode: AlphaMode = m.alphaMode === 'MASK' || m.alphaMode === 'BLEND' ? m.alphaMode : 'OPAQUE';
    const cutoff = typeof m.alphaCutoff === 'number' ? m.alphaCutoff : 0.5;
    yield { role: 'color', alpha: { mode, cutoff }, imageIndex: src(pbr.baseColorTexture) };
    yield { role: 'color', imageIndex: src(m.emissiveTexture) };
    yield { role: 'normal', imageIndex: src(m.normalTexture) };
    yield { role: 'orm', imageIndex: src(m.occlusionTexture) };
    yield { role: 'orm', imageIndex: src(pbr.metallicRoughnessTexture) };
    const exts = m.extensions;
    if (exts && typeof exts === 'object') {
      for (const ext of Object.values(exts) as Json[]) {
        if (!ext || typeof ext !== 'object') continue;
        for (const [key, value] of Object.entries(ext)) {
          if (!/Texture$/.test(key) || !value || typeof value !== 'object') continue;
          const known = EXT_SLOT_ROLES[key];
          const role: Role = known ?? (/normal/i.test(key) ? 'normal' : /color/i.test(key) ? 'color' : 'orm');
          // KHR_materials_specular keeps its strength in the alpha channel, so alpha must survive.
          const alpha: AlphaUse | undefined = key === 'specularTexture' ? { mode: 'BLEND', cutoff: 0.5 } : undefined;
          yield { role, alpha, imageIndex: src(value as Json) };
        }
      }
    }
  }
}

/** Roles of every material slot that reads this image. Empty when no material uses it. */
export function rolesOf(json: unknown, imageIndex: number): Set<Role> {
  const roles = new Set<Role>();
  for (const s of slotsOf(json as Json)) if (s.imageIndex === imageIndex) roles.add(s.role);
  return roles;
}

/** Alpha uses of this image: the alpha mode of each material that uses it as base colour (plus specular strength). */
export function alphaUsesOf(json: unknown, imageIndex: number): AlphaUse[] {
  const out: AlphaUse[] = [];
  for (const s of slotsOf(json as Json)) if (s.imageIndex === imageIndex && s.alpha) out.push(s.alpha);
  return out;
}

export function alphaUnused(rgba: RGBA | Uint8ClampedArray | Uint8Array): boolean {
  const d = rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray ? rgba : rgba.data;
  for (let i = 3; i < d.length; i += 4) if (d[i] !== 255) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// Measuring
// ---------------------------------------------------------------------------------------------------------------------

const ANGLE_BIN = 0.05;
const ANGLE_BINS = Math.round(180 / ANGLE_BIN) + 1;

function percentile(hist: ArrayLike<number>, n: number, p: number): number {
  const target = Math.ceil(n * p);
  let acc = 0;
  for (let v = 0; v < hist.length; v++) {
    acc += hist[v]!;
    if (acc >= target) return v;
  }
  return hist.length - 1;
}

interface Channel { mean: number; p99: number }

function channelErrors(a: ArrayLike<number>, b: ArrayLike<number>, channels: readonly number[], n: number): Channel[] {
  return channels.map((c) => {
    const hist = new Uint32Array(256);
    let sum = 0;
    for (let i = c; i < n * 4; i += 4) {
      const e = Math.abs(a[i]! - b[i]!);
      hist[e]!++;
      sum += e;
    }
    return { mean: n ? sum / n : 0, p99: percentile(hist, n, 0.99) };
  });
}

function unit(r: number, g: number, b: number, out: Float64Array): boolean {
  const x = (r / 255) * 2 - 1, y = (g / 255) * 2 - 1, z = (b / 255) * 2 - 1;
  const len = Math.hypot(x, y, z);
  if (len === 0) return false;
  out[0] = x / len; out[1] = y / len; out[2] = z / len;
  return true;
}

function normalAngles(a: ArrayLike<number>, b: ArrayLike<number>, n: number): { mean: number; p99: number } {
  const hist = new Uint32Array(ANGLE_BINS);
  const u = new Float64Array(3), v = new Float64Array(3);
  let sum = 0;
  for (let i = 0; i < n * 4; i += 4) {
    let deg: number;
    if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2]) deg = 0;
    else {
      const okA = unit(a[i]!, a[i + 1]!, a[i + 2]!, u);
      const okB = unit(b[i]!, b[i + 1]!, b[i + 2]!, v);
      if (!okA || !okB) deg = okA === okB ? 0 : 90;
      else deg = (Math.acos(Math.max(-1, Math.min(1, u[0]! * v[0]! + u[1]! * v[1]! + u[2]! * v[2]!))) * 180) / Math.PI;
    }
    sum += deg;
    // Upper bin edge, so the reported percentile is never optimistic; exact zero stays zero.
    hist[Math.min(ANGLE_BINS - 1, Math.ceil(deg / ANGLE_BIN - 1e-9))]!++;
  }
  return { mean: n ? sum / n : 0, p99: percentile(hist, n, 0.99) * ANGLE_BIN };
}

function fail(partial: Omit<Result, 'ok'>, reason: string): Result {
  return { ...partial, ok: false, reason };
}

/** Compare a decoded candidate with the decoded source against the tolerance of every role (and alpha use). */
export function measure(
  source: RGBA,
  candidate: RGBA,
  role: Role | ReadonlySet<Role> | readonly Role[],
  alpha: AlphaUse | readonly AlphaUse[] = [],
): Result {
  const roles = new Set<Role>(typeof role === 'string' ? [role] : role);
  if (roles.size === 0) roles.add('color');
  const alphas: readonly AlphaUse[] = Array.isArray(alpha) ? alpha : [alpha as AlphaUse];
  const base = { meanError: 0, p99Error: 0 } as { meanError: number; p99Error: number; meanAngleDeg?: number; p99AngleDeg?: number; maskAgreement?: number };

  if (source.width !== candidate.width || source.height !== candidate.height) return fail(base, 'The re-encoded image has different dimensions.');
  const n = source.width * source.height;
  if (source.data.length < n * 4 || candidate.data.length < n * 4) return fail(base, 'Pixel data does not match the stated size.');
  const a = source.data, b = candidate.data;
  const reasons: string[] = [];

  const rgbRoles = [...roles].filter((r) => r !== 'normal');
  if (rgbRoles.length) {
    const ch = channelErrors(a, b, [0, 1, 2], n);
    base.meanError = Math.max(...ch.map((c) => c.mean));
    base.p99Error = Math.max(...ch.map((c) => c.p99));
    // The strictest of the roles in play decides.
    const tol = rgbRoles.includes('orm') ? TOLERANCES.orm : TOLERANCES.color;
    if (base.meanError > tol.mean) reasons.push(`mean error ${base.meanError.toFixed(2)} is above ${tol.mean}`);
    if (base.p99Error > tol.p99) reasons.push(`99th percentile error ${base.p99Error} is above ${tol.p99}`);
  }
  if (roles.has('normal')) {
    const ang = normalAngles(a, b, n);
    base.meanAngleDeg = ang.mean;
    base.p99AngleDeg = ang.p99;
    if (ang.mean > TOLERANCES.normal.meanDeg) reasons.push(`mean normal angle ${ang.mean.toFixed(2)}° is above ${TOLERANCES.normal.meanDeg}°`);
    if (ang.p99 > TOLERANCES.normal.p99Deg) reasons.push(`99th percentile normal angle ${ang.p99.toFixed(2)}° is above ${TOLERANCES.normal.p99Deg}°`);
    if (!rgbRoles.length) {
      // Keep the per-channel figures informative for normal-only images.
      const ch = channelErrors(a, b, [0, 1, 2], n);
      base.meanError = Math.max(...ch.map((c) => c.mean));
      base.p99Error = Math.max(...ch.map((c) => c.p99));
    }
  }

  for (const use of alphas) {
    if (use.mode === 'MASK') {
      const threshold = use.cutoff * 255;
      let same = 0;
      for (let i = 3; i < n * 4; i += 4) if ((a[i]! >= threshold) === (b[i]! >= threshold)) same++;
      const agreement = n ? same / n : 1;
      base.maskAgreement = Math.min(base.maskAgreement ?? 1, agreement);
      if (agreement < TOLERANCES.maskAgreement) reasons.push(`alpha cut-out changed on ${((1 - agreement) * 100).toFixed(2)}% of pixels`);
    } else if (use.mode === 'BLEND') {
      const e = channelErrors(a, b, [3], n)[0]!;
      if (e.mean > TOLERANCES.blendMean) reasons.push(`alpha mean error ${e.mean.toFixed(2)} is above ${TOLERANCES.blendMean}`);
    }
  }

  return reasons.length ? fail(base, reasons.join('; ')) : { ...base, ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------------------------------------------------

export interface CandidateSpec { mimeType: ImageType; quality: number | 'lossless' }
export interface Candidate { mimeType: string; bytes: number; measured: Result }

const QUALITIES = [0.92, 0.85, 0.78, 0.7] as const;

export function candidatePlan(allowed: readonly ImageType[], alphaIsUnused: boolean): CandidateSpec[] {
  const plan: CandidateSpec[] = [];
  if (alphaIsUnused && allowed.includes('image/jpeg')) for (const quality of QUALITIES) plan.push({ mimeType: 'image/jpeg', quality });
  if (allowed.includes('image/webp')) {
    for (const quality of QUALITIES) plan.push({ mimeType: 'image/webp', quality });
    plan.push({ mimeType: 'image/webp', quality: 'lossless' });
  }
  return plan;
}

export type Choice<C extends Candidate = Candidate> = { chosen: C; reason?: undefined } | { chosen: null; reason: string };

export function chooseCandidate<C extends Candidate>(currentBytes: number, candidates: readonly C[]): Choice<C> {
  let best: C | null = null;
  let bestFailure: C | null = null;
  for (const c of candidates) {
    if (!(c.bytes < currentBytes)) continue;
    if (c.measured.ok) {
      if (!best || c.bytes < best.bytes) best = c;
    } else if (!bestFailure || c.bytes < bestFailure.bytes) bestFailure = c;
  }
  if (best) return { chosen: best };
  if (bestFailure) return { chosen: null, reason: `no smaller encoding within tolerance (best smaller try, ${bestFailure.mimeType}: ${bestFailure.measured.reason ?? 'outside tolerance'})` };
  return { chosen: null, reason: 'no smaller encoding within tolerance' };
}
