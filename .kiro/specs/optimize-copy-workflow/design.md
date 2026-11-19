# Design Document

## Overview

This feature adds an "Optimize a copy" workflow to GLB Inspector and fixes a parse concurrency defect that the workflow depends on.

The workflow takes the loaded GLB, runs a short allow-list of conservative cleanups (resize chosen textures, dedup, prune) in Web Workers, re-inspects the result with the existing preflight and analysis, compares measured before and after numbers, lets the user preview Original or Optimized in the single viewport, and downloads the copy under a distinct filename. The original bytes are never modified.

Everything below was written after reading the real code (`controller.ts`, `gltfParse.ts`, `analysisSession.ts`, `safety/*`, `analysis/worker*.ts`, `viewer.ts`, `modelBinding.ts`, `modelSlot.ts`, `dispose.ts`, `main.ts`, `index.html`, `style.css`, `layoutCss.test.ts`, `inspection.ts`, `report.ts`, `vite.config.ts`, `vitest.config.ts`, `package.json`) and after unpacking the real `@gltf-transform/functions@4.5.1` and `ndarray-pixels@5.2.0` packages. Statements about those packages come from reading their published `dist` files and `package.json`. Nothing was executed against them yet (they are not installed), so Section "Verification Spikes" lists what must be confirmed first during implementation.

### Facts about the existing architecture that shape the design

- `InspectorController.drain()` awaits `run()`. `run()` races the parse against `parseDeadlineMs` with `withDeadline`. When the deadline fires, `run()` returns, `drain()` continues, and the next queued request can call `parse()` while the first parser is still running. That is the defect in Requirement 1. The late result is released through the `abandoned` flag, but concurrency is not bounded.
- The controller is the only caller of `disposeObject3D`. `Viewer` and `ModelSlot` only attach and detach. `disposeObject3D` also closes `ImageBitmap`s, so a disposed model can never be shown again.
- `Viewer.show()` always reframes the camera (`frameBox(box, false, true)`), so a toggle needs a "keep the camera" variant.
- `.app` is a CSS grid with areas `"top" "summary" "tabs" "work"` and rows `auto auto auto minmax(0, 1fr)`. The viewer lives in `.workspace` and `ResizeObserver` only updates renderer size and camera aspect, never the camera pose. `layoutCss.test.ts` asserts the areas string by substring and the sizing chain by rule text.
- The analysis worker (`analysis/worker.ts`) imports `lockdownWorker` first, which replaces `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts` and `WebTransport`. `workerRunner.ts` creates a module worker through `new Worker(new URL(...), { type: 'module' })`, copies the buffer with `slice(0)` and transfers it, and terminates the worker on cancel.
- `AnalysisSession` shows the established pattern for an injected runner, a token that ignores late results, an injectable `Timers`, and a deadline that terminates the worker.
- Hard limits live in `src/safety/limits.ts` (`LIMIT_NAMES`, `HARD_LIMITS`, `limitValue`, `formatLimit`). `docs.test.ts` requires every limit name to appear in `docs/SAFETY.md` with its formatted value.
- The CSP is `worker-src 'self'`, `img-src 'self' data: blob:`, `connect-src 'self' data: blob: ws://localhost:*`. The workflow needs no CSP change: workers are same-origin module workers, previews use blob/data images, and downloads use a blob link exactly as the report export does.

### Facts about the real packages (read from the published files)

| Fact | Evidence | Consequence |
|---|---|---|
| `textureResize` is not exported by `@gltf-transform/functions@4.5.1`. Resizing exists only as an option (`resize`, `resizeFilter`) of `textureCompress` / `compressTexture`. | `dist/index.d.ts` export list and `index.js` contain `textureCompress`, `compressTexture`, `TextureResizeFilter`; no `textureResize`. | The "textureResize" step cannot come from `functions`. See Recorded deviations D1. |
| `textureCompress` takes an optional `encoder` that must be a `sharp` instance. Without it, it uses `ndarray-pixels` (`getPixels`, `savePixels`) and `ndarray-lanczos`. There is no hook to inject a custom resampler. | `_encodeWithNdarrayPixels` in `index.js`; `encoder` doc in `index.d.ts`. | A custom resizer cannot be supplied through the public option. We do the resampling ourselves and only use `core` to put the bytes back. |
| `sharp` is not an optional dependency of `functions`. It is a regular dependency (`^0.35.0`) of `ndarray-pixels@5.2.0`. | `ndarray-pixels/package.json`. | `npm install` will fetch it. This repo already pins `sharp` `0.35.5` as a devDependency, which satisfies the range, so no new native package appears. |
| `ndarray-pixels` selects its implementation by export condition: `node` loads `ndarray-pixels-node.mjs` (imports `sharp`), `default` loads `ndarray-pixels-browser.js` (OffscreenCanvas, no `sharp`). | `ndarray-pixels/package.json` `exports`. | Vite's worker build resolves the browser entry. Vitest runs under Node and would load `sharp` just by importing `functions`. We alias `ndarray-pixels` to a throwing stub in both configs (D3). |
| The browser `ndarray-pixels` decodes with `createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`, draws to an `OffscreenCanvas` 2D context, reads `getImageData`, and encodes with `putImageData` + `convertToBlob`. | `ndarray-pixels-browser.js`. | Confirms the premultiplication hazard on both draw and put. See Resize_Worker. |
| `dedup` defaults: `keepUniqueNames: false`, `propertyTypes` = accessor, mesh, texture, material, skin. With `keepUniqueNames: false` names are ignored when comparing. | `DEDUP_DEFAULTS`, comparisons at `index.js` lines ~1816 to 1891. | We must pass `keepUniqueNames: true` and restrict the types, or two differently named identical materials would merge and a material name would be lost. |
| `prune` defaults: types include node, skin, mesh, camera, primitive, animation, material, texture, accessor, buffer; `keepLeaves: false`, `keepAttributes: false`; solid-colour textures are folded into material factors unless `keepSolidTextures`. | `PRUNE_DEFAULTS`, `PruneOptions`. | Defaults would delete empty nodes (hierarchy change), unused vertex attributes (UV sets, tangents) and replace textures. We pass conservative options. |
| In glTF-Transform, `Texture` corresponds to a glTF image; sampler and `texCoord` live on `TextureInfo`. `WebIO`, `Logger`, `ImageUtils`, `BufferUtils` are exported by `core`. | `core` 4.x API. | `document.getRoot().listTextures()[i]` corresponds to `images[i]` in read order. We assert this by comparing byte lengths before replacing any image. |
| Extensions that are not registered with the IO are dropped on read. | glTF-Transform behaviour. | The pre-rewrite refusal scan is the only guard against silent loss of unsupported content. |

---

## Architecture

```mermaid
flowchart LR
  subgraph Main["Main thread"]
    UI["optimizePanel.ts"] --> OS["OptimizeSession"]
    OS --> RS["ResourceScope"]
    OS --> BM["BudgetMeter"]
    OS --> C["InspectorController (model owner)"]
    C --> PS["ParserSlot"]
    C --> V["Viewer (show / hide only)"]
  end
  OS -- "image bytes (transfer)" --> RW["Resize_Worker x N (N <= maxConcurrentResizes)"]
  OS -- "GLB copy + resized images (transfer)" --> TW["Transform_Worker"]
  OS -- "output copy (transfer)" --> AW["Analysis worker (existing)"]
  TW --> TM["Transform_Module (pure)"]
  TM --> GT["@gltf-transform/core + functions (dedup, prune)"]
```

Pipeline, in the order the user sees it:

1. Plan (main thread, no allocation proportional to file size): derive the texture rows from the original JSON, validate Max_Dimension inputs, compute the effective per-image limits, estimate the aggregate memory, refuse early if over budget.
2. Scan (Transform_Worker): run the refusal scan. Nothing is rewritten if it finds Unsupported_Content.
3. Resize (Resize_Worker pool): one task per image that needs shrinking, at most `maxConcurrentResizes` in flight.
4. Transform (Transform_Worker): apply resized images, then dedup, then prune, then write the GLB.
5. Verify (main thread plus the existing analysis worker): preflight the output, parse it for preview through the controller's parser slot, run the existing analysis, run the semantic preservation checks, build the comparison.
6. Present: Original/Optimized toggle, comparison, validation result, download.

New files (all under `src/` unless noted):

| File | Responsibility | DOM or Inspector imports |
|---|---|---|
| `parserSlot.ts` | Load slot held until the underlying parser settles; abandoned cap | none (uses `safety/abortable`, `safety/limits`) |
| `optimize/transform/*` | The reusable Transform_Module | none (only `@gltf-transform/*` and files in the same folder) |
| `optimize/textureUsage.ts` | Pure derivation of texture rows, slot roles, image sharing, effective limits | none |
| `optimize/resample.ts` | Pure `fitDimensions`, `resampleRgba` | none |
| `optimize/resizeCore.ts` | Pure `resizeImage(codec, request)` with an injected codec; hazard checks and round-trip verification | none |
| `optimize/resizeWorker.ts` | Worker entry; OffscreenCanvas codec; capability self-test | worker globals only |
| `optimize/transformWorker.ts` | Worker entry for the Transform_Module | worker globals only |
| `optimize/protocol.ts` | Message types shared by workers and runner | none |
| `optimize/budget.ts` | `estimateOptimizeMemory`, `BudgetMeter` | none |
| `optimize/resources.ts` | `ResourceScope` (release-once registry) | none |
| `optimize/session.ts` | `OptimizeSession` orchestrator (states, progress, cancel, deadline, pool) | none (runner and controller injected) |
| `optimize/runner.ts` | Real worker factory, analogous to `analysis/workerRunner.ts` | `Worker` |
| `optimize/semantics.ts` | Independent semantic preservation checks over two GLB JSON documents | none |
| `optimize/compare.ts` | Comparison_Report builder and honest labels | none |
| `optimize/fileName.ts` | `optimizedFileName` | none |
| `ui/optimizePanel.ts` | DOM for the Optimize_Panel | DOM (uses `ui/dom.ts`) |
| `scripts/verify-optimize.mjs` | Browser checks | harness |

Modified files: `controller.ts`, `modelBinding.ts`, `viewer.ts`, `dispose.ts`, `main.ts`, `index.html`, `style.css`, `layoutCss.test.ts`, `safety/limits.ts`, `docs/SAFETY.md`, `README.md`, `docs/KIRO_CONTRIBUTIONS.md`, `package.json`, `package-lock.json`, `vite.config.ts`, `vitest.config.ts`, `scripts/fixtures.mjs`, `scripts/generate-samples.mjs`, `scripts/check-dist.mjs`, `THIRD_PARTY_NOTICES.md` (regenerated), `.kiro/steering` if present.

---

## Components and Interfaces

The sections (a) to (i) below specify each component and its interface. They follow the order of the pipeline: (a) the parser slot in the controller, (b) the Transform_Module, (c) the Resize_Worker, (d) the optimization worker and orchestrator, (e) the aggregate budget and hard limits, (f) the Optimize panel layout, (g) the preview, (h) re-inspection and comparison, (i) download.

## (a) Parser slot fix in the controller

### Design

A new class `ParserSlot` owns the right to run an underlying parse. It has three states.

```ts
// src/parserSlot.ts
export type SlotState = 'free' | 'held' | 'abandoned';

export const RELOAD_MESSAGE =
  'A previous model is still being processed and cannot be stopped from here. Reload the page to continue.';

export class ReloadRequiredError extends Error {
  constructor() { super(RELOAD_MESSAGE); this.name = 'ReloadRequiredError'; }
}

export interface ParserSlotOptions {
  timers?: Timers;
  /** Called for a result that arrives after nobody is waiting for it (superseded or abandoned). */
  releaseLate(model: ParsedModel): void;
}

export class ParserSlot {
  constructor(parse: GltfParser, options: ParserSlotOptions);
  get state(): SlotState;
  /** Resolves when the slot is free. Rejects with AbortedError (signal) or ReloadRequiredError (abandoned). */
  acquire(signal?: AbortSignal): Promise<SlotLease>;
}

export interface SlotLease {
  /**
   * Start the one underlying parse. The caller may stop waiting (deadline, abort) but the slot stays held
   * until the parser settles. Rejects with DeadlineError / AbortedError / the parser's own error.
   */
  parse(buffer: ArrayBuffer, deadlineMs: number, signal?: AbortSignal): Promise<ParsedModel>;
}
```

Rules, each one an enforced invariant of the class:

1. `parse()` is only ever called on a lease obtained when `state === 'free'`. Obtaining the lease sets `state = 'held'` synchronously, before the first `await`, so two callers in the same tick cannot both pass.
2. The state returns to `'free'` only in the `then`/`catch` handlers of the underlying parser promise. Neither a deadline nor an abort changes it (Requirement 1.1).
3. The slot starts its own watchdog timer with the parse deadline when the parse starts. If the timer fires while the parser has not settled, the state becomes `'abandoned'` (1.2, 1.3). This is independent of the caller, so a superseded parse that never settles also becomes abandoned instead of blocking forever.
4. While `'abandoned'`, `acquire()` rejects immediately with `ReloadRequiredError` (1.4). Waiters queued while the state was `'held'` are rejected the same way at the moment of abandonment. Because nothing new can start, there can never be more than one abandoned parser (1.6); the cap is documented by `maxAbandonedParsers` in the limits module and asserted by the property tests.
5. When an abandoned (or superseded) parser finally settles, the slot calls `releaseLate(model)` for a fulfilled result, moves to `'free'`, and resolves queued waiters (1.5). A rejected parser also frees the slot.
6. Timers are injectable (`Timers` from `safety/abortable.ts`), so tests never wait in real time.

### Controller changes

- `InspectorController` constructs `new ParserSlot(parse, { timers, releaseLate: (m) => this.release(m.scene) })`. The existing `abandoned` flag and the inline `parsing.then(...)` are removed; the slot does that job.
- `run()` replaces `const parsing = this.parse(buffer)` + `withDeadline(...)` with:

```ts
let lease: SlotLease;
try {
  lease = await this.slot.acquire(abort.signal);       // waits while an earlier parse is still running
  parsed = await lease.parse(buffer, this.parseDeadlineMs, abort.signal);
} catch (error) {
  if (this.superseded(id) || error instanceof AbortedError) return;
  const message =
    error instanceof ReloadRequiredError ? RELOAD_MESSAGE
    : error instanceof DeadlineError ? `${error.message} The model was abandoned and released. ${RELOAD_MESSAGE}`
    : `The model could not be loaded: ${describe(error)}`;
  this.setState({ status: 'error', fileName: name, fileSize, message, buffer });
  return;
}
```

- A load request made while the slot is `'abandoned'` still reads the file (the read step is unchanged and has its own deadline) and then fails at `acquire`. To avoid reading a file only to refuse it, `run()` checks `slot.state === 'abandoned'` before the read and goes straight to the error state with the Reload_Message and `buffer: null`.
- The `error` state shows the Reload_Message with a "Reload page" button (`location.reload()`), wired in `main.ts` `renderOverlay`. When the abandoned parser later settles, the controller emits a slot notification (`subscribeSlot`) and `main.ts` shows a toast "The earlier model finished. You can open files again." The error overlay keeps its message until the user opens a file, which now succeeds (1.5).
- `open()` still coalesces: only the newest request starts. Requests that arrive while the parse of an older request is still running wait in `acquire` (abortable by a newer request), so the "newest wins" behaviour is unchanged.
- The optimized-copy preview parse (section g) uses the same `ParserSlot`, so it is bounded by the same invariant.

### Clarification of Requirement 1.2

A parse that is superseded (the user opened another file) and then exceeds its deadline has no caller left to report a failed load. It still becomes the single Abandoned_Parser, and the next load request gets the Reload_Message. This is consistent with 1.2 to 1.6 and is not a deviation.

### Regression test

`src/parserSlot.test.ts` and an addition to `controller.concurrency.test.ts` use a counting parser:

```ts
function countingParser() {
  let active = 0, max = 0, started = 0;
  const pending: Array<{ resolve(): void; reject(e: unknown): void }> = [];
  const parse: GltfParser = () => new Promise((resolve, reject) => {
    active++; started++; max = Math.max(max, active);
    pending.push({
      resolve: () => { active--; resolve(parsedOf(new Group())); },
      reject: (e) => { active--; reject(e); },
    });
  });
  return { parse, stats: () => ({ active, max, started }), pending };
}
```

Three named scenarios assert `max === 1`:
- Sequential: five loads, each settled before the next.
- Rapidly repeated: twenty `open()` calls in one turn, then in separate turns while the first parse is pending; settle parses one at a time.
- Deadline-expired: the first parse never settles; fire the fake timers; assert the state is `error` with the Reload_Message, call `open()` three more times and assert `started === 1`; then settle the stuck parse and assert the next load starts and `max === 1`.

A model-based fast-check property (Property 1 and 2 below) runs random sequences of `open`, `settle(i)`, `fireTimers`, `tick` against the controller and asserts the same invariants after every step.

---

## (b) Transform_Module

### Location and boundary

`src/optimize/transform/` contains: `index.ts` (public API), `scan.ts`, `glbIO.ts` (small GLB header/JSON reader of its own), `supported.ts`, `apply.ts`, `report.ts`, `types.ts`. It imports only `@gltf-transform/core`, `@gltf-transform/functions`, `@gltf-transform/extensions` and its own files. It has its own tiny GLB reader instead of importing `src/glb.ts` so FurnishAR can copy the folder as is. A test reads every `.ts` file in the folder and fails on any import specifier outside that set and on the identifiers `document`, `window`, `Worker`, `OffscreenCanvas`, `HTMLElement`, `createImageBitmap`. The tests also run in Vitest's default Node environment, which has none of those globals.

### Dependencies and pinned versions

`package.json` gets exact versions, no `^` or `~`:

```json
"@gltf-transform/core": "4.5.1",
"@gltf-transform/extensions": "4.5.1",
"@gltf-transform/functions": "4.5.1"
```

`extensions` is imported directly (to register extension classes with the IO), so it must be a direct dependency; the requirements name only `core` and `functions` (D2). A smoke test asserts the three versions match `/^\d+\.\d+\.\d+$/` and are identical to each other. `package-lock.json` is regenerated and `THIRD_PARTY_NOTICES.md` regenerated with `npm run notices`.

### Browser compatibility and bundling

- `core` `WebIO` is the browser-safe IO (no `fs`). It is used inside the Transform_Worker. All three packages are ESM with `"sideEffects": false`, so importing only `dedup` and `prune` lets Rollup drop the rest.
- `functions` imports `ndarray-pixels` at module top level. Under Node's export condition that loads `sharp`; under the browser condition it loads the OffscreenCanvas implementation. Neither is wanted: our module never calls `getPixels` or `savePixels`. Both `vite.config.ts` (`resolve.alias`, which also applies to the worker build) and `vitest.config.ts` alias `ndarray-pixels` to `src/optimize/transform/stubs/ndarray-pixels.ts`, which exports `getPixels` and `savePixels` that throw "not available in this build". Effects: `sharp` can never enter the bundle, the canvas premultiplication path of `textureCompress` can never run, and tests do not load a native binary. `scripts/check-dist.mjs` gains a check that no file in `dist/` contains the strings `sharp` native loader markers (`@img/sharp`) or `ndarray-pixels-node`.
- `optimizeDeps.include` in `vite.config.ts` gains the three `@gltf-transform` packages. The existing comment explains why: otherwise Vite discovers them late in dev mode and reloads the page on first run.
- Required platform APIs: `Uint8Array`, `TextDecoder`, `DataView`. No DOM. The worker also needs module workers (already required by the analysis worker).

### Public API

```ts
// src/optimize/transform/types.ts
export type TransformName = 'textureResize' | 'dedup' | 'prune';

export interface ResizedImage {
  bytes: Uint8Array;                         // PNG or JPEG, produced by the Resize_Worker
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

export interface TransformOptions {
  dedup: boolean;
  prune: boolean;
  /** Replacement bytes keyed by glTF image index. Applied first. Empty or absent = no resize. */
  resizedImages?: ReadonlyMap<number, ResizedImage>;
}

export interface UnsupportedItem {
  kind: 'extension' | 'required-extension' | 'image-mime' | 'external-uri' | 'compressed-data' | 'structure';
  name: string;          // for example "KHR_draco_mesh_compression" or "image/webp"
  where: string;         // JSON pointer such as "/meshes/0/primitives/0/extensions"
}

export type TransformError =
  | { kind: 'invalid-glb'; message: string }
  | { kind: 'unsupported-content'; message: string; items: UnsupportedItem[] }
  | { kind: 'no-operations'; message: string }
  | { kind: 'transform-failed'; message: string };

export interface PropertyCounts {
  nodes: number; meshes: number; primitives: number; materials: number;
  textures: number; accessors: number; animations: number;
}

export interface TransformReport {
  applied: TransformName[];                 // in the order they ran
  inputBytes: number;
  outputBytes: number;
  before: PropertyCounts;                   // counted from the parsed input document
  after: PropertyCounts;                    // counted from the written output document
  resizedImages: Array<{ index: number; fromBytes: number; toBytes: number; fromSize: [number, number]; toSize: [number, number] }>;
  library: { core: string; functions: string };
}

export type TransformResult =
  | { ok: true; output: Uint8Array; report: TransformReport }
  | { ok: false; error: TransformError };          // no `output` property exists on failure

export function optimizeGlb(input: Uint8Array, options: TransformOptions): Promise<TransformResult>;
export function scanGlb(input: Uint8Array): { ok: true } | { ok: false; error: TransformError };
```

`optimizeGlb` never throws for expected failures. Unexpected exceptions from the library are caught and returned as `transform-failed`; no partial bytes are ever returned.

### Pre-rewrite refusal scan (`scanGlb`)

The scan reads only the container and the JSON chunk with the module's own reader; it never instantiates `WebIO` or a `Document`, so "before rewriting any data" is true by construction. `optimizeGlb` calls `scanGlb` first and returns its error without touching the library.

The scan refuses, naming each item and where it was found (first 20 items, then "and N more"):

- `extensionsRequired` entries not on the allow-list.
- `extensionsUsed` entries not on the allow-list.
- Any key under any `extensions` object, at any depth, that is not on the allow-list, even if it was not declared in `extensionsUsed`. (glTF-Transform would silently drop it.)
- Compressed geometry or textures: `KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_texture_basisu`, `EXT_texture_webp`, `EXT_texture_avif`. These are covered by the rules above and are also named in the message with the reason ("cannot be decoded or re-encoded safely here").
- Any image whose MIME type is not `image/png` or `image/jpeg`, or whose `uri` is not a `data:` URI or a `bufferView` reference. External `buffers[].uri` and `images[].uri` are refused as `external-uri`.
- Structures the library cannot round-trip faithfully are listed in the allow-list notes below and refused if present.

Supported extension allow-list (`supported.ts`): each entry is registered with the IO using the matching class from `@gltf-transform/extensions` and has a fixture in the test suite that proves it round-trips:

```ts
export const SUPPORTED_EXTENSIONS = [
  'KHR_materials_unlit', 'KHR_materials_emissive_strength', 'KHR_materials_ior',
  'KHR_materials_specular', 'KHR_materials_clearcoat', 'KHR_materials_sheen',
  'KHR_materials_transmission', 'KHR_materials_volume',
  'KHR_materials_variants', 'KHR_texture_transform', 'KHR_lights_punctual', 'KHR_mesh_quantization',
] as const;
```

The list is deliberately short. `EXT_mesh_gpu_instancing`, `KHR_materials_pbrSpecularGlossiness`, and every other extension are refused in this version; adding one later means adding the class registration, a fixture, and a semantic-preservation case. The implementation must confirm each class name exists in `@gltf-transform/extensions@4.5.1` before the entry is kept (Verification Spikes).

### Transform order and options

Order is fixed: `textureResize` (apply), then `dedup`, then `prune`. Resized bytes are applied first so images that become identical after shrinking can merge in `dedup`; `prune` last removes whatever the earlier steps orphaned. Only selected steps run. If nothing is selected and `resizedImages` is empty, the result is `no-operations` (the writer would otherwise return a rewritten file with no benefit).

```ts
// textureResize step: module-local (no functions export exists)
async function applyResizedImages(doc: Document, images: ReadonlyMap<number, ResizedImage>): Promise<void> {
  const textures = doc.getRoot().listTextures();
  for (const [index, r] of [...images].sort(([a], [b]) => a - b)) {
    const texture = textures[index];
    if (!texture) throw new Error(`Image ${index} does not exist.`);
    const size = ImageUtils.getSize(r.bytes, r.mimeType);
    if (!size || size[0] !== r.width || size[1] !== r.height) throw new Error(`Image ${index} does not have the reported size.`);
    texture.setImage(r.bytes).setMimeType(r.mimeType);
  }
}

await doc.transform(...steps);   // steps built in the fixed order
const dedupStep = dedup({
  propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.TEXTURE, PropertyType.MATERIAL],
  keepUniqueNames: true,         // identical content with different names is NOT merged
});
const pruneStep = prune({
  propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.MATERIAL, PropertyType.TEXTURE],
  keepLeaves: true,              // no node is deleted: hierarchy and names stay
  keepAttributes: true,          // UV sets, tangents, colours stay even if unused by materials
  keepSolidTextures: true,       // textures are not replaced by factors
  keepExtras: true,              // anything carrying extras is kept
});
```

Before replacing any image the apply step checks that `textures[index].getImage()?.byteLength` equals the byte length of the image the orchestrator extracted for that index from the original; a mismatch aborts with `transform-failed` (this guards the assumption that texture order equals image order).

`Skin`, `Node`, `Camera`, `Animation`, `Primitive`, `Buffer` are not in either `propertyTypes` list, so those are never removed or merged. Items that `dedup` or `prune` remove are, by definition, duplicates or unreferenced, and the semantic checks (section h) report them as "removed unreferenced items" rather than as changes.

### Determinism, input safety, logging

- The module reads `input.slice()` (a private copy) so library views of the input can never alias the caller's array (3.9). A test hashes the input before and after every outcome.
- No `Date`, `Math.random`, or iteration over unordered collections without sorting. Resized images are applied in ascending index order. `Logger` is set to `Verbosity.SILENT` so no environment-dependent text is produced.
- Two runs on the same bytes and options must give identical output (3.8). A test also checks this across two fresh `WebIO` instances. The writer includes a generator string with the library version; it is constant for a pinned version. Equality between Node and browser output is not required and is not claimed.

### Errors

`invalid-glb`: bad magic, wrong version, chunk lengths that do not fit, missing or non-JSON first chunk, JSON that is not an object with `asset.version === "2.0"`. No `output` field exists on any error variant (3.6).

---

## (c) Resize_Worker

### Division of work

Canvas is used for the part only a browser can do: decoding PNG/JPEG and encoding PNG/JPEG. The resampling arithmetic is done by a pure function in plain JS on the raw RGBA bytes. This avoids `drawImage` scaling, whose filter and premultiplied-alpha arithmetic differ between browsers (D5).

```ts
// src/optimize/resample.ts (pure)
export function fitDimensions(w: number, h: number, max: number): { width: number; height: number; changed: boolean };
export type ResampleMode = 'color' | 'data';
export function resampleRgba(src: Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number, mode: ResampleMode): Uint8ClampedArray;
```

- `fitDimensions`: if `max >= max(w, h)` returns the original size and `changed: false` (4.3). Otherwise the longer side becomes exactly `max`, the other side is `Math.max(1, Math.round(other * max / longer))` (4.4). Both are integers.
- `resampleRgba` is an area-average (box) filter, which for downscaling only is a convex combination of source texels, so every output channel lies between the minimum and maximum of the source channel. It is deterministic and uses `Float64` accumulators.
  - `'color'` mode (base colour, emissive, sheen/specular colour): RGB are averaged weighted by alpha (straight-alpha correct, no dark fringes), alpha is averaged on its own.
  - `'data'` mode (normal, occlusion, metallic-roughness, clearcoat roughness and the like): the four channels are averaged independently with equal weights. No weighting, no colour-space conversion, no renormalisation. (Averaging unit normals shortens them slightly; that is a known property of any mip-style downscale and is not corrected here.)
- Filtering is in the stored (sRGB-encoded or raw) value space. No linearisation is applied in either mode. This matches "no colour-space conversion" in Requirement 4.7 and is stated in the user documentation.

### Premultiplication hazards and how they are handled

| Hazard | Where it bites | Handling |
|---|---|---|
| `createImageBitmap` default colour-space conversion applies an embedded ICC profile and changes values. | Any decode. | Always pass `{ premultiplyAlpha: 'none', colorSpaceConversion: 'none' }` (the same options `ndarray-pixels` uses). |
| A 2D canvas stores premultiplied pixels. `drawImage` of a pixel with alpha < 255 loses RGB precision; alpha 0 loses RGB entirely. `getImageData` un-premultiplies, so values read back can differ by more than 1 and are browser-dependent. | Decode path (draw then read) and encode path (`putImageData` then `convertToBlob`). | (1) Decode draws at natural size only, never scaled. (2) The pixel array is scanned once: `hasAlpha = any(a < 255)`. (3) Data maps with `hasAlpha` are not resized (kept unchanged with the reason "has transparency that a canvas would corrupt in a packed or normal map"). (4) Colour maps with alpha are resized; only the alpha channel and the RGB of pixels with alpha = 255 are held to the tolerance, because RGB under transparency is not visible. (5) Every encoded result is verified by the round trip below. |
| `convertToBlob` re-encodes; JPEG is lossy. | Encode. | Keep the source format (PNG stays PNG, JPEG stays JPEG at quality 0.92 recorded in `resizeTolerances.ts`). A result that is not smaller than the source bytes is discarded ("re-encoding would not make it smaller"). |

Round-trip verification (`resizeCore.ts`): after encoding, the worker decodes its own output with the same codec path, then compares it with the pixels it intended to write. Tolerances live in `src/optimize/resizeTolerances.ts` and are imported by both the worker and the tests so the recorded values cannot drift:

```ts
export const TOLERANCE = {
  png:  { alphaMaxAbs: 0, opaqueChannelMaxAbs: 0 },        // lossless: exact on alpha and on pixels with alpha 255
  jpeg: { channelMeanAbs: 2, channelMaxAbs: 16 },          // lossy: opaque only, compared as mean and max over all channels
} as const;
```

If the check fails, that image is kept unchanged and reported (D6), never written with damaged data. Browsers that implement `getImageData` un-premultiplication differently cannot produce a silently wrong file; they produce "kept original" results with a reason.

### Classification of textures as colour or data

`textureUsage.ts` walks the material JSON (core slots and the supported extensions' texture slots) and records the role of every texture reference:

- colour: `baseColorTexture`, `emissiveTexture`, `sheenColorTexture`, `specularColorTexture`
- data: everything else (`normalTexture`, `occlusionTexture`, `metallicRoughnessTexture`, `clearcoatTexture`, `clearcoatRoughnessTexture`, `clearcoatNormalTexture`, `sheenRoughnessTexture`, `specularTexture`, `transmissionTexture`, `thicknessTexture`)

An image used by both a colour and a data slot is treated as data (the stricter rule). An image no material references is treated as data.

### Shared images (Requirement 4.8)

glTF textures point at images. Several textures can share one image. `textureUsage.ts` produces `ImageUsage[]`:

```ts
export interface ImageUsage {
  imageIndex: number;
  mimeType: 'image/png' | 'image/jpeg' | string;
  width: number | null; height: number | null;      // from sniffImage (headers only), no decode
  byteLength: number;
  textureIndices: number[];                         // all textures that use this image
  role: 'color' | 'data';
}
export function effectiveMaxDimensions(usage: ImageUsage[], perTexture: ReadonlyMap<number, number>): Map<number, number>;
```

`effectiveMaxDimensions` returns, per image, the minimum of the values set on its textures; images with no value set are absent from the map (4.2). The panel shows, for each texture of a shared image, "Shares its image with Texture 3, Texture 5. The smallest value (512) is applied to the shared image." and marks the non-binding inputs.

### Capability check (Requirement 4.9)

Two layers, both with an injectable environment so they are unit tested:

1. Synchronous: `typeof Worker`, `typeof OffscreenCanvas`, `typeof createImageBitmap` on the main thread. If any is missing the reason names it.
2. Worker self-test, run once when the panel is first expanded with a ready model: a probe Resize_Worker decodes a built-in 2x2 PNG with known pixels through `createImageBitmap` -> `OffscreenCanvas` -> `getImageData` -> `convertToBlob` and replies `ready` or `unsupported` with the failing step. The probe is terminated immediately. The result is cached for the session.

Until the probe answers, resize inputs are disabled with "Checking whether this browser can resize images..." On failure the inputs stay disabled with "Resizing is unavailable: <reason>", and cleanup-only optimization (dedup, prune) remains available.

### Worker protocol

```ts
// src/optimize/protocol.ts
export type ResizeRequest = {
  type: 'resize'; id: number; imageIndex: number; mimeType: 'image/png' | 'image/jpeg';
  bytes: ArrayBuffer;                   // transferred
  maxDimension: number; mode: ResampleMode;
  declared: { width: number; height: number };   // from the header sniff; the worker verifies the decode matches
};
export type ResizeReply =
  | { type: 'decoded'; id: number; width: number; height: number }                       // so the main thread can account real memory
  | { type: 'result'; id: number; imageIndex: number; bytes: ArrayBuffer; mimeType: string; width: number; height: number; fromBytes: number; toBytes: number }
  | { type: 'unchanged'; id: number; imageIndex: number; reason: string }                // safe skips, not errors
  | { type: 'error'; id: number; message: string };
```

The worker imports `lockdownWorker` first (same as the analysis worker). It checks the declared pixel count against `maxResizeImagePixels` before decoding, checks that the decoded size equals the declared size, closes the `ImageBitmap` in a `finally`, drops references to the pixel arrays before replying, and never keeps state between tasks.

---

## (d) Optimization worker and orchestrator

### States

```ts
export type OptimizeState =
  | { status: 'idle' }
  | { status: 'refused'; reason: string; violations: Violation[] }                    // budget or unsupported content, nothing started
  | { status: 'running'; stage: string; completedSteps: number; totalSteps: number; texturesDone: number; texturesTotal: number; fraction: number }
  | { status: 'done'; result: OptimizeResult }
  | { status: 'failed'; message: string }
  | { status: 'cancelled' }
  | { status: 'timed-out'; deadlineMs: number };
```

`OptimizeSession` follows `AnalysisSession`: injected runner and timers, `subscribe`, a token that ignores late replies, `start(request)`, `cancel()`, `discard()`. `start()` while `running` returns `false` and changes nothing (6.11). `bind(controller)` subscribes to the controller: any transition to `loading` (a different model is being opened) calls `cancelAndDiscard()` (6.12), which stops a running job and releases the Optimized_Copy.

### Runner interface (what tests fake)

```ts
export interface WorkerLike { postMessage(msg: unknown, transfer?: Transferable[]): void; terminate(): void; onmessage: ((e: MessageEvent) => void) | null; onerror: ((e: ErrorEvent) => void) | null; }
export interface OptimizeRunner {
  createResizeWorker(): WorkerLike;
  createTransformWorker(): WorkerLike;
  startAnalysis: StartAnalysis;                      // existing type from analysisSession.ts
}
```

### Step plan and progress

`totalSteps = 1 (scan) + R (resize tasks) + 1 (transform) + 1 (verify: preflight, preview parse, analysis, semantics)`, where R is the number of images that actually need shrinking. `fraction = completedSteps / totalSteps` and `texturesDone / texturesTotal` is shown beside it. Both only change on a real reply, never on a timer, so the bar cannot run ahead of work (6.5, 4.10). During the verify step the existing analysis progress (`AnalysisProgress.fraction`) is mapped into the last step's slice of the bar.

### Bounded concurrency

A pool of `min(maxConcurrentResizes, R)` Resize_Workers. Each worker takes the next task from a queue when it is idle; a worker never has two tasks. `maxConcurrentResizes` is read from `limitValue(...)` only. Pool size and in-flight count are exposed to tests through the fake runner.

### Deadlines

Two layers, both on injected `Timers`:
- `optimizeDeadlineMs` for the whole run.
- `resizeTaskDeadlineMs` per resize task, so a single stuck decode fails quickly with a message naming the texture, instead of consuming the whole run.

When either fires: bump the token, terminate every worker, release all handles, set `timed-out` (whole run) or `failed` (one task). Late messages are ignored because the token no longer matches.

### Resource handles

`ResourceScope` is a small registry. Everything that holds memory outside the JS heap or can leak is registered the moment it is created:

```ts
export interface Releasable { release(): void }
export class ResourceScope {
  track<T extends Releasable>(handle: T): T;
  /** Releases every tracked handle exactly once, in reverse creation order. Idempotent. */
  releaseAll(): void;
  get liveCount(): number;
}
```

Handle kinds: each Resize_Worker, the Transform_Worker, the verification analysis handle (its `cancel()` terminates its worker), the preview model (release = `controller.clearOptimized(token)`), transferred buffers that the main thread still holds (release = drop the reference), and download object URLs (release = `URL.revokeObjectURL`). `releaseAll()` runs in `finally` of the run and on every terminal path (done keeps only the output buffer and the preview model, which are re-tracked in a longer-lived "result scope"; failed, cancelled, timed-out and refused release everything). The Original buffer is not a handle: the controller owns it.

`ImageBitmap`s only exist inside Resize_Workers and are closed in `finally` there; terminating a worker frees anything left.

### Message flow

1. Main: `buffer.slice(0)` copy -> `transformWorker.postMessage({ type: 'scan', buffer }, [buffer])`.
2. Transform_Worker: `scanGlb`. Replies `scan-ok` or `scan-refused` with items. On refusal: `refused`, workers released, no resize started.
3. Main extracts each image to resize from the original (slice from the BIN chunk or data URI; this is a copy of at most that image) and posts one `resize` task per image to the pool.
4. After all images answered, Main posts `{ type: 'transform', buffer: copyOfOriginal, options, images }` to the Transform_Worker (transfer).
5. Transform_Worker runs `optimizeGlb`, replies with `{ output, report }` (transfer) or `{ error }`.
6. Main runs the verify step (section h).

Failure of any step maps to `failed` with the module's message (for example "Unsupported content: KHR_materials_pbrSpecularGlossiness at /materials/2/extensions").

---

## (e) Aggregate budget and new hard limits

### New entries in `src/safety/limits.ts`

Appended to `LIMIT_NAMES` (so the existing sort order of violations is unchanged) and `HARD_LIMITS`:

| Name | Value | Unit | Rationale |
|---|---|---|---|
| `maxOptimizeMemoryBytes` | 1024 MiB | bytes | Aggregate of original, worker copies, working document, output, image processing and both preview models. Conservative ceiling; typical product models are far below. |
| `maxConcurrentResizes` | 2 | count | Each resize holds the encoded image, the decoded pixels, a resampled copy and the encoded result at once. |
| `maxResizeImagePixels` | 16,777,216 | pixels | Per-image decoded size cap for resizing (4096 x 4096). Larger images are listed but cannot be resized here. |
| `maxOptimizeTextures` | 256 | count | Bounds the texture table and the number of resize tasks. Above it, only dedup and prune are offered. |
| `resizeTaskDeadlineMs` | 30,000 | ms | One image must not hold a worker for the whole run. |
| `optimizeDeadlineMs` | 180,000 | ms | Whole run including the verification analysis (which keeps its own 45 s limit). |
| `maxAbandonedParsers` | 1 | count | Documents the cap enforced by `ParserSlot`. |

`docs/SAFETY.md` gets one row per new name with the formatted value, because `docs.test.ts` fails otherwise. `LimitInfo.unit` already supports `bytes`, `count`, `pixels` and `ms`.

### Estimate before starting (Requirement 6.2)

`estimateOptimizeMemory` is pure and uses only measured file facts: `fileBytes`, preflight estimates (`decodedTextureBytes`, `vertices`, `indices`), the image header sizes from `sniffImage`, and the plan.

```ts
export interface MemoryEstimate {
  total: number;
  parts: {
    originalHeld: number;          // controller keeps the original buffer
    transformCopies: number;       // copy posted to the worker + the module's defensive copy
    workingDocument: number;       // parsed document, roughly the geometry share of the file
    output: number;                // written GLB, never larger than input + header overhead; counted as 1 x fileBytes
    resizeWorkingSets: number;     // sum of the largest min(R, maxConcurrentResizes) per-image working sets
    verification: number;          // output copy for the analysis worker + decoded textures it creates
    previews: number;              // original preview (retained) + optimized preview
  };
}
// per-image working set = encodedBytes + 2 x (w*h*4) decoded/getImageData + 2 x (dw*dh*4) resampled/ImageData + encodedBytes
// preview = decodedTextureBytes + vertices*48 + indices*4
```

If `decodedTextureBytes`, `vertices` or `indices` is `null` (indeterminate, for example compressed data), the start is refused with "cannot be estimated". If `total > limitValue('maxOptimizeMemoryBytes')` the state becomes `refused` with a message stating both numbers using `formatLimit`: "Estimated working memory 1.3 GiB exceeds the limit of 1 GiB. Choose fewer or smaller textures, or optimize a smaller file." Estimates are labelled as estimates; they never appear in the Comparison_Report.

### Actual usage during processing (Requirement 6.3)

`BudgetMeter` tracks live bytes by category from real events: the file size, each posted copy (`byteLength` of the transferred buffer), each received buffer, and each in-flight resize working set computed from the real decoded size in the worker's `decoded` message. After every event `check()` compares the sum with the limit and throws `LimitExceededError` (existing class, `Violation` with `limit: 'maxOptimizeMemoryBytes'`). The session catches it, terminates all workers, releases everything, and sets `failed` with `formatViolation`. Memory inside a worker cannot be read directly; the meter relies on byte lengths and real pixel dimensions, which is why `decoded` is sent before resampling starts.

---

## (f) Optimize panel layout

### Grid change

```css
.app {
  grid-template-areas: "top" "summary" "tabs" "work" "optimize";
  grid-template-rows: auto auto auto minmax(0, 1fr) auto;
}
.optimize { grid-area: optimize; min-width: 0; margin: 0 .75rem .75rem; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
.optimize__toggle { display: flex; width: 100%; min-height: 2.75rem; /* header is the disclosure button */ }
.optimize[data-open="true"] .optimize__body {
  height: clamp(8rem, 30dvh, 20rem);   /* fixed when open: only the open/closed state changes the viewer size */
  min-height: 0; overflow: auto; overscroll-behavior: contain; contain: layout paint;
}
```

- The existing assertion `.app` contains `grid-template-areas: "top" "summary" "tabs" "work"` still holds as a prefix substring. `layoutCss.test.ts` gains cases for the new area, the `auto` fifth row, `min-width: 0` on `.optimize`, and a fixed (non-`max-height`) body height.
- Height budget at the smallest desktop height (`min-height: 600px`): top bar about 58 px, summary about 46 px, tabs hidden, collapsed header 44 px, expanded body 30dvh = 180 px. The `work` row keeps about 272 px, above the viewer's `min-height: 15rem` (240 px). A browser check asserts the viewer rect height stays at least 240 px with the panel open at 600 px window height.
- The panel is a sibling of `.workspace`, so the mobile rule `.workspace > * { display: none }` does not hide it. Under 900 px the app is `height: auto`, the panel flows after the workspace, and its body is `max-height: 70dvh` with its own scroll.
- Header markup follows the disclosure pattern:

```html
<section id="optimize" class="optimize" aria-labelledby="optimize-title" data-open="false">
  <h2 id="optimize-title" class="optimize__heading">
    <button type="button" id="optimize-toggle" class="optimize__toggle" aria-expanded="false" aria-controls="optimize-body">Optimize a copy</button>
  </h2>
  <div id="optimize-body" class="optimize__body" hidden></div>
</section>
```

### Effect on the viewer and the camera

Expanding or collapsing changes only the height of the `work` row. `Viewer`'s `ResizeObserver` calls `resize()`, which updates renderer size and camera aspect, not position or target. So the camera pose is unchanged (the existing `__viewerDebug.camera()` hook proves it). The perspective projection keeps vertical field of view, so the model keeps its size and the horizontal extent changes only by the aspect ratio. The panel body never resizes while it runs because the height is fixed when open: progress text, the texture table and the result section scroll inside it.

### Inspector accordions

`.panel--inspector` keeps `contain: layout paint; overflow: hidden` and the `.tabpanel` scroll container. The new panel does not touch them. A browser check opens and closes several finding cards and the Optimize panel in turn and asserts the viewer canvas rect changes only on the Optimize panel toggle (by the expected delta) and never on accordion actions, and that the camera pose is identical throughout.

### Contents of the open panel

Rendered by `ui/optimizePanel.ts` with the existing `el`/`clear` helpers from `ui/dom.ts`, as a pure function of an `OptimizePanelModel` (so it is testable in jsdom):

1. Status line (`role="status"`, `aria-live="polite"`): "Load a model first" when the controller is not `ready`; "Waiting for the analysis of the original to finish" until `AnalysisState` is `done` (D7); refusal and failure messages.
2. Cleanup: checkboxes "Remove duplicate data (dedup)" and "Remove unused data (prune)", each with one sentence on what it keeps (names, hierarchy, extras, UV sets, tangents are preserved).
3. Textures table: caption "Textures", columns Texture (name or index, role colour/data, shared-with), Current size, Max dimension (a `type="number"` input with a visible label, `min=1`, integer), Result (empty until that image's resize completes; then "2048 x 2048 to 1024 x 1024, 3.1 MiB to 0.8 MiB" or "Kept original: reason"). Invalid input shows a `.field-error` and `aria-invalid="true"` like the Budgets dialog.
4. Actions: "Optimize a copy" button (disabled until something is selected and inputs are valid), "Cancel" (only while running).
5. Progress: `<progress>` plus "Step 3 of 7, 2 of 5 textures".
6. Result (after `done`): comparison table, semantic preservation list, validation outcome, Preview toggle (radiogroup), "Download optimized copy", "Discard copy".
7. Out-of-scope note: plain text "Geometry simplification, UV repair and topology repair are not available." (text, not a control).

Keyboard: every control is a native button, input or checkbox in DOM order. Focus moves to Cancel when a run starts, back to the Optimize button on cancel/failure, and to the result heading (`tabindex="-1"`) on completion.

---

## (g) Preview of the optimized copy

### Ownership and the single rendered model

The controller stays the only owner and the only caller of `disposeObject3D`. It gains a second owned slot:

```ts
export type PreviewVariant = 'original' | 'optimized';
export interface OptimizedPreview { fileName: string; fileSize: number; scene: Object3D; model: ParsedModel; buffer: ArrayBuffer }

class InspectorController {
  attachOptimized(buffer: ArrayBuffer, fileName: string): Promise<OptimizedPreview>; // parse through ParserSlot, never replaces the original
  getOptimized(): OptimizedPreview | null;
  clearOptimized(): void;                       // releases the scene exactly once; resets variant to 'original'
  setVariant(v: PreviewVariant): void;          // no-op without an optimized copy
  getVariant(): PreviewVariant;
  displayedScene(): Object3D | null;            // original scene or optimized scene, per variant
  subscribePreview(l: (variant: PreviewVariant, optimized: OptimizedPreview | null) => void): () => void;
}
```

- `open()` (a different model) calls `clearOptimized()` first, in the same notify-then-release order the controller already uses for the old model.
- `dispose()` releases both.
- `bindModelDisplay` shows `controller.displayedScene()` and subscribes to both state and preview changes. It always calls `display.show(scene, { keepCamera })` with `keepCamera: true` for a variant switch and `false` for a new load.
- `ModelSlot` already holds at most one model, and `attach` detaches the previous, so exactly one model root is attached (Requirement 5.6). A new debug hook `__viewerDebug.modelCount()` returns the number of model roots attached to the scene (lights excluded) so the browser check can assert it equals 1 after every toggle.

### Releasing resources of the hidden model (Requirement 5.7)

The hidden model cannot be disposed (it is needed to toggle back, and `disposeObject3D` closes `ImageBitmap`s). Instead, `dispose.ts` gets `releaseGpuResources(root)`: it calls `dispose()` on the unique geometries, materials, textures and skeletons but does not close bitmaps. three.js re-uploads on the next render, so memory on the GPU is freed while the CPU-side data stays. The controller calls it on the model being hidden after a variant switch. `disposeObject3D` is still called only by the controller and only when a model is permanently released. A test asserts: `releaseGpuResources` is called on the hidden model, `disposeObject3D` is not, and toggling back renders (browser check compares a pixel count against the background).

### Camera and lighting consistency

- Lights and the environment belong to the viewer scene, not to either model, so both variants are lit identically.
- `Viewer.show(model, options?: { keepCamera?: boolean })`: when `keepCamera` is true it attaches the model and clears highlight and bounds but skips `frameBox`. The camera pose, `home`, near/far and OrbitControls limits are left alone. If the optimized bounding box differs from the original by more than 1% of the original diagonal (it should not, because no transform touches geometry), a notice in the panel says so and the camera is still not moved.
- The diagnostic override material is set on the scene by `DiagnosticViews`, so the current view mode (Material, Wireframe, Normals, UV) stays active across the toggle. A browser check switches mode, toggles, and asserts the mode button state is unchanged.
- Selection: object selection (`objectsForTarget`) maps to objects in the original scene. While Optimized is shown, selection is cleared and "Frame selection" is disabled, with the viewport label explaining why. Bounds dimension lines use the measurements of whichever variant is shown (the optimized analysis has its own `metrics.bounds`).
- A viewport label `#variant-label` ("Showing: Optimized copy" / "Showing: Original") is added to the `reserved` elements list so dimension annotations avoid it. This makes it impossible to confuse the two models.

### Preview parse safety

The optimized buffer goes through `analyzeGlb` + `preflightContainer` and then `ParserSlot` + `createGltfParser()`, which re-run Layer 1 and 2 and use the blocking `LoadingManager`. If preflight rejects the output or the parse fails, there is no preview and the result is `failed`; download is not offered.

---

## (h) Re-inspection, semantic preservation and comparison

### Re-inspection with the existing machinery

After the Transform_Worker returns bytes:

1. Size: `output.byteLength <= limitValue('maxFileBytes')`.
2. `analyzeGlb(output)` and `preflightContainer(output, container)`; any violation fails the run with `formatViolation`.
3. Preview parse through the controller (section g).
4. `startWorkerAnalysis(copyOfOutput, onProgress)` from the existing `analysis/workerRunner.ts`, tracked in the ResourceScope and bounded by `analysisDeadlineMs`. It runs the same Khronos validator and the same metrics code as for the original (Requirement 5.1). `AnalysisSession` is not reused because it is bound to the controller's current file.

The Optimize action stays disabled until the original's `AnalysisState` is `done`, so the baseline exists and nothing is compared with an unknown (D7).

### Semantic preservation checks (`optimize/semantics.ts`)

These run on the JSON of the two GLBs using the existing container parser and accessor reader in `analysis/accessors.ts`. They are independent of glTF-Transform, so they can catch a mistake in the library. Each check returns `preserved`, `changed` (with details) or `not-checked` (with a reason).

| Check | Compared | Notes |
|---|---|---|
| Node names and hierarchy | Depth-first walk from each scene root: ordered list of (name, parent path, child order) | Orphan nodes not reachable from a scene are excluded. |
| Transforms | Effective local matrix of every reachable node, composed from TRS or `matrix` | Tolerance 1e-6 per element, because the library may decompose a `matrix` into TRS. |
| Material names and assignments | For each reachable primitive in walk order: material name and a content signature (factors, alpha mode, double sided, extras, extension keys, texture role + `texCoord` + transform, without image indices) | Unnamed materials compare by signature. |
| Variants | `KHR_materials_variants` names and per-primitive mappings by material signature | |
| Extras | Deep equality of `extras` on scenes, nodes, meshes, materials, cameras, animations | |
| Supported extensions | Output `extensionsUsed` is a subset of the input's and still covers every extension actually referenced | |
| UV sets, normals, tangents, colours, joints, weights | Per reachable primitive: set of attribute semantics and each accessor's `count` and component type | `keepAttributes: true` is what makes this hold. |
| Geometry | Per reachable primitive: FNV-1a digest of POSITION, indices and morph target data | Proves nothing else touched vertex data. |
| Animation | Count; per channel the target node (by path) and property; sampler interpolation; digests of input and output accessors | |
| Removed unreferenced items | Counts and names of materials, meshes, textures, accessors present in the input but unreachable | Reported as information, not as a change. |

Any `changed` result blocks download (D4) and is listed with its details. This is deliberately stricter than Requirement 5.5, because the module's contract is that cleanup never changes content in unexpected ways; a false positive is a bug in the check, not something to wave through.

### Comparison_Report

`compare.ts` is pure. Inputs are two `{ byteLength, Measurements }` pairs; outputs only copy measured values:

```ts
export interface ComparisonRow { id: 'bytes'|'textureBytes'|'textures'|'images'|'meshes'|'validatorErrors'|'validatorWarnings'|'validatorInfos'; label: string; original: number | null; optimized: number | null; change: string }
export interface Comparison { rows: ComparisonRow[]; sizeLabel: 'reduction' | 'unchanged' | 'larger'; headline: string; byteDifference: number; percent: number | null }
```

Sources: byte size is `ArrayBuffer.byteLength` of each file; texture byte size is `Metrics.encodedTextureBytes`; counts are `Metrics.counts.textures/images/meshes`; validator counts are `ValidatorSummary.numErrors/numWarnings/numInfos`. A value that is `null` in the measurements is shown as "not measured", never as 0 and never estimated.

Labels:
- `optimized < original`: `sizeLabel = 'reduction'`, headline "Reduced by 1.2 MiB (38.4%)" with the measured byte difference and a percentage to one decimal.
- `optimized === original`: "Unchanged. The optimized copy is the same size."
- `optimized > original`: "Larger. The optimized copy is 12 KiB (3.1%) bigger." The word "reduction" never appears in these two cases, in the headline, the rows, or the per-texture results.

Download gating is a pure function `canDownload({ originalErrors, optimizedErrors, semantics, outputValid })`. It is false if the optimized copy has more validator errors than the original (the new errors, those whose finding id is not in the original's set, are listed), if any semantic check is `changed`, or if the output failed preflight or parse. In every other case it is true, including when the copy is larger (the user is told it is larger and may still keep it; discarding is offered).

---

## (i) Download

- `optimizedFileName(original)` removes a trailing `.glb` (case-insensitive), strips path separators and control characters, and appends `-optimized.glb`. The result differs from the input for every input, including one that already ends in `-optimized.glb`, which becomes `...-optimized-optimized.glb`. An empty base becomes `model-optimized.glb`.
- Click handler (mirrors the report export in `main.ts`): `new Blob([output], { type: 'model/gltf-binary' })`, `URL.createObjectURL`, an `<a download>` appended, clicked and removed. The URL is registered in the result scope and revoked after 10 s (injectable timer, same value the report export uses) and immediately on `discard()`, on a new model, on `dispose()`, and on a new run, whichever comes first. A set of live URLs is tracked so a test can assert it is empty after each of those events.
- The Original_Copy is never modified or re-encoded; its download is not part of this feature (the file the user opened is theirs).
- The toast says the file was created in this browser and not uploaded, the same wording style as the report export.

---

## Data Models

```ts
interface TextureRow {
  textureIndex: number; name: string | null; imageIndex: number;
  width: number | null; height: number | null; byteLength: number;
  role: 'color' | 'data'; sharedWith: number[];            // other textures using the same image
  maxDimension: number | null;                              // user input, validated integer >= 1
  canResize: boolean; cannotResizeReason: string | null;    // too large, unsupported type, capability missing
  result: null | { state: 'resized'; from: [number, number]; to: [number, number]; fromBytes: number; toBytes: number }
             | { state: 'kept'; reason: string };
}

interface OptimizeRequest {
  fileName: string; original: ArrayBuffer;
  dedup: boolean; prune: boolean;
  maxByTexture: ReadonlyMap<number, number>;
}

interface OptimizeResult {
  output: ArrayBuffer;                 // the Optimized_Copy
  report: TransformReport;             // counted from documents
  comparison: Comparison;              // measured values only
  semantics: SemanticCheck[];
  validation: { originalErrors: number; optimizedErrors: number; newErrors: string[] };
  downloadAllowed: boolean; downloadBlockedReason: string | null;
  fileName: string;                    // optimizedFileName(original)
}
```

---

## Error Handling

| Condition | Where detected | User-visible result | Cleanup |
|---|---|---|---|
| No model, or analysis of original not done | Panel model | Actions disabled with a message | none |
| Invalid Max_Dimension (not an integer, < 1, above `maxImageSide`) | Panel | Field error, Optimize disabled | none |
| Estimate over budget or indeterminate | `estimateOptimizeMemory` | `refused` with estimate and budget | nothing was started |
| Unsupported content | `scanGlb` | `refused` listing items and their locations | scan worker terminated |
| Invalid GLB bytes | `scanGlb` | `failed` "not a valid GLB" | workers terminated |
| Resize unsupported in browser | capability check | Resize inputs disabled with the reason | none |
| Image skipped (alpha hazard on data map, round trip out of tolerance, not smaller, too large) | `resizeCore` | Row result "Kept original: reason"; run continues | none |
| Resize task stuck or errored | per-task deadline, `error` reply | `failed` naming the texture | all workers terminated |
| Actual usage over budget | `BudgetMeter` | `failed` with the violation text | all workers terminated, buffers dropped |
| Whole-run deadline | session timer | `timed-out` message | all workers terminated, buffers dropped |
| Cancel | user | back to `idle` | all workers terminated, buffers dropped |
| Output fails preflight/parse | verify step | `failed` | output dropped, no preview |
| More validator errors than original | compare | Download disabled, new errors listed; preview still available | nothing extra |
| Semantic change | `semantics` | Download disabled, details listed | nothing extra |
| New file opened | controller | Optimization cancelled, copy discarded | everything released |
| Parser abandoned | `ParserSlot` | Reload_Message with Reload button | slot frees when the parser settles |

Late messages from a terminated or superseded worker carry a token that no longer matches and are ignored; a buffer that arrives late is dropped without being kept.

---

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Reflection done before writing the list: criteria 1.1, 1.2, 1.3 and 1.6 are all invariants of one event model, so they are one property (Property 1). Criteria 1.4 and 1.5 are the reject-then-recover behaviour (Property 2). Criteria 4.6 and 4.7 share the resampler and codec fixtures but test different things, so the resampler bounds (Property 9) and the hazard handling (Property 10) are kept apart. Criteria 5.2, 5.3, 5.4 and 5.10 all describe one builder; they collapse into Property 13 (fields and values) and Property 14 (labels). Criteria 6.7, 6.8, 6.10 and 6.12 all end in "every handle released", so they collapse into Property 23 (every ending releases every resource), with Property 20 covering the budget stop (6.3). Criteria that are layout, wording or process facts (2.1, 2.2, 2.3, 2.5, 2.6, 3.1, 3.3, 3.4, 4.1, 4.5, 4.9, 6.4, 6.6, 7.x) are covered by example, smoke or browser tests in the Testing Strategy, not by properties.

### Property 1: Parser concurrency is bounded

For any sequence of load requests, parser settlements, timer firings and ticks applied to a controller with a counting parser, the number of simultaneously active underlying parsers never exceeds 1, the number of abandoned parsers never exceeds 1, and a parser is only started when no earlier parser is unsettled.

**Validates: Requirements 1.1, 1.2, 1.3, 1.6, 1.7**

### Property 2: An abandoned parser rejects loads until it settles, then loading resumes

For any number of load requests made while a parser is abandoned, the parser is not invoked for any of them and each ends in an error state whose message is the Reload_Message; once the abandoned parser settles, the next load request starts a parser and can reach the ready state, and any scene produced by the late parser is released exactly once and never shown.

**Validates: Requirements 1.2, 1.4, 1.5**

### Property 3: Only allow-listed transforms run, in a fixed order

For any subset of {dedup, prune} and any set of resized images, the transforms executed are exactly the selected ones, drawn only from {textureResize, dedup, prune}, in the order textureResize, dedup, prune; when the subset is empty and there are no resized images the result is a `no-operations` error.

**Validates: Requirements 3.2, 3.7**

### Property 4: Transform output is deterministic and leaves the input unmodified

For any supported GLB and any options, running the Transform_Module twice on identical input bytes produces byte-identical output, and the digest of the input byte array is the same before and after the call, whether the call succeeded or failed.

**Validates: Requirements 3.8, 3.9**

### Property 5: Unsupported content is refused before anything is rewritten

For any valid GLB into which an unsupported item is injected (an unlisted extension declared, an unlisted extension key nested at any depth, a compressed-data extension, a non-PNG/JPEG image type, or an external URI), the result is an `unsupported-content` error whose message names the item, and the transform engine is never invoked.

**Validates: Requirements 3.5**

### Property 6: Invalid GLB bytes never produce output

For any byte array that is not a valid GLB (truncated, bad magic or version, inconsistent chunk lengths, non-JSON first chunk), the result is an error and the returned value has no output bytes.

**Validates: Requirements 3.6**

### Property 7: Cleanup preserves content and never adds data

For any supported GLB and any dedup/prune selection, the semantic checks report no `changed` result (node names, hierarchy, transforms, material names and assignments, variants, extras, UV sets, normals, tangents, geometry digests, animation), and for every counted property type the output count is less than or equal to the input count.

**Validates: Requirements 3.2, 3.7**

### Property 8: Dimension fitting

For any positive integer width and height and any positive integer Max_Dimension, `fitDimensions` returns the original size unchanged when Max_Dimension is greater than or equal to the longer side; otherwise the longer side equals Max_Dimension, both sides are integers of at least 1, and the other side differs from the exact proportional value by at most 0.5 pixel.

**Validates: Requirements 4.2, 4.3, 4.4**

### Property 9: Resampling is a bounded, channel-faithful downscale

For any RGBA image and any smaller target size, each output channel value lies between the minimum and maximum of that channel in the source; a constant-colour image stays constant in every channel; and in data mode, changing one channel of the source never changes any other channel of the output. In colour mode the output alpha equals the alpha obtained by resampling the alpha channel alone.

**Validates: Requirements 4.6, 4.7**

### Property 10: Hazardous images are never written damaged

For any image and any codec that premultiplies alpha on draw or put (simulated with 8-bit rounding), a data-map image containing any alpha below 255 is left unchanged with a reason, and an image that is resized has its round trip verified: alpha and opaque-pixel channels are within the recorded tolerance, otherwise the image is left unchanged.

**Validates: Requirements 4.6, 4.7**

### Property 11: Shared images take the smallest requested size

For any assignment of textures to images and any partial map of Max_Dimension values per texture, the effective Max_Dimension of an image is the minimum of the values set on the textures that use it, and an image with no value set on any of its textures has no effective value (so it is left unchanged).

**Validates: Requirements 4.2, 4.8**

### Property 12: No reduction value before a texture's resize completes

For any per-texture state in the panel model, a reduction value is rendered for a texture if and only if that texture's resize result is complete; pending and in-progress textures render none.

**Validates: Requirements 4.10**

### Property 13: The comparison shows exactly the measured values

For any pair of measured files, every row of the Comparison_Report (byte size, texture byte size, texture count, image count, mesh count, validator error, warning and info counts) equals the corresponding value from the file bytes or `Measurements`, and a value that is null in the measurements is shown as not measured rather than as a number.

**Validates: Requirements 5.2, 5.10**

### Property 14: Honest size labelling

For any pair of byte sizes, the comparison is labelled a reduction, and shows the byte difference and percentage, if and only if the optimized size is strictly smaller; otherwise it is labelled unchanged (equal) or larger (greater) and the word "reduction" appears nowhere in the comparison text.

**Validates: Requirements 5.3, 5.4**

### Property 15: Download is allowed only for a valid, faithful copy

For any combination of original and optimized validator error ids, semantic check results and output validity, download is enabled if and only if the optimized copy has no more errors than the original, no semantic check is `changed`, and the output passed preflight and parse; when it has more errors, the new error ids are listed.

**Validates: Requirements 5.5**

### Property 16: One rendered model, owned by the controller

For any sequence of loads, optimizations, toggles, discards and disposals, exactly one model root is attached to the viewer scene and it is the scene of the selected variant, the hidden model is never disposed while the controller holds it, `releaseGpuResources` is applied to the hidden model on each switch, and every scene the controller ever held is disposed exactly once and only by the controller.

**Validates: Requirements 5.6, 5.7**

### Property 17: The download name always differs from the original

For any original file name, `optimizedFileName` returns a name ending in `.glb` that is not equal to the original, contains no path separators or control characters, and every object URL created for a download is revoked by the time the copy is discarded, replaced or disposed.

**Validates: Requirements 5.8**

### Property 18: The original is never modified

For any optimization run and any outcome (done, refused, failed, cancelled, timed out), the digest of the original buffer is unchanged afterwards and the controller state is still `ready` with the same buffer.

**Validates: Requirements 5.9**

### Property 19: Memory estimation is monotone and enforced

For any file and plan, the estimate includes every component of the Resource_Budget, is non-decreasing in file size, in the number of resized images and in their pixel counts, and the start is refused if and only if the estimate exceeds `maxOptimizeMemoryBytes` (or an input to the estimate is indeterminate); the refusal message contains both the estimate and the budget.

**Validates: Requirements 6.1, 6.2**

### Property 20: Actual usage above the budget stops the run

For any run in which reported byte counts push the meter above `maxOptimizeMemoryBytes` at any step, the session ends in `failed`, every worker is terminated, and every Resource_Handle is released.

**Validates: Requirements 6.3**

### Property 21: Progress is monotone and truthful

For any run, the reported fraction is non-decreasing, stays within 0 to 1, reaches 1 only on success, and the count of completed textures never exceeds the total and increases only when a texture's resize reply arrives.

**Validates: Requirements 6.5**

### Property 22: Concurrent resizes never exceed the limit

For any number of resize tasks and any order of worker replies, the number of resize tasks in flight never exceeds `maxConcurrentResizes`, and no worker holds two tasks.

**Validates: Requirements 6.9**

### Property 23: Every ending releases every resource

For any run ended by completion, failure, cancellation, deadline, budget breach or the loading of a different model, at the end every worker created has been terminated, every tracked Resource_Handle has been released exactly once, no object URL remains un-revoked, the Optimized_Copy is released when the ending is cancellation, failure, timeout or a new model, and a following start is accepted.

**Validates: Requirements 6.7, 6.8, 6.10, 6.12**

### Property 24: A second start is rejected while one is running

For any number of start requests made while an optimization is running, each is rejected, the running optimization is unaffected, and the number of workers created is the same as if the extra requests had not been made.

**Validates: Requirements 6.11**

### Property 25: Actions are disabled without a ready model

For any controller state other than `ready` (idle, loading, invalid, blocked, rejected, error) and for `ready` with the original's analysis not yet done, every optimization action in the panel is disabled and the panel shows a message explaining what is needed.

**Validates: Requirements 2.4**

---

## Testing Strategy

### Dual approach

Unit and example tests cover wiring, UI states, specific fixtures and error messages. Property tests (fast-check 3.23.2, already a devDependency, minimum 100 runs each) cover the properties above. Each property test carries a tag comment `Feature: optimize-copy-workflow, Property N: <title>`.

PBT is not used for: the CSS grid layout, the worker and Chrome integration (browser checks), `package.json` version pinning, the import boundary scan, documentation content, or the OffscreenCanvas codec itself (needs a real browser). Those use example, smoke or browser tests.

### Deterministic fixtures (generated by repository scripts, no network)

Added to `scripts/fixtures.mjs` using `packGlb`, `cubeData` and `pngTools` from the existing scripts:

- `buildOptimizeFixtureGlb()` with: two meshes with identical geometry and identical material content (must merge), two materials with identical content but different names (must not merge), an unused material, an unused texture, an unused mesh, two glTF textures sharing one image, a node tree with names, TRS and `matrix` nodes, extras on node/mesh/material, a second UV set and tangents on one primitive, `KHR_materials_variants`, one animation, `KHR_texture_transform`.
- Closed-form texture images (PNG, built by `pngTools`): a 256 x 128 base colour with an alpha ramp `a(x, y) = round(255 * x / 255)`; a 128 x 128 opaque normal-map-like image with `R = x*2`, `G = y*2`, `B = 255`; a 128 x 128 packed image with every channel a different ramp; a 64 x 64 data map with alpha < 255 (must be kept unchanged). Box-averaged linear ramps are closed-form, so the browser check can compute the expected output without importing TypeScript.
- A small constant baseline JPEG (a few hundred bytes, stored as base64 in the script) for the lossy tolerance case.
- Unsupported-content cases: one generator per refused kind (Draco extension declared, nested unknown extension key, WebP image, external URI, required unknown extension).
- A sample for the UI, `public/samples/optimize-demo.glb` (about 200 KB, a 1024 x 1024 smooth-pattern PNG that compresses well, duplicate materials), generated by `scripts/generate-samples.mjs` and added to the Samples menu.

### Test files

| File | Covers |
|---|---|
| `src/parserSlot.test.ts`, additions to `controller.concurrency.test.ts` | Properties 1 and 2; the three named regression scenarios with `max === 1`; late result released once. |
| `src/optimize/transform/transform.test.ts` | Each transform alone and together; Properties 3 to 7; version pins; import boundary; runs the Khronos validator (already a dependency, runs in Node) on the output of every fixture and asserts no new errors. |
| `src/optimize/resample.test.ts` | Properties 8 and 9. |
| `src/optimize/resizeCore.test.ts` | Property 10 with a fake lossless codec, a fake premultiplying codec and a fake lossy codec; skip reasons; round-trip tolerance. |
| `src/optimize/textureUsage.test.ts` | Property 11; role classification; shared labelling. |
| `src/optimize/session.test.ts` | Properties 18, 20 to 24 using a `FakeWorker` runner and fake timers: progress, cancel at every step, deadline at every step, per-task deadline, concurrency, release balance, second start, new-model cancel, budget breach. |
| `src/optimize/budget.test.ts` | Property 19. |
| `src/optimize/compare.test.ts` | Properties 13, 14, 15. |
| `src/optimize/semantics.test.ts` | Detects each kind of change on hand-mutated outputs (rename a node, move a node, swap a material, drop UV1, drop extras, change an animation value) and accepts identical content. |
| `src/optimize/fileName.test.ts` | Property 17 (name part). |
| `src/modelLifetime.test.ts` additions | Property 16 with a fake display and spies on `disposeObject3D` and `releaseGpuResources`; a source scan asserting only `controller.ts` imports `disposeObject3D`. |
| `src/ui/optimizePanel.test.ts` (jsdom, like `ui.test.ts`) | Collapsed at start; `aria-expanded` toggles; Properties 12 and 25; no simplification/UV/topology controls; native tab order; invalid input error. |
| `src/layoutCss.test.ts` additions | The `optimize` area and fifth row, `min-width: 0`, fixed body height. |
| `src/docs.test.ts` | Existing rule now covers the new limits; new assertions that README and `SAFETY.md` describe the workflow, its limits and out-of-scope items. |

### Browser checks (`scripts/verify-optimize.mjs`, using `browserHarness.mjs`, offline with the canary server)

Each check is reported passed or failed. Checks that need `OffscreenCanvas` fail in a browser without it; they are never skipped silently (7.6).

1. Initial: panel collapsed, `aria-expanded="false"`, no model, actions disabled with the message.
2. Expand with the keyboard (focus the header, press Enter and Space), collapse again; camera pose from `__viewerDebug.camera()` identical before and after; viewer rect height at least 240 px at a 600 px window height.
3. Open the optimize demo sample, wait for analysis `done`, expand, set Max_Dimension on the large texture, choose dedup and prune, run. Assert progress text changes, Cancel exists while running, and the result shows a comparison with the word "reduction" only if the measured sizes say so.
4. Toggle Original/Optimized several times: `__viewerDebug.modelCount()` is 1 every time, camera unchanged, view mode unchanged, canvas not blank (pixel count against the background), variant label correct.
5. Download: hook `createObjectURL` and the anchor click (same technique as `exportReport` in `verify-browser.mjs`), assert the name differs from the original, the blob's SHA-256 equals the digest the page reports for the output, and the URL is revoked after discard.
6. Tolerances: decode the downloaded GLB's textures in the page (`createImageBitmap`, `getImageData`), compare with the closed-form expected ramps within the tolerances from `resizeTolerances.ts` (alpha exact for PNG, opaque channels exact, normal/packed ramps within 1 level of the closed form).
7. Cancel: start, click Cancel at once; assert idle, `__optimizeDebug.liveWorkers() === 0`, no model for the optimized copy.
8. Different model: start a run, open another sample; assert the run is cancelled and the optimized copy is gone.
9. Unsupported content: open a fixture with an unsupported extension; assert the refusal names it and nothing was started.
10. No out-of-scope controls: no interactive element (button, input, select, link) in the panel has an accessible name matching `/simplif|decimat|repair|topolog|uv/i`.
11. Offline: canary server receives 0 requests during the whole script.
12. Accordions: opening and closing findings cards never changes the viewer rect or the camera.
13. Parser slot in the real app: a stalled parse is not reproducible with real files, so this stays a unit test; the browser check only confirms the Reload overlay text exists in the bundle build via the unit-tested module.

`__optimizeDebug` (live worker count, live object URL count, current state name) is read-only and exposed under the same condition as `__viewerDebug` (development or `?debug=1`).

### Commands

`npm test` (Vitest, one pass), `npm run build` (typecheck, Vite build, `check-dist`), `node scripts/verify-optimize.mjs preview` after a build. None of them publishes, pushes or submits anything (7.9).

---

## Recorded deviations

| ID | Requirement text | What the design does instead | Why |
|---|---|---|---|
| D1 | Intro and 3.2: Allowed_Transforms are dedup, prune and textureResize "from @gltf-transform/functions". | `dedup` and `prune` come from `functions`. The resize step is a module-local `applyResizedImages` that writes bytes produced by the Resize_Worker using `core` (`Texture.setImage`, `ImageUtils.getSize`). It is still one of exactly three named, allow-listed steps. | `functions@4.5.1` does not export `textureResize`; resizing exists only inside `textureCompress`, whose fallback uses canvas with premultiplication and offers no hook for a custom resampler. |
| D2 | 3.1: depend on `core` and `functions`. | Also depends on `@gltf-transform/extensions`, pinned to the same exact version. | Extension classes must be registered with the IO or the library drops those extensions on read. `functions` already depends on `extensions`; importing it directly requires declaring it. |
| D3 | Not stated. | `ndarray-pixels` is aliased to a throwing stub in `vite.config.ts` and `vitest.config.ts`. | `functions` imports it at top level; under Node that loads `sharp`, and in the browser it would bundle a canvas path that this design deliberately never uses. The alias keeps `sharp` out of the bundle and tests, and makes the unsafe path impossible to reach. |
| D4 | 5.5: disable download when the copy has more validator errors than the original. | Download is also disabled when any semantic preservation check reports a change, or when the output fails preflight or parse. | The module promises conservative cleanup; a copy that changed names, hierarchy, geometry or assignments is not what the user asked for. |
| D5 | 4.5: the Resize_Worker resizes using canvas or OffscreenCanvas. | OffscreenCanvas is used for decoding and encoding; the resampling arithmetic is a pure function on the `getImageData` pixels. | `drawImage` scaling is browser-dependent and premultiplies; a pure resampler is deterministic, testable in Node, and lets normal and packed maps be averaged without weighting. |
| D6 | 4.6, 4.7: preserve alpha and channels. | An image is left unchanged, with a reason shown on its row, when a data map has any alpha below 255, when the round-trip check fails the recorded tolerance, when re-encoding is not smaller, or when it exceeds `maxResizeImagePixels`. | A canvas cannot guarantee exact values under transparency; leaving the file as it was is the only result that cannot be wrong. |
| D7 | 5.1: validate the Optimized_Copy. | Optimize is disabled until the original's own analysis is `done`. | The comparison needs a measured baseline; without it the only alternatives are an unknown or an estimate. |
| D8 | 6.9: a fixed maximum for concurrent resizes. | Same, plus extra new limits (`maxResizeImagePixels`, `maxOptimizeTextures`, `resizeTaskDeadlineMs`, `maxAbandonedParsers`) and a per-task deadline. | Requirement 6.1 and 6.8 need per-image and per-task bounds to be meaningful. |
| D9 | 2.x: where the Preview_Toggle lives is unspecified. | The toggle is in the Optimize_Panel result section, with a label inside the viewport showing which model is displayed. | Avoids adding a fourth control group to the viewport, which already reserves space for the view modes, actions, selection label and dimension readout. |
| D10 | 4.x: output format is unspecified. | A resized image keeps its source format (PNG stays PNG, JPEG stays JPEG at quality 0.92). WebP, AVIF and KTX2 images make the whole file Unsupported_Content. | Format conversion would be a content change the user did not choose. |

## Verification Spikes (to do first during implementation)

These are unconfirmed assumptions; each is a short, throwaway check, and a failing result changes the design where noted.

1. Install the three pinned packages and confirm that `WebIO`, `Logger`, `ImageUtils`, `dedup`, `prune`, `PropertyType` and the 12 allow-listed extension classes exist at 4.5.1 and that `WebIO.readBinary` / `writeBinary` work in a Web Worker bundled by Vite with the `ndarray-pixels` alias. If a class is missing, remove that extension from the allow-list.
2. Confirm determinism: two `writeBinary` calls on separately read documents give identical bytes in Node and in the worker. If the writer embeds anything variable, normalise it in `glbIO.ts`.
3. Confirm that glTF-Transform texture order equals `images[]` order for GLBs with unused and shared images (the apply step's byte-length guard enforces it at run time either way).
4. Confirm `dedup` with `keepUniqueNames: true` leaves differently named identical materials and meshes separate, and that `prune` with the chosen options removes only unreferenced accessors, meshes, materials and textures.
5. In headless Chrome, measure the actual `getImageData` round-trip error for alpha < 255 and set the JPEG tolerances in `resizeTolerances.ts` from the measurement, not from this document's starting values.
6. Confirm three.js re-uploads geometry, materials and textures (including `ImageBitmap`-backed ones) after `releaseGpuResources` and a later render.
7. Confirm Vite's dev server does not reload the page when the first optimize run loads the new dependencies (the `optimizeDeps.include` entries).

### Spike outcomes (recorded during implementation, 10 November 2026)

These notes were added by the implementation, not by the spec workflow.

- **1.1 API names.** Confirmed in @gltf-transform 4.5.1: `WebIO`, `Logger`, `ImageUtils`, `PropertyType`, `Document`, `BufferUtils` (core), `dedup`, `prune` (functions), and all 12 allow-listed extension classes (`KHRMaterialsUnlit`, `KHRMaterialsEmissiveStrength`, `KHRMaterialsIOR`, `KHRMaterialsSpecular`, `KHRMaterialsClearcoat`, `KHRMaterialsSheen`, `KHRMaterialsTransmission`, `KHRMaterialsVolume`, `KHRMaterialsVariants`, `KHRTextureTransform`, `KHRLightsPunctual`, `KHRMeshQuantization`). `textureResize` does not exist (D1 confirmed). The allow-list is unchanged.
- **1.2 Stub alias.** `ndarray-pixels` is aliased in `vite.config.ts` and `vitest.config.ts`; Vitest needs `server.deps.inline` for `@gltf-transform/*` so the alias applies to their imports. Importing and running `dedup` and `prune` under Vitest works.
- **1.3 Behaviour.** Two writes of equal documents are byte-identical in Node. `listTextures()` order equals the order textures were created (image order). With `keepUniqueNames: true` differently named identical materials and meshes stay separate; identical unnamed accessors merge; `prune` with `keepLeaves` removed only the unreferenced material and kept an empty leaf node. `prune` logs to the console unless the logger is silenced, so the module sets `Logger.Verbosity.SILENT`. Textures with different names but identical bytes are NOT merged by `dedup` with `keepUniqueNames: true` (conservative, intended).
- **1.4 Canvas round trip (Chrome 157).** Opaque PNG exact; PNG with alpha has exact alpha but RGB error up to 16 where alpha >= 8 (255 below alpha 8) because canvas is premultiplied; JPEG is lossy. `src/optimize/resizeTolerances.ts` therefore uses an alpha-weighted RGB bound for PNG and a mean-error bound for JPEG.
- **1.5 Re-upload and dev pre-bundling.** `optimizeDeps.include` now lists the three packages. Re-upload of disposed GPU resources is verified in the browser checks (task 14.4: toggling Original/Optimized repeatedly must keep the canvas non-blank), not by a separate scratch script.