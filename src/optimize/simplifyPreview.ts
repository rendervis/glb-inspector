// Main-side helper for Edit mode: throttles slider requests (leading + trailing), tags every request and delivers
// only replies whose tag still matches, as plain data.
import { loadTransferables, type SimplifyLoad, type SimplifyReply, type SimplifyRunner, type SimplifyTarget } from './simplifyProtocol';
import type { WorkerPort } from './protocol';
import type { SimplifyRequest } from './simplifyProtocol';
import { createThrottle, PREVIEW_THROTTLE_MS, targetKeyOf, tagsMatch, type PreviewTag } from './previewTag';

export { PREVIEW_THROTTLE_MS };
export const DEFAULT_PREVIEW_SESSION = 'edit';

type PreviewResult = Extract<SimplifyReply, { type: 'preview-result' }>;
export interface PreviewerCallbacks {
  onLoaded?: (reply: Extract<SimplifyReply, { type: 'loaded' }>) => void;
  /** The load was refused (too large). */
  onRefused?: (reason: string) => void;
  onResult: (result: PreviewResult) => void;
  /** A preview failed or the worker stopped. The caller keeps the last good state. */
  onError?: (message: string) => void;
  /** Throttle window in ms (default 250). */
  throttleMs?: number;
  /** Injectable clock for the throttle. */
  now?: () => number;
  /** Issues the tag of a request when it is posted (the editor's session counter), instead of the previewer's own. */
  issueTag?: (target: SimplifyTarget, sessionId: string) => PreviewTag;
}

export interface Previewer {
  load(load: SimplifyLoad): void;
  /**
   * Called on every slider input; throttled (first call posts at once, then at most one post per window, and the
   * last value always posts once movement stops). `sessionId` defaults to one fixed session.
   */
  request(target: SimplifyTarget, ratio: number, sessionId?: string): void;
  /** Drops the pending and in-flight request; nothing more is delivered for them. */
  cancel(): void;
  dispose(): void;
}

interface Pending { target: SimplifyTarget; ratio: number; sessionId: string }

export function createPreviewer(runner: SimplifyRunner, callbacks: PreviewerCallbacks): Previewer {
  let port: WorkerPort<SimplifyRequest, SimplifyReply> | null = null;
  let generation = 0;
  /** The last request that was posted to the worker. */
  let posted: { tag: PreviewTag; target: SimplifyTarget } | null = null;
  /** Session and target of the newest request call (posted or still waiting). */
  let wanted: { sessionId: string; targetKey: string } | null = null;
  let disposed = false;
  /** One request at a time: while the worker computes, the newest value waits here and posts when the reply arrives. A newer
   *  request would make the worker drop its finished result, so a part that takes longer than the throttle window would show
   *  nothing until the slider stops. */
  let inFlight: number | null = null;
  let held: Pending | null = null;
  const settle = (id: number | undefined) => {
    if (inFlight === null || id !== inFlight) return;
    inFlight = null;
    const next = held;
    held = null;
    if (next) post(next);
  };

  const ensure = (): WorkerPort<SimplifyRequest, SimplifyReply> => {
    if (port) return port;
    const p = runner.simplifyWorker();
    p.onReply((reply) => {
      if (disposed) return;
      if (reply.type === 'loaded') { callbacks.onLoaded?.(reply); return; }
      if (reply.type === 'load-refused') { callbacks.onRefused?.(reply.reason); return; }
      if (reply.type === 'preview-result') { if (current(reply.tag, reply.id) && shapeOk(reply)) callbacks.onResult(reply); settle(reply.id); return; }
      if (reply.id === undefined || current(reply.tag, reply.id)) callbacks.onError?.(reply.error);
      settle(reply.id);
    });
    p.onFail((message) => { inFlight = null; held = null; if (!disposed) callbacks.onError?.(message); });
    port = p;
    return p;
  };

  /** True while the reply belongs to the last posted request, and the session and target are still the wanted ones. */
  const current = (echoed: PreviewTag | undefined, id: number): boolean => {
    if (!posted || !wanted) return false;
    const tag = echoed ?? { ...posted.tag, generation: id };
    return tagsMatch(tag, posted.tag) && tag.sessionId === wanted.sessionId && tag.targetKey === wanted.targetKey;
  };
  /** Never deliver indices for a mesh other than the tagged target. */
  const shapeOk = (reply: PreviewResult): boolean => {
    const t = posted?.target;
    return !t || t.kind === 'model' || reply.meshes.every((m) => m.mesh === t.mesh);
  };

  function post(p: Pending): void {
    // Only a request for the same session and target waits; the result in flight would be dropped for any other one.
    if (inFlight !== null && posted && posted.tag.sessionId === p.sessionId && posted.tag.targetKey === targetKeyOf(p.target)) { held = p; return; }
    held = null;
    const tag: PreviewTag = callbacks.issueTag?.(p.target, p.sessionId) ?? { sessionId: p.sessionId, targetKey: targetKeyOf(p.target), generation: ++generation };
    posted = { tag, target: p.target };
    inFlight = tag.generation;
    ensure().post({ type: 'preview', id: tag.generation, tag, target: p.target, ratio: p.ratio });
  }
  const throttle = createThrottle<Pending>(post, { intervalMs: callbacks.throttleMs ?? PREVIEW_THROTTLE_MS, ...(callbacks.now ? { now: callbacks.now } : {}) });

  return {
    load(load) {
      if (disposed) return;
      generation++;
      posted = null;
      inFlight = null;
      held = null;
      throttle.cancel();
      ensure().post(load, loadTransferables(load));
    },
    request(target, ratio, sessionId = DEFAULT_PREVIEW_SESSION) {
      if (disposed) return;
      wanted = { sessionId, targetKey: targetKeyOf(target) };
      throttle.call({ target, ratio, sessionId });
    },
    cancel() {
      if (disposed) return;
      generation++;
      posted = null;
      wanted = null;
      inFlight = null;
      held = null;
      throttle.cancel();
      port?.post({ type: 'cancel' });
    },
    dispose() {
      disposed = true;
      throttle.cancel();
      port?.terminate();
      port = null;
    },
  };
}
