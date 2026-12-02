// Messages between the main thread and the optimize workers. Plain data only (buffers are transferred, never shared).
import type { CompressionKind, PlacementOptions, TransformError, TransformReport, UvEditOp } from './transform/types';
import type { ResampleMode } from './resample';
import type { AlphaUse, Result, Role } from './reencode';
import type { ImageType } from '../profiles/types';

export type ImageMime = 'image/png' | 'image/jpeg';

export type ResizeRequest =
  | { type: 'probe' }
  | { type: 'encode'; id: number; job: EncodeJobMessage }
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

export interface EncodeJobMessage {
  imageIndex: number;
  bytes: ArrayBuffer;
  mimeType: ImageMime;
  /** Resize first when set (never enlarges). */
  maxDimension: number | null;
  mode: ResampleMode;
  roles: Role[];
  alphaUses: AlphaUse[];
  allowed: ImageType[];
  declared: { width: number; height: number };
  maxPixels: number;
}

export type EncodeReply =
  | {
      type: 'encode-result'; id: number; imageIndex: number; kind: 'encoded';
      bytes: ArrayBuffer; mimeType: ImageType; width: number; height: number; measured: Result; fromBytes: number; fromMime: ImageMime;
      /** Sent once per worker: the browser returned another format when WebP was requested. */
      webpUnavailable?: true;
    }
  | { type: 'encode-result'; id: number; imageIndex: number; kind: 'unchanged'; reason: string; webpUnavailable?: true };

export type ResizeReply =
  | { type: 'probe-result'; ok: true; webp: boolean }
  | EncodeReply
  | { type: 'probe-result'; ok: false; reason: string }
  /** Sent right after decoding, before resampling, so the main thread can account the real memory in use. */
  | { type: 'decoded'; id: number; width: number; height: number }
  | { type: 'result'; id: number; imageIndex: number; bytes: ArrayBuffer; mimeType: ImageMime; width: number; height: number; fromBytes: number; toBytes: number }
  | { type: 'unchanged'; id: number; imageIndex: number; reason: string }
  | { type: 'error'; id: number; message: string };

export interface ResizedImageMessage {
  index: number;
  bytes: ArrayBuffer;
  /** WebP only comes from an encode job (the profile allows it and the browser really produced it). */
  mimeType: ImageMime | 'image/webp';
  width: number;
  height: number;
  fromBytes: number;
}

export type TransformRequest =
  | { type: 'scan'; bytes: ArrayBuffer }
  | { type: 'transform'; bytes: ArrayBuffer; dedup: boolean; prune: boolean; /** Turn flipped faces. */ orientFaces?: boolean; resized: ResizedImageMessage[]; /** Written last; absent = none. */ compression?: CompressionKind; /** Root-node placement / unit fix; absent = none. */ placement?: PlacementOptions; /** Baked UV edits (column-major 3x3 per primitive); absent = none. */ uvEdits?: UvEditOp[]; /** Simplification: shape-change limit (metres), the rendered triangle budget (null = explicit ratios only) and Edit mode ratios; absent = none. */ simplify?: SimplifyRequest };

export interface SimplifyRequest { maxDeviationM: number; budget: number | null; perMesh?: Array<[number, number]> }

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