// Messages between the main thread and the decompress worker. Plain data only (buffers are transferred, never shared).
import type { Compression } from './decompress';

export type DecompressRequest = { bytes: ArrayBuffer };
export type DecompressReply = { type: 'decompressed'; bytes: ArrayBuffer; codec: Compression } | { type: 'failed'; message: string };

export type DecompressOutcome = { ok: true; bytes: ArrayBuffer; codec: Compression } | { ok: false; message: string };

/**
 * Decodes the compressed geometry of a GLB. Resolves with the plain bytes or with a reason; it rejects with AbortedError
 * when the signal fires. The caller's buffer is copied, never transferred, so the original stays usable.
 */
export type DecompressRunner = (bytes: ArrayBuffer, options: { signal: AbortSignal; deadlineMs: number }) => Promise<DecompressOutcome>;
