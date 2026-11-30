// Shared helpers for optimize tests: fixture rows, a fake worker runner, fake timers.
import sharp from 'sharp';
import { buildOptimizeFixtureGlb } from '../../scripts/fixtures.mjs';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { resolveBuffers } from '../analysis/accessors';
import { imageBytes } from '../analysis/images';
import { parseGlbContainer } from '../glb';
import type { Timers } from '../safety/abortable';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest, WorkerPort } from './protocol';
import type { PixelCodec } from './resizeCore';
import { OptimizeSession, type OptimizeStartInput } from './session';
import { listTextureRows } from './textureUsage';
import type { TransformReport } from './transform/types';

export function fixtureInput(over: Partial<OptimizeStartInput> = {}): OptimizeStartInput {
  const bytes = toArrayBuffer(buildOptimizeFixtureGlb());
  const parsed = parseGlbContainer(bytes);
  if (!parsed.ok) throw new Error('bad fixture');
  const { json, binChunk } = parsed.container;
  const buffers = resolveBuffers(json, binChunk ? new Uint8Array(bytes, binChunk.offset, binChunk.length) : null);
  const images = json.images as Array<{ bufferView: number }>;
  const bytesOf = (i: number) => imageBytes(json, buffers, { index: i, name: null, mimeType: null, bufferView: images[i]!.bufferView, uri: null });
  return {
    fileName: 'table.glb', bytes, dedup: true, prune: true, rows: listTextureRows(json, bytesOf), perTexture: new Map(), imageBytes: bytesOf,
    estimates: { decodedTextureBytes: 100_000, vertices: 500, indices: 1500 }, ...over,
  };
}

export class FakePort<Req, Rep> implements WorkerPort<Req, Rep> {
  posted: Req[] = [];
  terminated = false;
  private replyCb: ((r: Rep) => void) | null = null;
  private failCb: ((m: string) => void) | null = null;
  post(message: Req): void { if (this.terminated) throw new Error('post after terminate'); this.posted.push(message); }
  onReply(cb: (r: Rep) => void): void { this.replyCb = cb; }
  onFail(cb: (m: string) => void): void { this.failCb = cb; }
  terminate(): void { this.terminated = true; }
  /** A message from the worker. Ignored after terminate, like a real worker. */
  emit(reply: Rep): void { if (!this.terminated) this.replyCb?.(reply); }
  fail(message: string): void { if (!this.terminated) this.failCb?.(message); }
}

export const STUB_REPORT: TransformReport = {
  applied: ['dedup'], inputBytes: 2, outputBytes: 1,
  before: { nodes: 0, meshes: 0, primitives: 0, materials: 0, textures: 0, accessors: 0, animations: 0 },
  after: { nodes: 0, meshes: 0, primitives: 0, materials: 0, textures: 0, accessors: 0, animations: 0 },
  resizedImages: [], compression: null, quantization: null, library: { name: '@gltf-transform', version: '4.5.1' },
};

/** A runner that records every worker, and optionally answers automatically (asynchronously, like a real worker). */
export function fakeRunner(opts: { auto?: boolean; resizeOutcome?: 'result' | 'unchanged' } = {}) {
  const transforms: Array<FakePort<TransformRequest, TransformReply>> = [];
  const resizes: Array<FakePort<ResizeRequest, ResizeReply>> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let maxPerPort = 0;
  const runner: OptimizeRunner = {
    transformWorker: () => {
      const port = new FakePort<TransformRequest, TransformReply>();
      if (opts.auto) {
        const post = port.post.bind(port);
        port.post = (m) => {
          post(m);
          queueMicrotask(() => {
            if (m.type === 'scan') port.emit({ type: 'scan-ok' });
            else if (m.type === 'transform') port.emit({ type: 'transformed', bytes: m.bytes.slice(0), report: STUB_REPORT });
          });
        };
      }
      transforms.push(port);
      return port;
    },
    resizeWorker: () => {
      const port = new FakePort<ResizeRequest, ResizeReply>();
      let busy = 0;
      if (opts.auto) {
        const post = port.post.bind(port);
        port.post = (m) => {
          post(m);
          if (m.type !== 'resize') return;
          busy++; maxPerPort = Math.max(maxPerPort, busy);
          inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
          queueMicrotask(() => queueMicrotask(() => {
            port.emit({ type: 'decoded', id: m.id, width: m.declared.width, height: m.declared.height });
            // the task is over for this worker BEFORE its final reply is delivered (delivery starts the next task)
            busy--; inFlight--;
            if (opts.resizeOutcome === 'unchanged') port.emit({ type: 'unchanged', id: m.id, imageIndex: m.imageIndex, reason: 'kept' });
            else {
              const out = new Uint8Array(10).buffer;
              port.emit({ type: 'result', id: m.id, imageIndex: m.imageIndex, bytes: out, mimeType: m.mimeType, width: Math.max(1, m.declared.width >> 1), height: Math.max(1, m.declared.height >> 1), fromBytes: m.bytes.byteLength, toBytes: 10 });
            }
          }));
        };
      }
      resizes.push(port);
      return port;
    },
  };
  return { runner, transforms, resizes, stats: () => ({ maxInFlight, maxPerPort }) };
}

export function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  const timers: Timers = { set: (fn, ms) => { pending.set(next, { fn, ms }); return next++; }, clear: (h) => { pending.delete(h as number); } };
  return {
    timers, pending,
    /** Fire every timer, or only those with this delay. */
    fire(ms?: number) { for (const [id, t] of [...pending]) if (ms === undefined || t.ms === ms) { pending.delete(id); t.fn(); } },
  };
}

export const flush = () => new Promise((r) => setTimeout(r, 0));

export function makeSession(opts: { auto?: boolean; resizeOutcome?: 'result' | 'unchanged'; verify?: (o: Uint8Array, r: TransformReport, s: AbortSignal) => Promise<string>; exportAllowed?: (v: string) => boolean; release?: () => void; limits?: { runDeadlineMs?: number; taskDeadlineMs?: number; concurrency?: number; memoryBytes?: number } } = {}) {
  const run = fakeRunner(opts);
  const clock = fakeTimers();
  const urls = { created: [] as string[], revoked: [] as string[], create: (_b: Blob) => { const u = `blob:test/${urls.created.length}`; urls.created.push(u); return u; }, revoke: (u: string) => { urls.revoked.push(u); } };
  const session = new OptimizeSession<string>({
    runner: run.runner, timers: clock.timers, urls, limits: { runDeadlineMs: 1000, taskDeadlineMs: 500, ...opts.limits },
    verify: opts.verify ?? (async () => 'verified'),
    exportAllowed: opts.exportAllowed ?? (() => true),
    release: opts.release,
  });
  return { session, run, clock, urls };
}
/**
 * A real codec for Node tests: sharp decodes and encodes (JPEG, WebP, PNG), so the encode path meets real bytes without a browser.
 * Straight RGBA both ways, like the canvas codec in the worker.
 */
export const sharpCodec: PixelCodec = {
  async decode(bytes) {
    const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { width: info.width, height: info.height, rgba: new Uint8ClampedArray(data.buffer, data.byteOffset, info.width * info.height * 4).slice() };
  },
  async encode(rgba, width, height, mimeType, quality) {
    const image = sharp(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), { raw: { width, height, channels: 4 } });
    const q = Math.max(1, Math.round((quality ?? 0.92) * 100));
    const out = await (mimeType === 'image/jpeg' ? image.removeAlpha().jpeg({ quality: q }) : mimeType === 'image/webp' ? image.webp({ quality: q }) : image.png()).toBuffer();
    return new Uint8Array(out);
  },
};