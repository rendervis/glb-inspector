// Worker: runs the pure Transform_Module off the main thread.
import { sameOriginBytes } from './sameOriginFetch'; // before the lockdown: captures fetch for the Draco encoder's .wasm only
import '../analysis/lockdownWorker'; // first lockdown import: disables the worker's own network primitives
import type { TransformReply, TransformRequest } from './protocol';
import { optimizeGlb, scanGlb } from './transform';
import type { MeshoptSimplifierLike } from './simplify';
import { makeSimplifyFunction } from './simplifyPlan';

interface WorkerScope {
  onmessage: ((event: MessageEvent<TransformRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
// The encoders are loaded only when a run asks for compression (lazy import: the WebAssembly is fetched then, from this origin).
const codecs = {
  draco: async () => (await import('../codecs/draco')).loadDracoEncoder(sameOriginBytes),
  meshopt: async () => (await (await import('../codecs/meshopt')).loadMeshopt()).MeshoptEncoder,
  meshoptSimplifier: async () => (await (await import('../codecs/meshopt')).loadMeshopt()).MeshoptSimplifier,
};
const scope = self as unknown as WorkerScope;
const reply = (message: TransformReply, transfer?: Transferable[]) => scope.postMessage(message, transfer);

/** Every failure inside the worker comes back as a value with its real reason; nothing is left as an unhandled rejection. */
scope.onmessage = async (event: MessageEvent<TransformRequest>) => {
  try { await handle(event.data); } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stale = /dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(message);
    reply({ type: 'failed', error: { kind: 'transform-failed', message: stale ? `Part of the optimizer could not be loaded from the server (${message}). If the app was updated while this page was open, reload the page and try again.` : `The optimizer stopped: ${message}` } });
  }
};
async function handle(m: TransformRequest): Promise<void> {
  if (m.type === 'scan') {
    const scan = scanGlb(new Uint8Array(m.bytes));
    reply(scan.ok ? { type: 'scan-ok' } : { type: 'scan-refused', error: scan.error });
    return;
  }
  if (m.type !== 'transform') return;
  const resizedImages = new Map(m.resized.map((r) => [r.index, { bytes: new Uint8Array(r.bytes), mimeType: r.mimeType, width: r.width, height: r.height, fromBytes: r.fromBytes }] as const));
  // The simplifier (WebAssembly) is loaded only when a run simplifies; the pure selection lives in simplifyPlan.ts.
  const simplify = m.simplify ? makeSimplifyFunction((await codecs.meshoptSimplifier()) as MeshoptSimplifierLike, { maxDeviationM: m.simplify.maxDeviationM, budget: m.simplify.budget, perMesh: new Map(m.simplify.perMesh ?? []) }) : undefined;
  const result = await optimizeGlb(new Uint8Array(m.bytes), { dedup: m.dedup, prune: m.prune, resizedImages, ...(m.orientFaces ? { orientFaces: true } : {}), compression: m.compression ?? 'none', ...(m.placement ? { placement: m.placement } : {}), ...(m.uvEdits && m.uvEdits.length > 0 ? { uvEdits: m.uvEdits } : {}), ...(simplify ? { simplify } : {}), codecs });
  if (!result.ok) { reply({ type: 'failed', error: result.error }); return; }
  const out = result.output.slice().buffer;
  reply({ type: 'transformed', bytes: out, report: result.report }, [out]);
}