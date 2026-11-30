// Worker: decodes Draco and Meshopt geometry into a plain GLB, off the main thread.
// Like the other workers it is network-locked. The Draco decoder's .wasm is read through the same-origin reader, which
// captured fetch before the lockdown and only serves BASE_URL + draco/*.wasm (see optimize/sameOriginFetch.ts).
import { sameOriginBytes } from '../optimize/sameOriginFetch'; // before the lockdown: captures fetch for the Draco .wasm only
import '../analysis/lockdownWorker'; // first lockdown import: disables the worker's own network primitives
import { loadDracoDecoder } from '../codecs/draco';
import { loadMeshopt } from '../codecs/meshopt';
import { decompressGlb } from './decompress';
import type { DecompressReply, DecompressRequest } from './protocol';

interface WorkerScope {
  onmessage: ((event: MessageEvent<DecompressRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;
const reply = (message: DecompressReply, transfer?: Transferable[]) => scope.postMessage(message, transfer);

scope.onmessage = async (event) => {
  const result = await decompressGlb(new Uint8Array(event.data.bytes), {
    draco: () => loadDracoDecoder(sameOriginBytes),
    meshopt: async () => (await loadMeshopt()).MeshoptDecoder,
  });
  if (!result.ok) { reply({ type: 'failed', message: result.message }); return; }
  const out = result.bytes.slice().buffer;
  reply({ type: 'decompressed', bytes: out, codec: result.codec }, [out]);
};
