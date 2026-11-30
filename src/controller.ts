import type { Object3D } from 'three';
import { analyzeGlb } from './analysis';
import { disposeObject3D } from './dispose';
import type { ExternalReference } from './externalRefs';
import type { GltfParser } from './gltfParse';
import { ParserSlot, ReloadRequiredError, RELOAD_MESSAGE, type SlotState } from './parserSlot';
import { realTimers, withDeadline, AbortedError, DeadlineError, type Timers } from './safety/abortable';
import { formatLimit, limitValue } from './safety/limits';
import { preflightContainer } from './safety/preflight';
import { needsDecompression, type Compression } from './decompress/decompress';
import type { DecompressRunner } from './decompress/protocol';
import { formatViolation, type Violation } from './safety/violation';
import type { ParsedModel } from './sceneIndex';
import { releaseGpuResources } from './dispose';

export interface FileSource {
  name: string;
  /** Declared size in bytes, known before reading (File.size, Content-Length). Absent when unknown. */
  size?: number;
  /** The signal is advisory: a source that can stop early (fetch) should; File reads cannot. */
  arrayBuffer(signal?: AbortSignal): Promise<ArrayBuffer>;
}

/** Where a file was refused: by its declared size, by the container (JSON size) or by Preflight. */
export type RejectionStage = 'size' | 'container' | 'preflight';

export type InspectorState =
  | { status: 'idle' }
  | { status: 'loading'; fileName: string }
  /**
   * ileSize is always the size of the file the user opened. For a file with Draco or Meshopt geometry, uffer holds the
   * PLAIN GLB decoded from it (preview, analysis, optimization and comparison all use it), originalBuffer the bytes as
   * opened (identity, download) and compression says which codec was decoded.
   */
  | { status: 'ready'; fileName: string; fileSize: number; scene: Object3D; model: ParsedModel; buffer: ArrayBuffer; originalBuffer?: ArrayBuffer; compression?: Compression }
  | { status: 'invalid'; fileName: string; fileSize: number | null; errors: string[] }
  | { status: 'blocked'; fileName: string; fileSize: number; references: ExternalReference[]; buffer: ArrayBuffer }
  /**
   * Refused by a hard safety limit before the loader or any decoder ran. The buffer is deliberately NOT kept, so no
   * analysis worker can be started for it.
   */
  | { status: 'rejected'; fileName: string; fileSize: number | null; stage: RejectionStage; violations: Violation[]; errors: string[]; references: ExternalReference[] }
  /** Buffer is kept when the container was valid, so analysis can still explain a failed load. */
  | { status: 'error'; fileName: string; fileSize: number | null; message: string; buffer: ArrayBuffer | null };

type Listener = (state: InspectorState) => void;

export type PreviewVariant = 'original' | 'optimized';

/** The optimized copy, parsed for preview. Owned (and released) by the controller, like the original. */
export interface OptimizedPreview {
  fileName: string;
  fileSize: number;
  scene: Object3D;
  model: ParsedModel;
  buffer: ArrayBuffer;
}

/** The version on screen: `bytes` are plain GLB bytes; `fileSize` is the size of the file as the user knows it (opened or produced). */
export interface ShownSource {
  kind: 'original' | 'copy';
  variant: PreviewVariant;
  bytes: ArrayBuffer;
  fileName: string;
  fileSize: number;
}

type PreviewListener = (variant: PreviewVariant, optimized: OptimizedPreview | null) => void;

export interface ControllerOptions {
  timers?: Timers;
  readDeadlineMs?: number;
  parseDeadlineMs?: number;
  /** Decodes compressed geometry (a worker in the app). Without it a compressed file is shown as not decoded. */
  decompress?: DecompressRunner;
  decompressDeadlineMs?: number;
}

interface Request {
  id: number;
  source: FileSource;
  resolve(): void;
}

/**
 * Owns the load lifecycle AND the lifetime of every model it produces.
 *
 * - One load slot. A new request aborts the running one and replaces any waiting one, so only the newest request is
 *   ever started (requests made in the same turn are coalesced).
 * - The slot is held until the underlying read or parse settles or its deadline passes, so reads/parses cannot pile up.
 * - Only the newest request may become the active state. Models are released exactly once, by this class only:
 *   when replaced, when produced by a superseded or timed-out parse, and on dispose(). Viewers merely show and hide.
 */
export class InspectorController {
  private latest = 0;
  private state: InspectorState = { status: 'idle' };
  private readonly listeners = new Set<Listener>();
  private readonly slot: ParserSlot;
  private readonly timers: Timers;
  private readonly readDeadlineMs: number;
  private readonly parseDeadlineMs: number;
  private readonly decompress: DecompressRunner | null;
  private readonly decompressDeadlineMs: number;
  private pending: Request | null = null;
  private running = false;
  private active: AbortController | null = null;
  private disposed = false;
  private optimized: OptimizedPreview | null = null;
  private variant: PreviewVariant = 'original';
  private readonly previewListeners = new Set<PreviewListener>();

  constructor(parse: GltfParser, options: ControllerOptions = {}) {
    this.timers = options.timers ?? realTimers;
    this.readDeadlineMs = options.readDeadlineMs ?? limitValue('readDeadlineMs');
    this.parseDeadlineMs = options.parseDeadlineMs ?? limitValue('parseDeadlineMs');
    this.decompress = options.decompress ?? null;
    this.decompressDeadlineMs = options.decompressDeadlineMs ?? limitValue('decompressDeadlineMs');
    this.slot = new ParserSlot(parse, { timers: this.timers, releaseLate: (model) => this.release(model.scene) });
  }

  /** Notifies when the parser slot changes state (for example an abandoned parser finally finishing). */
  subscribeSlot(listener: (state: SlotState) => void): () => void {
    return this.slot.subscribe(listener);
  }

  get slotState(): SlotState {
    return this.slot.state;
  }

  /** Test and diagnostics only: how many underlying parsers ran at once, at most. */
  get parserStats(): { active: number; maxActive: number } {
    return this.slot.stats;
  }

  getState(): InspectorState {
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- optimized copy preview -------------------------------------------------------------------------------------------
  getOptimized(): OptimizedPreview | null {
    return this.optimized;
  }
  getVariant(): PreviewVariant {
    return this.variant;
  }
  /**
   * The version on screen as plain bytes (R12.1, R12.2): the Optimized_Copy's buffer while the copy is shown, otherwise the
   * Original's plain buffer. It only reads slots that already exist, so it holds no bytes of its own. Null without an open model.
   */
  shownSource(): ShownSource | null {
    if (this.state.status !== 'ready') return null;
    if (this.variant === 'optimized' && this.optimized) {
      return { kind: 'copy', variant: 'optimized', bytes: this.optimized.buffer, fileName: this.optimized.fileName, fileSize: this.optimized.fileSize };
    }
    return { kind: 'original', variant: 'original', bytes: this.state.buffer, fileName: this.state.fileName, fileSize: this.state.fileSize };
  }
  /** The scene that should be on screen: the original, or the optimized copy when that variant is selected. */
  displayedScene(): Object3D | null {
    if (this.state.status !== 'ready') return null;
    return this.variant === 'optimized' && this.optimized ? this.optimized.scene : this.state.scene;
  }
  subscribePreview(listener: PreviewListener): () => void {
    this.previewListeners.add(listener);
    return () => this.previewListeners.delete(listener);
  }

  /**
   * Parse the optimized copy for preview WITHOUT replacing the original. It uses the same parser slot, so it counts
   * towards the one-parser limit. The result is owned by this controller; it is released by clearOptimized(), by opening
   * another file, or by dispose().
   */
  async attachOptimized(buffer: ArrayBuffer, fileName: string, signal?: AbortSignal): Promise<OptimizedPreview> {
    const originalAtStart = this.state;
    const generation = this.latest;
    if (originalAtStart.status !== 'ready') throw new Error('There is no open model to compare with.');
    const lease = await this.slot.acquire(signal);
    const parsed = await lease.parse(buffer, this.parseDeadlineMs, signal);
    if (this.disposed || this.latest !== generation || this.state.status !== 'ready' || signal?.aborted) {
      this.release(parsed.scene); // the model it belonged to is gone: nobody else will release this
      throw new AbortedError();
    }
    this.clearOptimized();
    this.optimized = { fileName, fileSize: buffer.byteLength, scene: parsed.scene, model: parsed, buffer };
    this.emitPreview();
    return this.optimized;
  }
  /** Release the optimized copy (exactly once) and show the original. */
  clearOptimized(): void {
    const old = this.optimized;
    if (!old) return;
    this.optimized = null;
    this.variant = 'original';
    this.emitPreview(); // displays switch away from it first
    this.release(old.scene);
  }
  setVariant(variant: PreviewVariant): void {
    if (variant === this.variant || (variant === 'optimized' && !this.optimized) || this.state.status !== 'ready') return;
    const hidden = this.variant === 'optimized' ? this.optimized!.scene : this.state.scene;
    this.variant = variant;
    this.emitPreview(); // the display swaps models (keeping the camera) ...
    releaseGpuResources(hidden); // ... then the model that is no longer drawn frees its GPU memory
  }
  private emitPreview(): void {
    for (const l of [...this.previewListeners]) l(this.variant, this.optimized);
  }

  /** Resolves when this request has finished or has been superseded (never rejects). */
  open(source: FileSource): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.disposed) {
        resolve();
        return;
      }
      const id = ++this.latest;
      this.pending?.resolve(); // an older waiting request is superseded
      this.pending = { id, source, resolve };
      this.active?.abort();
      const previous = this.state;
      // Notify first so displays detach the old model before its resources are released.
      this.setState({ status: 'loading', fileName: source.name });
      if (previous.status === 'ready') this.release(previous.scene);
      this.clearOptimized();
      queueMicrotask(() => void this.drain());
    });
  }

  /** End of life: stop displays, release the active model, and make in-flight loads release their own. */
  dispose(): void {
    this.disposed = true;
    this.latest++;
    this.active?.abort();
    this.pending?.resolve();
    this.pending = null;
    const previous = this.state;
    this.setState({ status: 'idle' });
    if (previous.status === 'ready') this.release(previous.scene);
    this.clearOptimized();
    this.listeners.clear();
    this.previewListeners.clear();
  }

  private superseded(id: number): boolean {
    return id !== this.latest;
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending) {
        const request = this.pending;
        this.pending = null;
        if (this.superseded(request.id)) {
          request.resolve();
          continue;
        }
        try {
          await this.run(request);
        } finally {
          request.resolve();
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async run({ id, source }: Request): Promise<void> {
    const name = source.name;
    const declared = source.size;
    if (declared !== undefined && (!Number.isFinite(declared) || declared < 0)) {
      this.setState({ status: 'invalid', fileName: name, fileSize: null, errors: ['The file reports an invalid size.'] });
      return;
    }
    if (declared !== undefined && declared > limitValue('maxFileBytes')) {
      this.reject(name, declared, 'size', [sizeViolation(declared)], []);
      return;
    }

    if (this.slot.state === 'abandoned') {
      // Reading a file only to refuse it would waste memory; say why immediately.
      this.setState({ status: 'error', fileName: name, fileSize: declared ?? null, message: RELOAD_MESSAGE, buffer: null });
      return;
    }
    const abort = new AbortController();
    this.active = abort;
    let buffer: ArrayBuffer;
    try {
      // Raced with the deadline only: the slot is held until the read settles, so reads cannot pile up.
      buffer = await withDeadline(source.arrayBuffer(abort.signal), this.readDeadlineMs, 'Reading the file', { timers: this.timers });
    } catch (error) {
      if (this.active === abort) this.active = null;
      if (this.superseded(id) || error instanceof AbortedError) return;
      const message = error instanceof DeadlineError ? `${error.message} The file was not loaded.` : `The file could not be read: ${describe(error)}`;
      this.setState({ status: 'error', fileName: name, fileSize: declared ?? null, message, buffer: null });
      return;
    }
    if (this.active === abort) this.active = null;
    if (this.superseded(id)) return;

    const fileSize = buffer.byteLength;
    if (fileSize > limitValue('maxFileBytes')) {
      this.reject(name, fileSize, 'size', [sizeViolation(fileSize)], []);
      return;
    }
    const analysis = analyzeGlb(buffer);
    if (analysis.kind === 'invalid') {
      this.setState({ status: 'invalid', fileName: name, fileSize, errors: analysis.errors });
      return;
    }
    if (analysis.kind === 'rejected') {
      this.reject(name, fileSize, 'container', analysis.violations, []);
      return;
    }
    const preflight = preflightContainer(buffer, analysis.container);
    const references = analysis.kind === 'blocked' ? analysis.references : [];
    if (preflight.violations.length > 0) {
      this.reject(name, fileSize, 'preflight', preflight.violations, references);
      return;
    }
    if (analysis.kind === 'blocked') {
      // Never reaches the loader, so none of these addresses is requested.
      this.setState({ status: 'blocked', fileName: name, fileSize, references, buffer });
      return;
    }

    // Compressed geometry is decoded into a plain GLB first; everything below works on the plain bytes.
    let plain = buffer;
    let compression: Compression | undefined;
    if (needsDecompression(analysis.container.json)) {
      const decoded = await this.decode(id, abort, name, fileSize, buffer);
      if (!decoded) return;
      plain = decoded.plain;
      compression = decoded.compression;
    }

    // One underlying parse at a time. Cancelling the wait never frees the slot: only the parser settling does, so
    // abandoned work cannot pile up (see parserSlot.ts).
    this.active = abort;
    let parsed: ParsedModel;
    try {
      const lease = await this.slot.acquire(abort.signal);
      parsed = await lease.parse(plain, this.parseDeadlineMs, abort.signal);
    } catch (error) {
      if (this.active === abort) this.active = null;
      if (this.superseded(id) || error instanceof AbortedError) return;
      const message =
        error instanceof ReloadRequiredError ? RELOAD_MESSAGE
        : error instanceof DeadlineError ? `${error.message} The model was abandoned and released. ${RELOAD_MESSAGE}`
        : `The model could not be loaded: ${describe(error)}`;
      this.setState({ status: 'error', fileName: name, fileSize, message, buffer });
      return;
    }
    if (this.active === abort) this.active = null;
    if (this.superseded(id)) {
      this.release(parsed.scene); // superseded while parsing: it was never shown, nobody else will release it
      return;
    }
    this.setState({
      status: 'ready', fileName: name, fileSize, scene: parsed.scene, model: parsed, buffer: plain,
      ...(compression ? { originalBuffer: buffer, compression } : {}),
    });
  }

  /**
   * Decodes the compressed geometry and checks the plain result again (container and Preflight), so the plain bytes are
   * held to the same limits as any file. Sets the final state itself and returns null when the file cannot go on.
   */
  private async decode(id: number, abort: AbortController, name: string, fileSize: number, original: ArrayBuffer): Promise<{ plain: ArrayBuffer; compression: Compression } | null> {
    const fail = (reason: string) => {
      this.setState({ status: 'error', fileName: name, fileSize, message: `The compressed geometry could not be decoded: ${reason}`, buffer: original });
      return null;
    };
    if (!this.decompress) return fail('decoding is not available in this build.');
    this.active = abort;
    let outcome;
    try {
      outcome = await this.decompress(original, { signal: abort.signal, deadlineMs: this.decompressDeadlineMs });
    } catch (error) {
      if (this.active === abort) this.active = null;
      if (this.superseded(id) || error instanceof AbortedError) return null;
      return fail(describe(error));
    }
    if (this.active === abort) this.active = null;
    if (this.superseded(id)) return null;
    if (!outcome.ok) return fail(outcome.message);
    const plain = outcome.bytes;
    const again = analyzeGlb(plain);
    if (again.kind === 'invalid') return fail(`the decoded file is not valid: ${again.errors.join(' ')}`);
    if (again.kind === 'rejected') { this.reject(name, fileSize, 'preflight', again.violations, []); return null; }
    if (again.kind === 'blocked') return fail('the decoded file refers to external resources.');
    const violations = preflightContainer(plain, again.container).violations;
    if (violations.length > 0) { this.reject(name, fileSize, 'preflight', violations, []); return null; }
    return { plain, compression: outcome.codec };
  }

  private reject(fileName: string, fileSize: number | null, stage: RejectionStage, violations: Violation[], references: ExternalReference[]): void {
    this.setState({ status: 'rejected', fileName, fileSize, stage, violations, errors: violations.map(formatViolation), references });
  }

  /** The only call site of disposeObject3D in the application. */
  private release(scene: Object3D): void {
    disposeObject3D(scene);
  }

  private setState(state: InspectorState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}

function sizeViolation(value: number): Violation {
  return {
    kind: 'exceeds', limit: 'maxFileBytes', value, max: limitValue('maxFileBytes'),
    detail: `The file (${formatLimit('maxFileBytes', value)}) was not read into memory.`,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}