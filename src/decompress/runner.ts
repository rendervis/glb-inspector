// The real decompress runner: one worker per file, terminated on completion, cancel or deadline.
import { AbortedError, realTimers, type Timers } from '../safety/abortable';
import type { DecompressOutcome, DecompressReply, DecompressRequest, DecompressRunner } from './protocol';

export function createWorkerRunner(timers: Timers = realTimers): DecompressRunner {
  return (bytes, { signal, deadlineMs }) =>
    new Promise<DecompressOutcome>((resolve, reject) => {
      if (signal.aborted) { reject(new AbortedError()); return; }
      if (typeof Worker === 'undefined') { resolve({ ok: false, message: 'Web Workers are not available in this browser, so the compressed geometry cannot be decoded.' }); return; }
      const worker = new Worker(new URL('./decompressWorker.ts', import.meta.url), { type: 'module' });
      let done = false;
      const finish = () => { done = true; worker.terminate(); timers.clear(timer); signal.removeEventListener('abort', onAbort); };
      const onAbort = () => { if (done) return; finish(); reject(new AbortedError()); };
      const timer = timers.set(() => {
        if (done) return;
        finish();
        resolve({ ok: false, message: `Decoding did not finish within ${Math.round(deadlineMs / 100) / 10} s and was stopped.` });
      }, deadlineMs);
      signal.addEventListener('abort', onAbort, { once: true });
      worker.onmessage = (event: MessageEvent<DecompressReply>) => {
        if (done) return;
        finish();
        const m = event.data;
        resolve(m.type === 'decompressed' ? { ok: true, bytes: m.bytes, codec: m.codec } : { ok: false, message: m.message });
      };
      worker.onerror = (event) => {
        if (done) return;
        finish();
        resolve({ ok: false, message: event.message || 'The decoding worker stopped unexpectedly.' });
      };
      const copy = bytes.slice(0); // the original is never transferred
      const request: DecompressRequest = { bytes: copy };
      worker.postMessage(request, [copy]);
    });
}

export const workerDecompressRunner: DecompressRunner = createWorkerRunner();
