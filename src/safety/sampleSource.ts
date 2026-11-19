import type { FileSource } from '../controller';
import { AbortedError } from './abortable';
import { limitValue } from './limits';
import { LimitExceededError, type Violation } from './violation';

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

function tooLarge(value: number | null, detail: string): LimitExceededError {
  const v: Violation = { kind: 'exceeds', limit: 'maxFileBytes', value, max: limitValue('maxFileBytes'), detail };
  return new LimitExceededError(v);
}

/**
 * Read a response body without ever holding more than `maxBytes`. A Content-Length above the cap is refused before
 * the body is touched; without one (or with a lying one) the stream is counted and cancelled at the cap.
 */
export async function readCapped(response: Response, maxBytes: number, signal?: AbortSignal): Promise<ArrayBuffer> {
  const declared = Number(response.headers.get('content-length'));
  if (response.headers.get('content-length') !== null && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge(declared, 'Content-Length exceeded the limit; the body was not read.');
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw tooLarge(buffer.byteLength, 'The response was larger than the limit.');
    return buffer;
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new AbortedError();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge(total, 'The download was stopped at the limit; the rest was not read.');
      }
      parts.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}

/** A bundled sample: size is taken from Content-Length when present, and the body is capped either way. */
export function sampleSource(name: string, url: string, fetchImpl: Fetch = (u, i) => fetch(u, i)): FileSource {
  return {
    name,
    async arrayBuffer(signal) {
      const response = await fetchImpl(url, { signal });
      if (!response.ok) throw new Error(`sample not found (HTTP ${response.status})`);
      return readCapped(response, limitValue('maxFileBytes'), signal);
    },
  };
}