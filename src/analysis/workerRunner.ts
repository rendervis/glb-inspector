import { CancelledError, type AnalysisProgress, type Measurements } from './types';
import type { AnalysisHandle } from '../analysisSession';

type WorkerMessage =
  | ({ type: 'progress' } & AnalysisProgress)
  | { type: 'result'; measurements: Measurements }
  | { type: 'error'; message: string };

/** Run the analysis in a dedicated worker. Cancelling terminates the worker, so even a long synchronous pass stops at once. */
export function startWorkerAnalysis(buffer: ArrayBuffer, onProgress: (progress: AnalysisProgress) => void): AnalysisHandle {
  if (typeof Worker === 'undefined') {
    return { result: Promise.reject(new Error('Web Workers are not available in this browser.')), cancel() {} };
  }
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  let finished = false;
  let abort: (error: Error) => void = () => undefined;
  const result = new Promise<Measurements>((resolve, reject) => {
    abort = reject;
    const finish = (settle: () => void) => { finished = true; worker.terminate(); settle(); };
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (message.type === 'progress') onProgress({ stage: message.stage, fraction: message.fraction });
      else if (message.type === 'result') finish(() => resolve(message.measurements));
      else finish(() => reject(new Error(message.message)));
    };
    worker.onerror = (event) => finish(() => reject(new Error(event.message || 'The analysis worker stopped unexpectedly.')));
    const copy = buffer.slice(0); // the worker gets its own copy; the viewer keeps the original
    worker.postMessage({ type: 'run', buffer: copy }, [copy]);
  });
  return {
    result,
    cancel() {
      if (finished) return;
      finished = true;
      worker.terminate();
      abort(new CancelledError());
    },
  };
}