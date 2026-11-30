// The real worker factory: wraps Worker objects in the small WorkerPort interface the session uses.
import { AbortedError } from '../safety/abortable';
import type { ExpectedChanges, SemanticReport } from './semantics';
import type { OptimizeRunner, ResizeReply, ResizeRequest, TransformReply, TransformRequest, WorkerPort } from './protocol';

/**
 * Why a worker failed without a message. The browser gives no reason when a worker's script (or a module it imports) cannot be
 * loaded. Every build gives its files new names, so the page's own entry script is requested once more: when the server no longer
 * has it, this page is older than the app on the server and its worker files are gone too.
 */
export async function silentWorkerFailure(entry: string | null, request: (u: string) => Promise<{ ok: boolean; status: number }> = (u) => fetch(u, { method: 'GET', cache: 'no-store', credentials: 'same-origin' })): Promise<string> {
  if (!entry) return 'The optimizer stopped without giving a reason. Reload the page and try again.';
  try {
    const r = await request(entry);
    if (!r.ok) return `The optimizer could not be loaded from the server (${r.status}). The app was probably updated while this page was open: reload the page and try again.`;
  } catch {
    return 'The optimizer could not be loaded from the server (no connection). Check the connection, reload the page and try again.';
  }
  return 'The optimizer stopped without giving a reason (the browser may have run out of memory). Close other heavy tabs and try again.';
}

/** The page's entry module (the built index-<hash>.js, or /src/main.ts in dev). */
const entryScript = (): string | null => (typeof document === 'undefined' ? null : document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src ?? null);

/** The Worker must be created at the call site as `new Worker(new URL('./x.ts', import.meta.url), ...)`: Vite bundles exactly that form. */
function wrap<Req, Rep>(worker: Worker): WorkerPort<Req, Rep> {
  return {
    post: (message, transfer) => worker.postMessage(message, transfer ?? []),
    onReply: (callback) => { worker.onmessage = (event: MessageEvent<Rep>) => callback(event.data); },
    onFail: (callback) => { worker.onerror = (event) => { if (event.message) callback(event.message); else void silentWorkerFailure(entryScript()).then(callback); }; },
    terminate: () => worker.terminate(),
  };
}

export const workerRunner: OptimizeRunner = {
  resizeWorker: () => wrap<ResizeRequest, ResizeReply>(new Worker(new URL('./resizeWorker.ts', import.meta.url), { type: 'module' })),
  transformWorker: () => wrap<TransformRequest, TransformReply>(new Worker(new URL('./transformWorker.ts', import.meta.url), { type: 'module' })),
};

/** Synchronous capability check on the main thread. Returns the reason resizing is unavailable, or null. */
export function resizeCapabilityProblem(env: { Worker?: unknown; OffscreenCanvas?: unknown; createImageBitmap?: unknown } = globalThis as never): string | null {
  if (typeof env.Worker === 'undefined') return 'Web Workers are not available in this browser.';
  if (typeof env.OffscreenCanvas === 'undefined') return 'OffscreenCanvas is not available in this browser.';
  if (typeof env.createImageBitmap !== 'function') return 'createImageBitmap is not available in this browser.';
  return null;
}

/** The semantic comparison in a dedicated worker. Aborting terminates the worker at once, even mid-computation. */
export function compareInWorker(original: ArrayBuffer, optimized: ArrayBuffer, expected: ExpectedChanges, signal: AbortSignal, onWorker?: (live: 1 | -1) => void): Promise<SemanticReport> {
  return new Promise<SemanticReport>((resolve, reject) => {
    if (signal.aborted) { reject(new AbortedError()); return; }
    const worker = new Worker(new URL('./semanticsWorker.ts', import.meta.url), { type: 'module' });
    onWorker?.(1);
    let done = false;
    const finish = () => { if (done) return; done = true; worker.terminate(); onWorker?.(-1); signal.removeEventListener('abort', onAbort); };
    const onAbort = () => { finish(); reject(new AbortedError()); };
    signal.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<{ ok: true; report: SemanticReport } | { ok: false; message: string }>) => {
      finish();
      if (event.data.ok) resolve(event.data.report); else reject(new Error(event.data.message));
    };
    worker.onerror = (event) => { finish(); reject(new Error(event.message || 'The comparison worker stopped unexpectedly.')); };
    worker.postMessage({ original, optimized, expected }, [original, optimized]);
  });
}