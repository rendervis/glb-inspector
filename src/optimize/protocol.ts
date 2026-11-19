// Messages between the main thread and the optimize workers. Plain data only (buffers are transferred, never shared).
import type { TransformError, TransformReport } from './transform/types';
import type { ResampleMode } from './resample';

export type ImageMime = 'image/png' | 'image/jpeg';

export type ResizeRequest =
  | { type: 'probe' }
  | {
      type: 'resize';
      id: number;
      imageIndex: number;
      mimeType: ImageMime;
      bytes: ArrayBuffer;
      maxDimension: number;
      mode: ResampleMode;
      /** From the image header (no decode); the worker verifies that the decoded size matches. */
      declared: { width: number; height: number };
      maxPixels: number;
    };

export type ResizeReply =
  | { type: 'probe-result'; ok: true }
  | { type: 'probe-result'; ok: false; reason: string }
  /** Sent right after decoding, before resampling, so the main thread can account the real memory in use. */
  | { type: 'decoded'; id: number; width: number; height: number }
  | { type: 'result'; id: number; imageIndex: number; bytes: ArrayBuffer; mimeType: ImageMime; width: number; height: number; fromBytes: number; toBytes: number }
  | { type: 'unchanged'; id: number; imageIndex: number; reason: string }
  | { type: 'error'; id: number; message: string };

export interface ResizedImageMessage {
  index: number;
  bytes: ArrayBuffer;
  mimeType: ImageMime;
  width: number;
  height: number;
  fromBytes: number;
}

export type TransformRequest =
  | { type: 'scan'; bytes: ArrayBuffer }
  | { type: 'transform'; bytes: ArrayBuffer; dedup: boolean; prune: boolean; resized: ResizedImageMessage[] };

export type TransformReply =
  | { type: 'scan-ok' }
  | { type: 'scan-refused'; error: TransformError }
  | { type: 'transformed'; bytes: ArrayBuffer; report: TransformReport }
  | { type: 'failed'; error: TransformError };

/** What the session needs from a worker, so tests can use fakes and the real runner can wrap a Worker. */
export interface WorkerPort<Req, Rep> {
  post(message: Req, transfer?: Transferable[]): void;
  onReply(callback: (reply: Rep) => void): void;
  onFail(callback: (message: string) => void): void;
  terminate(): void;
}

export interface OptimizeRunner {
  resizeWorker(): WorkerPort<ResizeRequest, ResizeReply>;
  transformWorker(): WorkerPort<TransformRequest, TransformReply>;
}