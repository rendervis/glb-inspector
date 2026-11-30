// Shared by every live preview (geometry now, UV and pivot later): a request tag and a leading+trailing throttle.

export const PREVIEW_THROTTLE_MS = 250;

/** Identifies what a preview request was for. A reply is used only while all three fields still match. */
export interface PreviewTag {
  sessionId: string;
  /** 'model' or 'mesh:<index>': the set of meshes the request may change. */
  targetKey: string;
  generation: number;
}

export function tagsMatch(a: PreviewTag | null | undefined, b: PreviewTag | null | undefined): boolean {
  return !!a && !!b && a.sessionId === b.sessionId && a.targetKey === b.targetKey && a.generation === b.generation;
}

export function targetKeyOf(target: { kind: 'model' } | { kind: 'mesh'; mesh: number }): string {
  return target.kind === 'model' ? 'model' : `mesh:${target.mesh}`;
}

export interface Throttle<A> {
  /** Fires now when idle (leading edge); otherwise keeps the latest value and fires it when the window ends (trailing edge). */
  call(arg: A): void;
  /** Drops the value waiting for the trailing edge. */
  cancel(): void;
}

export interface ThrottleOptions {
  intervalMs?: number;
  /** Injectable clock (milliseconds). Defaults to Date.now. */
  now?: () => number;
}

export function createThrottle<A>(fire: (arg: A) => void, options: ThrottleOptions = {}): Throttle<A> {
  const interval = options.intervalMs ?? PREVIEW_THROTTLE_MS;
  const now = options.now ?? Date.now;
  let lastFire = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiting: { arg: A } | null = null;

  const flush = () => {
    timer = null;
    if (!waiting) return;
    const { arg } = waiting;
    waiting = null;
    lastFire = now();
    fire(arg);
  };

  return {
    call(arg) {
      const t = now();
      if (timer === null && t - lastFire >= interval) {
        waiting = null;
        lastFire = t;
        fire(arg);
        return;
      }
      waiting = { arg };
      if (timer === null) timer = setTimeout(flush, Math.max(0, lastFire + interval - t));
    },
    cancel() {
      waiting = null;
      if (timer !== null) { clearTimeout(timer); timer = null; }
    },
  };
}
