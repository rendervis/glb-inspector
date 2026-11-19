// The right to run ONE underlying model parse at a time.
//
// The bug this fixes: the controller used to race the parse against a deadline and, when the wait was cancelled
// (superseded or timed out), it moved on and started the next parse while the first was still running. Cancelling a
// wait does not stop JavaScript work, so parses piled up. Here the slot is released ONLY when the parser's own promise
// settles. A parse that outlives its deadline becomes the single "abandoned" parser: new loads are refused with a
// reload message until it settles, so abandoned work can never accumulate.
import type { GltfParser } from './gltfParse';
import { AbortedError, DeadlineError, realTimers, type Timers } from './safety/abortable';
import type { ParsedModel } from './sceneIndex';

export type SlotState = 'free' | 'held' | 'abandoned';

export const RELOAD_MESSAGE =
  'A previous model is still being processed and cannot be stopped from here. Reload the page to continue.';

export class ReloadRequiredError extends Error {
  constructor() {
    super(RELOAD_MESSAGE);
    this.name = 'ReloadRequiredError';
  }
}

export interface ParserSlotOptions {
  timers?: Timers;
  /** Called with a result that arrives after nobody is waiting for it (superseded, aborted or past its deadline). */
  releaseLate(model: ParsedModel): void;
}

export interface SlotLease {
  /**
   * Start the one underlying parse. The caller may stop waiting (deadline, abort) but the slot stays held until the
   * parser settles. Rejects with DeadlineError, AbortedError or the parser's own error.
   */
  parse(buffer: ArrayBuffer, deadlineMs: number, signal?: AbortSignal): Promise<ParsedModel>;
}

interface Waiter {
  resolve(lease: SlotLease): void;
  reject(error: unknown): void;
  detach(): void;
}

export class ParserSlot {
  private current: SlotState = 'free';
  private readonly waiters: Waiter[] = [];
  private readonly listeners = new Set<(state: SlotState) => void>();
  private readonly timers: Timers;
  /** Underlying parsers that have started and not settled. Never above 1; exposed so tests can assert it. */
  private activeParsers = 0;
  private maxActive = 0;

  constructor(private readonly parser: GltfParser, private readonly options: ParserSlotOptions) {
    this.timers = options.timers ?? realTimers;
  }

  get state(): SlotState {
    return this.current;
  }

  /** Statistics for tests and diagnostics. */
  get stats(): { active: number; maxActive: number } {
    return { active: this.activeParsers, maxActive: this.maxActive };
  }

  subscribe(listener: (state: SlotState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves when the slot is yours. Rejects with AbortedError (signal) or ReloadRequiredError (a parser is abandoned). */
  acquire(signal?: AbortSignal): Promise<SlotLease> {
    if (signal?.aborted) return Promise.reject(new AbortedError());
    if (this.current === 'abandoned') return Promise.reject(new ReloadRequiredError());
    if (this.current === 'free') {
      this.setState('held'); // synchronously, before any await, so two callers in one tick cannot both pass
      return Promise.resolve(this.lease());
    }
    return new Promise<SlotLease>((resolve, reject) => {
      const onAbort = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new AbortedError());
      };
      const waiter: Waiter = {
        resolve: (lease) => { signal?.removeEventListener('abort', onAbort); resolve(lease); },
        reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
        detach: () => signal?.removeEventListener('abort', onAbort),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private lease(): SlotLease {
    let used = false;
    return {
      parse: (buffer, deadlineMs, signal) => {
        if (used) return Promise.reject(new Error('A slot lease can start only one parse.'));
        used = true;
        return this.run(buffer, deadlineMs, signal);
      },
    };
  }

  private run(buffer: ArrayBuffer, deadlineMs: number, signal?: AbortSignal): Promise<ParsedModel> {
    if (signal?.aborted) {
      this.free(); // nothing was started, so there is nothing to wait for
      return Promise.reject(new AbortedError());
    }
    return new Promise<ParsedModel>((resolve, reject) => {
      let waiting = true; // the caller still wants the result
      let watchdog: unknown = null;
      const stopWaiting = () => {
        waiting = false;
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (!waiting) return;
        stopWaiting();
        reject(new AbortedError()); // the slot stays held: the parser is still running
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.activeParsers++;
      this.maxActive = Math.max(this.maxActive, this.activeParsers);
      watchdog = this.timers.set(() => {
        watchdog = null;
        if (this.current === 'held') this.abandon();
        if (waiting) {
          stopWaiting();
          reject(new DeadlineError(deadlineMs, 'Loading the model'));
        }
      }, deadlineMs);

      let promise: Promise<ParsedModel>;
      try {
        promise = this.parser(buffer);
      } catch (error) {
        promise = Promise.reject(error);
      }
      promise.then(
        (model) => {
          this.activeParsers--;
          if (watchdog !== null) this.timers.clear(watchdog);
          if (waiting) { stopWaiting(); resolve(model); }
          else this.options.releaseLate(model);
          this.free();
        },
        (error: unknown) => {
          this.activeParsers--;
          if (watchdog !== null) this.timers.clear(watchdog);
          if (waiting) { stopWaiting(); reject(error); }
          this.free();
        },
      );
    });
  }

  /** The parser outlived its deadline: refuse new loads (and queued ones) until it settles. */
  private abandon(): void {
    this.setState('abandoned');
    for (const waiter of this.waiters.splice(0)) waiter.reject(new ReloadRequiredError());
  }

  /** Called only when the underlying parser has settled (or a lease was dropped before starting). */
  private free(): void {
    const next = this.waiters.shift();
    if (next) {
      this.current = 'held'; // handed over directly: the slot is never observably free in between
      next.resolve(this.lease());
      this.emit();
      return;
    }
    this.setState('free');
  }

  private setState(state: SlotState): void {
    if (this.current === state) return;
    this.current = state;
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener(this.current);
  }
}