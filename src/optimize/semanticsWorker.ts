// Worker: the semantic preservation comparison (decoding and hashing every accessor and image of both files) off the
// main thread, so the viewer and the panel stay responsive. Terminated by the caller on cancel or timeout.
import '../analysis/lockdownWorker'; // first import: disables the worker's own network primitives
import { compareBuffers, type ExpectedChanges, type SemanticReport } from './semantics';

interface WorkerScope {
  onmessage: ((event: MessageEvent<{ original: ArrayBuffer; optimized: ArrayBuffer; expected: ExpectedChanges }>) => void) | null;
  postMessage(message: { ok: true; report: SemanticReport } | { ok: false; message: string }): void;
}
const scope = self as unknown as WorkerScope;
scope.onmessage = (event) => {
  try {
    scope.postMessage({ ok: true, report: compareBuffers(event.data.original, event.data.optimized, event.data.expected) });
  } catch (error) {
    scope.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) });
  }
};