// Worker: Edit mode live preview. Keeps the original geometry for the session and answers preview requests.
import '../analysis/lockdownWorker'; // first import: disables the worker's own network primitives (meshoptimizer needs no fetch)
import { loadMeshopt } from '../codecs/meshopt';
import type { MeshoptSimplifierLike } from './simplify';
import { createSimplifyCore } from './simplifyCore';
import { replyTransferables, type SimplifyReply, type SimplifyRequest } from './simplifyProtocol';

interface WorkerScope {
  onmessage: ((event: MessageEvent<SimplifyRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;
const core = loadMeshopt().then((m) => createSimplifyCore(m.MeshoptSimplifier as unknown as MeshoptSimplifierLike));

scope.onmessage = async (event) => {
  const message = event.data;
  const id = message.type === 'preview' ? message.id : undefined;
  let reply: SimplifyReply | null;
  try {
    reply = await (await core).handle(message);
  } catch (e) {
    reply = { type: 'failed', ...(id !== undefined ? { id } : {}), error: e instanceof Error ? e.message : String(e) };
  }
  if (reply) scope.postMessage(reply, replyTransferables(reply));
};
