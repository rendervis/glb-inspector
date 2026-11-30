// Re-encoding through the session on the lounge chair, with the REAL transform engine and a REAL codec (sharp) in process.
// Only the browser canvas is replaced by sharp; the encode decisions, the transform, the validator and the semantic comparison are the real ones.
// **Validates: Requirements 6.4**
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { resolveBuffers } from '../analysis/accessors';
import { imageBytes } from '../analysis/images';
import { readSourceModel } from '../analysis/source';
import { parseGlbContainer } from '../glb';
import { profileById } from '../profiles/data';
import type { ProfileId } from '../profiles/types';
import { DEFAULT_BUDGETS } from '../settings';
import { validatorErrors, jsonOf } from './transform/testKit';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest } from './protocol';
import { describeImageOutcome } from './reduce';
import { preservationProof } from './reduce';
import { encodeImage } from './resizeCore';
import { planRun } from './runPlan';
import { compareBuffers, type ExpectedChanges, type SemanticReport } from './semantics';
import { OptimizeSession, type OptimizeStartInput } from './session';
import { FakePort, fakeTimers, flush, sharpCodec } from './testKit';
import { listTextureRows } from './textureUsage';
import { optimizeGlb, scanGlb } from './transform';

interface V { errors: number; semantics: SemanticReport; size: number }
const MiB = 1024 * 1024;

function inputFor(bytes: Uint8Array): OptimizeStartInput & { json: unknown } {
  const buffer = toArrayBuffer(bytes) as ArrayBuffer;
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) throw new Error('bad glb');
  const { json, binChunk } = parsed.container;
  const buffers = resolveBuffers(json, binChunk ? new Uint8Array(buffer, binChunk.offset, binChunk.length) : null);
  const images = readSourceModel(json).images;
  const bytesOf = (i: number) => (images[i] ? imageBytes(json, buffers, images[i]!) : null);
  return { fileName: 'chair.glb', bytes: buffer, dedup: true, prune: true, rows: listTextureRows(json, bytesOf), perTexture: new Map(), imageBytes: bytesOf, estimates: { decodedTextureBytes: 20 * MiB, vertices: 5000, indices: 20000 }, json };
}

/** Real scan and transform; encode requests are answered by encodeImage with the sharp codec. */
function realRunner() {
  const encodeRequests: number[] = [];
  const runner: OptimizeRunner = {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      const post = port.post.bind(port);
      port.post = (m) => {
        post(m);
        void (async () => {
          await Promise.resolve();
          if (m.type === 'scan') { const s = scanGlb(new Uint8Array(m.bytes)); port.emit(s.ok ? { type: 'scan-ok' } : { type: 'scan-refused', error: s.error }); return; }
          const resizedImages = new Map(m.resized.map((r) => [r.index, { bytes: new Uint8Array(r.bytes), mimeType: r.mimeType, width: r.width, height: r.height, fromBytes: r.fromBytes }] as const));
          const r = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, resizedImages });
          if (!r.ok) port.emit({ type: 'failed', error: r.error });
          else port.emit({ type: 'transformed', bytes: r.output.slice().buffer, report: r.report });
        })();
      };
      return port;
    },
    resizeWorker: () => {
      const port = new FakePort<ResizeRequest, ResizeReply>();
      const post = port.post.bind(port);
      port.post = (m) => {
        post(m);
        if (m.type !== 'encode') return;
        encodeRequests.push(m.job.imageIndex);
        void (async () => {
          const j = m.job;
          const out = await encodeImage(sharpCodec, { ...j, bytes: new Uint8Array(j.bytes) }, { onDecoded: (width, height) => port.emit({ type: 'decoded', id: m.id, width, height }) });
          if (out.kind === 'unchanged') port.emit({ type: 'encode-result', id: m.id, imageIndex: j.imageIndex, kind: 'unchanged', reason: out.reason });
          else port.emit({ type: 'encode-result', id: m.id, imageIndex: j.imageIndex, kind: 'encoded', bytes: out.bytes.slice().buffer, mimeType: out.mimeType, width: out.width, height: out.height, measured: out.measured, fromBytes: out.fromBytes, fromMime: out.fromMime });
        })();
      };
      return port;
    },
  };
  return { runner, encodeRequests };
}

function makeSession(runner: OptimizeRunner, original: ArrayBuffer) {
  const clock = fakeTimers();
  const session = new OptimizeSession<V>({
    runner, timers: clock.timers, limits: { runDeadlineMs: 120_000, taskDeadlineMs: 60_000 },
    verify: async (output, _report, _signal, expected: ExpectedChanges) => {
      const out = output.slice().buffer as ArrayBuffer;
      return { errors: await validatorErrors(output), semantics: compareBuffers(original, out, expected), size: output.byteLength };
    },
    exportAllowed: (v) => v.errors === 0 && v.semantics.allPreserved,
  });
  return session;
}
const settle = async (s: OptimizeSession<V>) => { for (let i = 0; i < 6000 && s.getState().status === 'running'; i++) await flush(); };

const lounge = new Uint8Array(buildLoungeChairGlb());
const plan = (profile: ProfileId, over: { fileSizeMiB?: number } = {}) => {
  const input = inputFor(lounge);
  const p = planRun({
    budgets: { ...DEFAULT_BUDGETS, fileSizeMiB: over.fileSizeMiB ?? 50, maxTextureDimension: 8192 }, profile: profileById(profile), rows: input.rows, originalBytes: input.bytes.byteLength,
    renderedTriangles: 1000, cleanup: { dedup: true, prune: true }, floor: 'keep', overrides: new Map(), resizeAvailable: true, encode: true,
  });
  return { input, p };
};

async function run(profile: ProfileId, over: { fileSizeMiB?: number } = {}) {
  const { input, p } = plan(profile, over);
  const r = realRunner();
  const session = makeSession(r.runner, input.bytes);
  const allowed = profileById(profile).allowedImageTypes;
  const started = session.start({ ...input, encode: { json: input.json, allowed }, plan: { targetBytes: p.targetBytes, candidates: p.attempts, floor: p.floor, originalMeetsAll: p.originalMeetsAll } });
  expect(started.started).toBe(true);
  await settle(session);
  return { session, p, r, input };
}

describe('encode through the session (lounge chair, real engine, sharp codec)', () => {
  it('the planner still plans the encode attempt when the original meets every budget', () => {
    const { p } = plan('web-ar');
    expect(p.originalMeetsAll).toBe(true);
    expect(p.attempts).toHaveLength(1);
    expect(p.attempts[0]!.steps.encode).toBe(true);
    expect(p.attempts[0]!.perTexture.size).toBe(0);
    expect(p.attempts[0]!.label).toBe('Cleanup + JPEG/WebP');
  });

  it('Web and mobile AR: the copy is smaller than cleanup alone, validator-clean, every check preserved, with per-texture results', async () => {
    const cleanup = await optimizeGlb(lounge, { dedup: true, prune: true });
    if (!cleanup.ok) throw new Error('cleanup refused');
    const { session, input } = await run('web-ar');
    const st = session.getState();
    expect(st.status).toBe('done');
    if (st.status !== 'done') return;
    const { result } = st;
    expect(result.output.byteLength).toBeLessThan(cleanup.output.byteLength);
    expect(result.verification.errors).toBe(0);
    expect(await validatorErrors(result.output)).toBe(0);
    expect(result.verification.semantics.allPreserved).toBe(true);
    const proof = preservationProof({ semantics: result.verification.semantics, newErrorIds: [], validatorComparable: true, originalHasVariants: false });
    expect(proof.every((p) => p.status === 'preserved' || p.status === 'not-applicable')).toBe(true);
    // Every texture image has an outcome with its formats; encoded ones carry the measured error.
    expect(result.images.length).toBe(new Set(input.rows.map((r) => r.imageIndex)).size);
    const encoded = result.images.filter((i) => i.status === 'resized');
    expect(encoded.length).toBeGreaterThan(0);
    for (const i of encoded) {
      expect(i.toBytes!).toBeLessThan(i.fromBytes);
      expect(i.measured?.ok).toBe(true);
      expect(describeImageOutcome(i)).toMatch(/^(PNG|JPEG|WebP) [\d.]+ (B|KiB|MiB) \u2192 (PNG|JPEG|WebP) [\d.]+ (B|KiB|MiB), mean error [\d.]+$/);
    }
    expect(encoded.some((i) => i.toMime !== i.fromMime)).toBe(true);
    for (const i of result.images.filter((x) => x.status === 'unchanged')) expect(i.reason).toMatch(/\w{4}/);
  });

  it('Amazon: no WebP appears in the copy', async () => {
    const { session } = await run('amazon');
    const st = session.getState();
    expect(st.status).toBe('done');
    if (st.status !== 'done') return;
    const json = jsonOf(st.result.output) as { images: Array<{ mimeType?: string }>; extensionsUsed?: string[]; extensionsRequired?: string[] };
    expect(json.images.some((i) => i.mimeType === 'image/webp')).toBe(false);
    expect(json.extensionsUsed ?? []).not.toContain('EXT_texture_webp');
    expect(json.extensionsRequired ?? []).not.toContain('EXT_texture_webp');
    expect(st.result.images.every((i) => i.toMime !== 'image/webp')).toBe(true);
    expect(st.result.verification.errors).toBe(0);
  });

  it('an identical encode input is reused across attempts, not encoded again', async () => {
    // A target no copy can meet, so every planned attempt runs; both attempts have the same (image, no cap) inputs.
    const { input } = plan('web-ar');
    const attempt = { label: 'Cleanup + JPEG/WebP', maxSide: null, perTexture: new Map<number, number>(), steps: { encode: true } };
    const r = realRunner();
    const session = makeSession(r.runner, input.bytes);
    session.start({ ...input, encode: { json: input.json, allowed: profileById('web-ar').allowedImageTypes }, plan: { targetBytes: 1, candidates: [attempt, { ...attempt, label: 'again' }], floor: 'keep', originalMeetsAll: false } });
    await settle(session);
    const st = session.getState();
    expect(st.status).toBe('done');
    const images = new Set(input.rows.map((x) => x.imageIndex)).size;
    expect(r.encodeRequests).toHaveLength(images);
    if (st.status === 'done') expect(st.result.budget!.attempts).toHaveLength(2);
  });
});
