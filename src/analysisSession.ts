// Runs the analysis for whatever file the controller currently holds, reports progress, supports cancellation, and
// ignores results from superseded runs. The actual runner (a Web Worker) is injected.
import type { InspectorController, InspectorState } from './controller';
import { CancelledError, type AnalysisProgress, type Measurements } from './analysis/types';
import type { AnalysisState } from './inspection';
import { realTimers, type Timers } from './safety/abortable';
import { limitValue } from './safety/limits';

export interface AnalysisHandle {
  result: Promise<Measurements>;
  cancel(): void;
}
export type StartAnalysis = (buffer: ArrayBuffer, onProgress: (progress: AnalysisProgress) => void) => AnalysisHandle;

type Listener = (state: AnalysisState) => void;

export interface SessionOptions {
  /** Analysis deadline; defaults to the hard limit. The URL override can only shorten it (see safety/deadline.ts). */
  deadlineMs?: number;
  timers?: Timers;
}

export class AnalysisSession {
  private state: AnalysisState = { status: 'idle' };
  private token = 0;
  private handle: AnalysisHandle | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly start: StartAnalysis;
  private readonly deadlineMs: number;
  private readonly timers: Timers;
  private timer: unknown = null;
  /** The buffer of the current file, kept only so a timed-out or failed run can be retried. */
  private buffer: ArrayBuffer | null = null;

  constructor(start: StartAnalysis, options: SessionOptions = {}) {
    this.start = start;
    this.deadlineMs = Math.min(options.deadlineMs ?? limitValue('analysisDeadlineMs'), limitValue('analysisDeadlineMs'));
    this.timers = options.timers ?? realTimers;
  }

  getState(): AnalysisState {
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Start (or restart) analysis when a file with readable data is loaded; stop it for anything else. */
  bind(controller: InspectorController): () => void {
    return controller.subscribe((state: InspectorState) => {
      const buffer = state.status === 'ready' || state.status === 'blocked' || state.status === 'error' ? state.buffer : null;
      if (buffer) this.begin(buffer);
      else this.reset();
    });
  }

  /** User-requested cancellation. Checks that needed the analysis become "not checked". */
  cancel(): void {
    if (this.state.status !== 'running') return;
    this.token++;
    this.stopRun();
    this.set({ status: 'cancelled' });
  }

  /** Start a fresh run (new worker) for the current file after a timeout, cancellation or failure. */
  retry(): void {
    if (!this.buffer || this.state.status === 'running') return;
    this.begin(this.buffer);
  }

  private stopRun(): void {
    this.clearTimer();
    this.handle?.cancel();
    this.handle = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private reset(): void {
    this.token++;
    this.stopRun();
    this.buffer = null; // nothing is retained for files that cannot be analysed
    if (this.state.status !== 'idle') this.set({ status: 'idle' });
  }

  private begin(buffer: ArrayBuffer): void {
    this.token++;
    this.stopRun();
    this.buffer = buffer;
    const id = this.token;
    this.set({ status: 'running', stage: 'Starting', fraction: 0 });
    let handle: AnalysisHandle;
    try {
      handle = this.start(buffer, (p) => { if (id === this.token) this.set({ status: 'running', stage: p.stage, fraction: p.fraction }); });
    } catch (error) {
      this.set({ status: 'failed', message: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.handle = handle;
    this.timer = this.timers.set(() => {
      if (id !== this.token) return;
      this.token++; // late results from the terminated worker are ignored
      this.timer = null;
      this.handle?.cancel(); // terminates the worker
      this.handle = null;
      this.set({ status: 'timed-out', deadlineMs: this.deadlineMs });
    }, this.deadlineMs);
    handle.result.then(
      (measurements) => { if (id === this.token) { this.clearTimer(); this.handle = null; this.set({ status: 'done', measurements }); } },
      (error: unknown) => {
        if (id !== this.token) return;
        this.clearTimer();
        this.handle = null;
        this.set(error instanceof CancelledError ? { status: 'cancelled' } : { status: 'failed', message: error instanceof Error ? error.message : String(error) });
      },
    );
  }

  private set(state: AnalysisState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}