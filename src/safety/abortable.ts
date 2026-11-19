// Deadlines and cancellation helpers. Timers are injectable so tests never wait in real time.
export class DeadlineError extends Error {
  constructor(readonly ms: number, readonly what: string) {
    super(`${what} did not finish within ${Math.round(ms / 100) / 10} s.`);
    this.name = 'DeadlineError';
  }
}

export class AbortedError extends Error {
  constructor(message = 'The operation was cancelled.') {
    super(message);
    this.name = 'AbortedError';
  }
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Race a promise against a deadline and an abort signal. The timer is always cleared. The underlying work is
 * NOT interrupted (JavaScript cannot): callers must release whatever a late result produces.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, what: string, opts: { signal?: AbortSignal; timers?: Timers } = {}): Promise<T> {
  const timers = opts.timers ?? realTimers;
  return new Promise<T>((resolve, reject) => {
    const { signal } = opts;
    if (signal?.aborted) {
      reject(new AbortedError());
      return;
    }
    let done = false;
    const finish = () => {
      done = true;
      timers.clear(handle);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (done) return;
      finish();
      reject(new AbortedError());
    };
    const handle = timers.set(() => {
      if (done) return;
      finish();
      reject(new DeadlineError(ms, what));
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => { if (!done) { finish(); resolve(v); } },
      (e) => { if (!done) { finish(); reject(e); } },
    );
  });
}