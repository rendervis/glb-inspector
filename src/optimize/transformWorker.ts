// Worker: runs the pure Transform_Module off the main thread.
import '../analysis/lockdownWorker'; // first import: disables the worker's own network primitives
import type { TransformReply, TransformRequest } from './protocol';
import { optimizeGlb, scanGlb } from './transform';

interface WorkerScope {
  onmessage: ((event: MessageEvent<TransformRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;
const reply = (message: TransformReply, transfer?: Transferable[]) => scope.postMessage(message, transfer);

scope.onmessage = async (event) => {
  const m = event.data;
  if (m.type === 'scan') {
    const scan = scanGlb(new Uint8Array(m.bytes));
    reply(scan.ok ? { type: 'scan-ok' } : { type: 'scan-refused', error: scan.error });
    return;
  }
  if (m.type !== 'transform') return;
  const resizedImages = new Map(m.resized.map((r) => [r.index, { bytes: new Uint8Array(r.bytes), mimeType: r.mimeType, width: r.width, height: r.height, fromBytes: r.fromBytes }] as const));
  const result = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, resizedImages });
  if (!result.ok) { reply({ type: 'failed', error: result.error }); return; }
  const out = result.output.slice().buffer;
  reply({ type: 'transformed', bytes: out, report: result.report }, [out]);
};