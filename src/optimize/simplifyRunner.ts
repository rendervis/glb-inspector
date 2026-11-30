// The real worker factory for the Edit mode preview.
import type { WorkerPort } from './protocol';
import type { SimplifyReply, SimplifyRequest, SimplifyRunner } from './simplifyProtocol';

export const simplifyWorkerRunner: SimplifyRunner = {
  simplifyWorker: (): WorkerPort<SimplifyRequest, SimplifyReply> => {
    const worker = new Worker(new URL('./simplifyWorker.ts', import.meta.url), { type: 'module' });
    return {
      post: (message, transfer) => worker.postMessage(message, transfer ?? []),
      onReply: (callback) => { worker.onmessage = (event: MessageEvent<SimplifyReply>) => callback(event.data); },
      onFail: (callback) => { worker.onerror = (event) => callback(event.message || 'The preview worker stopped unexpectedly.'); },
      terminate: () => worker.terminate(),
    };
  },
};
