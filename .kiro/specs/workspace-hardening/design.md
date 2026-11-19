# Design Document

## Overview

This design hardens the existing GLB Inspector without changing its architecture. It adds five things: a corrected grid layout, a pure dimension-annotation planner with an SVG/DOM renderer, an optimized header image with a determinate scan line, a resource-safety pipeline (hard limits, preflight, bounded loading, analysis deadline, context-loss recovery), and the matching tests and documents.

Facts found in the current source that drive the design:

- `.app` has `grid-template-rows: auto auto auto minmax(0, 1fr)` but `.mobile-tabs` is `display: none` on desktop. A `display: none` element takes no grid cell, so `.workspace` is auto-placed into the third `auto` row and the `1fr` row stays empty. This is the root cause of the unstable Workspace height. `.tabpanel` also lacks `min-height: 0`.
- `parseGlbContainer` runs `TextDecoder` and `JSON.parse` on the JSON chunk on the main thread, before any limit. The JSON-size gate must therefore live inside the container parser.
- `InspectorController.open` has no size check, no abort, no deadline, and starts a read for every call. `FileSource.arrayBuffer()` takes no signal.
- `AnalysisSession` has no deadline and no retry. `startWorkerAnalysis` already terminates its worker on cancel.
- `measureGlb` decodes images (via the injected `decodeImage`) and runs the validator with no preflight. For `blocked` files the controller still hands the buffer to the analysis, so `blocked` files need protection too.
- `disposeObject3D` calls `Texture.dispose()` but never closes an `ImageBitmap`.
- `Viewer` has no `webglcontextlost` handling; it draws a `Box3Helper` cube and uses a distance factor of 1.15 in `frameBox`.
- `formatLength` drops trailing zeros (`0.6 m`). The new annotations need one fixed precision.
- `sharp` is not installed. `.gitignore` does not exclude `.kiro`.

Scope limits: no second renderer, no change to `SourceModel`, `SceneIndex`, the findings model or the single-owner disposal rule, and no repair or optimization controls.

## Architecture

### Module map

New files are marked `+`, changed files `~`.

```
index.html                         ~ header art slot, context-lost box, readout chip, license-free
vite.config.ts                     ~ removeSourceArtwork() build plugin
package.json                       ~ sharp (exact), scripts: optimize-header-art, notices, postbuild, license field
src/style.css                      ~ named grid areas, scroll containers, header art, dimension overlay
src/main.ts                        ~ sample source, rejected overlay, viewer recreate, scan line, deadline override
src/controller.ts                  ~ size gate, serialised loading, rejected state, abort, deadlines
src/glb.ts                         ~ JSON chunk size gate before decode/parse
src/analysis.ts                    ~ 'rejected' result kind
src/gltfParse.ts                   ~ layer 2 also refuses 'rejected'
src/analysisSession.ts             ~ deadline timer, 'timed-out', retry()
src/analysis/measure.ts            ~ preflight (defence in depth), policy not-ran reasons
src/dispose.ts                     ~ close ImageBitmaps once
src/inspection.ts                  ~ rejected/timed-out handling, 'resource-safety' check
src/report.ts                      ~ 'timed-out' analysis value, limitation text
src/viewer.ts                      ~ context loss, DimensionOverlay, no Box3Helper, framing factor 1.3
src/viewport/boundsOverlay.ts      ~ keeps projectToScreen; boundsAnchors removed
src/ui/inspectorView.ts            ~ retry button, timed-out text
src/ui/summaryView.ts              ~ unchanged logic; handles new status via AnalysisState
+ src/safety/limits.ts
+ src/safety/violation.ts
+ src/safety/preflight.ts
+ src/safety/abortable.ts
+ src/safety/sampleSource.ts
+ src/safety/deadline.ts
+ src/viewport/dimensions.ts
+ src/viewport/dimensionOverlay.ts
+ src/ui/headerScan.ts
+ scripts/optimize-header-art.mjs
+ scripts/generate-notices.mjs
+ scripts/check-dist.mjs
~ scripts/verify-browser.mjs, scripts/fixtures.mjs
+ public/assets/haunted-lab-header-1x.webp, -2x.webp   (generated, committed)
+ docs/SAFETY.md, docs/KIRO_CONTRIBUTIONS.md, docs/SUBMISSION_CHECKLIST.md
+ LICENSE, THIRD_PARTY_NOTICES.md
~ README.md
```

### Load and analysis data flow

```mermaid
flowchart TD
  A[Load Request: picker, drop, sample] --> B[open: newest wins, abort active]
  B --> C{source.size known?}
  C -- "size 0 or not finite" --> INV[invalid]
  C -- "size > maxFileBytes" --> REJ1[rejected: stage size, no read]
  C -- ok or unknown --> D[read with AbortSignal and readDeadlineMs]
  D -- "sample: Content-Length or stream cap exceeded" --> REJ1
  D --> E[analyzeGlb: container, JSON gate, external refs]
  E -- "JSON chunk > maxJsonBytes" --> REJ2[rejected: stage container]
  E -- invalid --> INV
  E -- external refs --> P2[preflight]
  P2 -- violations --> REJ3[rejected: stage preflight, with references]
  P2 -- none --> BLK[blocked, buffer kept]
  E -- ok --> P1[preflight]
  P1 -- violations --> REJ3
  P1 -- none --> F[parse with parseDeadlineMs]
  F --> READY[ready]
  READY --> S[AnalysisSession.begin: deadline timer + worker]
  BLK --> S
  S -- "measureGlb preflight again" --> W[worker result]
  S -- "analysisDeadlineMs" --> TO[timed-out, worker terminated]
```

`rejected` never keeps the buffer, so `AnalysisSession.bind` resets to `idle` for it and no worker is started. Every analysis-dependent check then reads `not-checked` with the policy reason.

## Components and Interfaces

### 1. Layout (Requirement 1)

Pure CSS. `.app` becomes a named-area grid so the Workspace row no longer depends on whether `.mobile-tabs` is displayed.

```css
.app {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-areas: "top" "summary" "tabs" "work";
  grid-template-rows: auto auto auto minmax(0, 1fr);   /* the "tabs" row collapses to 0 on desktop */
  height: 100dvh;
  min-height: 600px;            /* Short Window: the page scrolls instead of crushing the Viewport */
  min-width: 0;
}
.topbar { grid-area: top; }
.summary { grid-area: summary; }
.mobile-tabs { grid-area: tabs; }          /* display:none on desktop; its area row is empty and auto = 0 */
.workspace { grid-area: work; min-height: 0; min-width: 0; }
/* #toast is position:fixed already, so it takes no grid cell. */

.panel { display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; contain: layout paint; }
.tree { flex: 1 1 0; min-height: 0; overflow: auto; scrollbar-gutter: stable; overscroll-behavior: contain; }
.panel--inspector > .tabs, .panel--inspector > .analysis { flex: none; }
.tabpanel { flex: 1 1 0; min-height: 0; overflow: auto; scrollbar-gutter: stable; overscroll-behavior: contain; }
.viewer-pane { min-height: 15rem; min-width: 0; contain: layout paint; }   /* 240 px, Requirement 1.11; was 24rem */
```

Notes:

- The page is allowed to scroll only when the window is shorter than `min-height: 600px`. `body` keeps its default `overflow: auto`.
- `.tree` and `.tabpanel` are the only scroll containers. Accordions (`details`) live inside `.tabpanel`, so opening one changes only the tabpanel's `scrollHeight`, never the grid track sizes. `contain: layout paint` on the panels and Viewport stops content from influencing the tracks.
- The mobile block keeps `.app { height: auto; min-height: 100dvh }`, the `display: block` workspace and the 26 rem / 72 dvh Viewer, so Requirement 1.10 is unchanged. The named areas also hold in the mobile block: `.workspace` stays `display: block` in the `work` area and `.mobile-tabs` becomes `display: flex` in the `tabs` area, so no extra mobile grid rules are needed.
- The `@media (max-width: 1180px)` rule only changes column widths and stays.
- Toolbar text colours already use light text on `rgba(32,33,40,.82)` (about 12:1); the contrast check in the Browser script computes the ratio from computed styles for `.view-mode`, `.btn--dark`, `.selection-label` and `.mode-hint`.

Camera invariance (1.9) holds by construction: inspector rendering never calls the Viewer, and `ResizeObserver` only fires when the Viewport size changes, which the CSS prevents. The Browser script reads the camera through a read-only `window.__viewerDebug` hook that exists only when `import.meta.env.DEV` or `?debug=1` is set.

### 2. Dimension annotations (Requirement 2)

#### 2.1 Pure planner: `src/viewport/dimensions.ts`

No Three.js import. Camera data is passed as plain numbers so fast-check can generate it.

```ts
export type AxisId = 'height' | 'width' | 'depth';
export const AXIS_PRIORITY: readonly AxisId[] = ['height', 'width', 'depth'];

export interface Pt { x: number; y: number }
export interface Rect { left: number; top: number; right: number; bottom: number }   // pixels, Viewport coordinates

export interface ViewState {
  /** Column-major projection * viewMatrixInverse (16 numbers), as Three's Matrix4.elements. */
  viewProjection: readonly number[];
  cameraPosition: readonly [number, number, number];
}

export interface PlanInput {
  bounds: Bounds;                               // measured world-space bounds (analysis/types)
  view: ViewState;
  viewport: { width: number; height: number };
  reserved: readonly Rect[];                    // toolbars, hint, selection label, readout chip
  measureLabel?: (text: string) => { width: number; height: number };   // default: estimateLabel
  previous?: Partial<Record<AxisId, string>>;   // candidate ids of the last frame (hysteresis)
}

export const PLAN = {
  offsetPx: 18,        // fixed screen distance of the dimension line from the bounds edge
  tickPx: 6,           // half length of an endpoint tick
  overshootPx: 4,      // extension line passes the dimension line by this much
  minLinePx: 56,       // hard filter: too short on screen
  safeMarginPx: 8,     // safe rectangle = viewport inset by this
  labelPadPx: 4,       // collision padding between labels and lines
  lineGapPx: 6,        // minimum distance between two dimension lines
  stickyBonus: 0.1,    // hysteresis for the previous frame's candidate
  weights: { outward: 0.5, near: 0.3, length: 0.2 },
} as const;

export interface PlannedDimension {
  axis: AxisId;
  candidateId: string;               // e.g. "height:x1z1:+x"
  value: number;                     // metres, from bounds.size
  text: string;                      // "H 0.740 m"
  edge: [Pt, Pt];                    // projected bounds edge
  line: [Pt, Pt];                    // dimension line (edge offset by PLAN.offsetPx)
  extensionLines: [[Pt, Pt], [Pt, Pt]];
  ticks: [[Pt, Pt], [Pt, Pt]];       // perpendicular, centred on line ends, length 2*tickPx
  label: Rect;                       // centred on the line midpoint
  score: number;
}

export interface DimensionPlan {
  dimensions: PlannedDimension[];    // in AXIS_PRIORITY order, only those placed
  omitted: AxisId[];                 // axes that could not be placed, in priority order
  readout: string | null;            // fallback chip text for the omitted axes, null when none omitted
}

export function formatDimension(axis: AxisId, metres: number): string;     // `${letter} ${metres.toFixed(3)} m`
export function estimateLabel(text: string): { width: number; height: number };  // 7.4 px/char + 16, height 24
export function planDimensions(input: PlanInput): DimensionPlan;
export function rectsIntersect(a: Rect, b: Rect, pad?: number): boolean;
export function segmentIntersectsRect(a: Pt, b: Pt, r: Rect, pad?: number): boolean;
export function segmentDistance(a: Pt, b: Pt, c: Pt, d: Pt): number;
```

Candidates (world space, `min`/`max` from `bounds`):

| Axis | Edges | Outward directions | Count |
|---|---|---|---|
| height | the 4 vertical edges at `(x0|x1, z0|z1)` from `y0` to `y1` | the two horizontal axis directions pointing away from the bounds centre at that corner (`±x`, `±z`) | 4 x 2 = 8 |
| width | the 2 bottom edges along X at `z0` and `z1`, `y = y0` | `-z` for the `z0` edge, `+z` for the `z1` edge | 2 |
| depth | the 2 bottom edges along Z at `x0` and `x1`, `y = y0` | `-x` for the `x0` edge, `+x` for the `x1` edge | 2 |

Per candidate, in order:

1. Project the two edge ends. Project `mid` and `mid + dir * 0.05 * maxSize` to get the screen offset direction `s = normalize(p(mid+dir) - p(mid))`. A projected delta under 1e-3 px (viewing along the direction) rejects the candidate.
2. `line = edge + s * PLAN.offsetPx`; extension lines run from each edge end to the line end plus `overshootPx` along `s`; ticks are perpendicular to the line direction.
3. **Hard filters.** Reject when any of these holds:
   - any projected endpoint (edge or line) has clip `w <= 0`, NDC z outside `(-1, 1)`, or a non-finite coordinate (behind camera, outside the clip volume);
   - any of the 4 line and extension ends, or the label rectangle, lies outside the safe rectangle (viewport inset by `safeMarginPx`);
   - the line is shorter than `max(minLinePx, labelExtentAlongLine + 4 * tickPx)`, where `labelExtentAlongLine = |ux| * w + |uy| * h` for the unit line direction `u`;
   - the label rectangle intersects any `reserved` rectangle.
4. **Soft score** `score = w.outward * outward + w.near * near + w.length * length - hullPenalty + sticky`:
   - `outward = dot(normalize(edgeMid - silhouetteCentre), s)` in `[-1, 1]`, where the silhouette is the convex hull of the 8 projected corners;
   - `near = 1 - (distance(cameraPosition, edgeMidWorld) - dMin) / max(dMax - dMin, 1e-9)` over the axis's candidates;
   - `length = min(lineLength / max(viewport.width, viewport.height), 1)`;
   - `hullPenalty = 1` when the offset line midpoint lies inside the hull (the line would sit on the furniture);
   - `sticky = stickyBonus` when `candidateId === previous[axis]`.

Greedy assignment, for `axis` in `AXIS_PRIORITY`:

```ts
const placed: PlannedDimension[] = [];
for (const axis of AXIS_PRIORITY) {
  const ranked = feasible(axis).sort((a, b) => b.score - a.score || (a.candidateId < b.candidateId ? -1 : 1));
  const pick = ranked.find((c) => !collides(c, placed));
  if (pick) placed.push(pick); else omitted.push(axis);
}
// collides(c, placed): label vs placed labels (pad labelPadPx), label vs placed lines, line vs placed labels,
// line vs placed line (segmentDistance < lineGapPx). Reserved rectangles were already a hard filter.
const readout = omitted.length ? omitted.map(fmt).join(' \u00b7 ') : null;
```

The sort tie-break on `candidateId` makes the plan deterministic. Height is planned first, so with an empty `placed` list it is omitted only when no candidate passes the hard filters (Requirement 2.8).

#### 2.2 Renderer: `src/viewport/dimensionOverlay.ts`

```ts
export class DimensionOverlay {
  constructor(host: HTMLElement /* #bounds-labels */, readoutChip: HTMLElement);
  setBounds(bounds: Bounds | null): void;               // creates/removes SVG + labels
  setVisible(visible: boolean): void;                   // the Bounds toggle; state survives setBounds(...)
  update(input: Omit<PlanInput, 'bounds' | 'previous'>): void;   // plan, diff, write DOM
  readonly lastPlan: DimensionPlan | null;
  dispose(): void;
}
```

- One `<svg class="dim-svg">` sized to the host, one `<g class="dim" data-axis>` per axis with five `<line>` elements (line, 2 extension, 2 ticks), plus one `<span class="bounds-label" data-axis>` per axis (the class name is kept so the Browser script keeps one selector).
- `update` runs in the same animation frame in which the camera or size changed (the Viewer calls it from its render loop after `controls.update()`). It builds a string signature of the plan with coordinates rounded to 0.5 px and writes to the DOM only when the signature changed.
- Omitted axes get `hidden`. The readout chip text is `plan.readout`; the chip is `visibility: hidden` (not `display: none`) when `readout` is null, so its box is always laid out.
- The whole layer is `aria-hidden="true"` with `pointer-events: none` (existing `.bounds-labels` rule) and `.dim-svg` inherits that.
- Colours: lines `#cfc8dc` on the dark Viewport at 1.25 px; label chip keeps the existing white background and `var(--ink)` text.

The readout chip box is a constant reserved rectangle (always laid out), not reserved only when shown. Reserving it only when shown would flip the plan frame to frame (chip shown, so reserved, so everything fits, so chip hidden, so unreserved, so something omitted).

#### 2.3 Viewer changes

- Remove `Box3Helper` and `boundsHelper` from `Viewer` (the selection box in `SelectionOverlay` stays).
- Replace `anchors` and `updateLabels` with a `DimensionOverlay`:

```ts
setBounds(bounds: Bounds | null): void { this.dimensions.setBounds(bounds); }
setBoundsVisible(v: boolean): void { this.boundsVisible = v; this.dimensions.setVisible(v); }
watchReserved(elements: HTMLElement[]): void;   // ResizeObserver on each; recompute rects relative to host; cached
```

- `ViewState` is built from the camera in the render loop: `viewProjection = camera.projectionMatrix * camera.matrixWorldInverse` (two `Matrix4.multiplyMatrices` into a reused matrix), `cameraPosition = camera.position`.
- `watchReserved` caches the rectangles and refreshes them on the observers' callbacks, so no `getBoundingClientRect` call happens per frame. Hidden/shown toggles of the selection label and mode hint change the observed size, so the observer fires.
- `frameBox` distance factor changes from `1.15` to `1.3`, leaving margin for offsets and labels.
- The planner receives plain data only. No model object is touched, so model transforms are unchanged (Requirement 2.10).
- The toggle state lives in the Viewer field `boundsVisible` (already the case), so it survives `setBounds` for a replacement model (2.9).

`projectToScreen` stays in `boundsOverlay.ts` (it is still used by tests and is cheap). `boundsAnchors` and its unit test are removed and replaced by the planner tests.

### 3. Header artwork (Requirement 3)

`scripts/optimize-header-art.mjs` (devDependency `sharp`, installed with `npm install -D -E sharp` so the exact resolved version is pinned in `package.json`):

```js
// usage: npm run optimize-header-art
const SRC = 'public/assets/haunted-lab-header.png';
const SLOT_HEIGHT_CSS_PX = 44;
// 1. sharp(SRC).ensureAlpha().trim({ background: { r:0,g:0,b:0,alpha:0 }, threshold: 1 })   // transparent margins only
// 2. aspect = trimmedWidth / trimmedHeight; width1x = round(44 * aspect)
// 3. write -1x.webp at (width1x x 44) and -2x.webp at (2*width1x x 88): { quality: 82, alphaQuality: 90, effort: 6 }
// 4. exit non-zero when a file is >= 150 KB (153600 bytes) or has no alpha channel
// 5. print the 1x width and height to copy into index.html
```

Markup (inside `.topbar`, after `.topbar__actions` in DOM order so it is last in the tab order and has no focusable content):

```html
<div class="header-art" aria-hidden="true">
  <img src="/assets/haunted-lab-header-1x.webp"
       srcset="/assets/haunted-lab-header-1x.webp 1x, /assets/haunted-lab-header-2x.webp 2x"
       alt="" aria-hidden="true" width="132" height="44" decoding="async" />
  <span class="header-art__scan"></span>
</div>
```

(`132` is a placeholder for the 1x width the script prints; the implementer copies the real value.)

```css
.header-art { position: relative; display: none; flex: none; height: 2.75rem; max-width: 12rem; overflow: hidden; }
.header-art img { display: block; height: 100%; width: auto; }
.header-art__scan { position: absolute; top: 0; bottom: 0; width: 2px; left: calc(var(--analysis-fraction, 0) * 100%);
  background: var(--muted); opacity: 0; transition: left .25s linear, opacity .15s linear; }   /* no keyframes */
.app[data-analysis="running"] .header-art__scan { opacity: .85; }
@media (min-width: 1280px) { .header-art { display: block; } }   /* below 1280 px the title, chip, badge and actions need the row */
@media (prefers-reduced-motion: reduce) { .header-art__scan { transition: none; } }   /* the existing global rule also covers it */
```

`src/ui/headerScan.ts`:

```ts
export function scanLine(analysis: AnalysisState): { active: boolean; fraction: number } {
  return analysis.status === 'running'
    ? { active: true, fraction: Math.min(1, Math.max(0, Number.isFinite(analysis.fraction) ? analysis.fraction : 0)) }
    : { active: false, fraction: 0 };
}
```

`main.ts` calls it in the existing `session.subscribe` handler (including progress ticks) and sets `app.style.setProperty('--analysis-fraction', String(fraction))`. Visibility comes from the existing `data-analysis` attribute, so `done`, `failed`, `cancelled` and `timed-out` hide it. The line is a neutral muted grey, has no text, and no red or amber.

Image load failure: `img.addEventListener('error', () => slot.remove())` in `main.ts`; the header still works.

Build (`vite.config.ts`):

```ts
function removeSourceArtwork(): Plugin {
  let outDir = 'dist';
  return {
    name: 'remove-source-artwork', apply: 'build', enforce: 'post',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    closeBundle() { fs.rmSync(path.join(outDir, 'assets', 'haunted-lab-header.png'), { force: true }); },
  };
}
```

`closeBundle` runs after Vite has copied `public/` to the output directory. `scripts/check-dist.mjs` (npm `postbuild`) fails the build when the source PNG is present in `dist/` or either WebP is missing.

The CSP needs no change: `img-src 'self' data: blob:` already allows the same-origin WebP files.

### 4. Hard limits (Requirement 4)

`src/safety/limits.ts` is the only place with these numbers.

```ts
export type LimitUnit = 'bytes' | 'count' | 'depth' | 'pixels' | 'ms';

export interface HardLimit {
  readonly name: LimitName;
  readonly value: number;
  readonly unit: LimitUnit;
  readonly rationale: string;
}

export type LimitName =
  | 'maxFileBytes' | 'maxJsonBytes' | 'maxNodes' | 'maxNodeDepth' | 'maxVertices' | 'maxIndices'
  | 'maxRenderedTriangles' | 'maxInstancesPerNode' | 'maxImageSide' | 'maxDecodedTextureBytes'
  | 'readDeadlineMs' | 'parseDeadlineMs' | 'analysisDeadlineMs';

const MiB = 1_048_576;
const def = (name: LimitName, value: number, unit: LimitUnit, rationale: string): HardLimit => Object.freeze({ name, value, unit, rationale });

export const HARD_LIMITS: Readonly<Record<LimitName, HardLimit>> = Object.freeze({
  maxFileBytes:           def('maxFileBytes', 100 * MiB, 'bytes', 'Largest file read into memory; the browser copies it several times (read, worker copy, validator).'),
  maxJsonBytes:           def('maxJsonBytes', 16 * MiB, 'bytes', 'The JSON chunk is decoded and parsed on the main thread; parse time and memory grow with its size.'),
  maxNodes:               def('maxNodes', 50_000, 'count', 'Node traversal and object creation run on the main thread.'),
  maxNodeDepth:           def('maxNodeDepth', 512, 'depth', 'Keeps recursive loaders and traversals away from the call-stack limit.'),
  maxVertices:            def('maxVertices', 3_000_000, 'count', 'Bounds the geometry buffers uploaded to the GPU.'),
  maxIndices:             def('maxIndices', 12_000_000, 'count', 'Bounds index buffers (about 48 MB as 32-bit).'),
  maxRenderedTriangles:   def('maxRenderedTriangles', 20_000_000, 'count', 'Node reuse and instancing multiply triangles; bounds draw cost.'),
  maxInstancesPerNode:    def('maxInstancesPerNode', 100_000, 'count', 'EXT_mesh_gpu_instancing can declare huge counts cheaply.'),
  maxImageSide:           def('maxImageSide', 8192, 'pixels', 'Typical WebGL MAX_TEXTURE_SIZE floor on desktop; larger images fail or exhaust memory.'),
  maxDecodedTextureBytes: def('maxDecodedTextureBytes', 512 * MiB, 'bytes', 'Sum of width*height*4*4/3 per texture reference; a small PNG can decode to hundreds of MiB.'),
  readDeadlineMs:         def('readDeadlineMs', 30_000, 'ms', 'A read that has not finished is treated as failed.'),
  parseDeadlineMs:        def('parseDeadlineMs', 60_000, 'ms', 'The main-thread loader promise is abandoned after this time.'),
  analysisDeadlineMs:     def('analysisDeadlineMs', 45_000, 'ms', 'The analysis worker is terminated after this time.'),
});

export const limitValue = (name: LimitName): number => HARD_LIMITS[name].value;
export const formatLimit = (l: HardLimit): string;   // "100 MiB", "50,000", "8,192 px", "45 s"
```

Nothing in `settings.ts` imports `limits.ts`, and `loadBudgets`/`saveBudget` only know the four Budget keys, so stored values cannot reach a limit (Requirement 4.2). The Budgets dialog note gains one sentence: "Safety limits are fixed and separate from these budgets."

The decoded-texture estimate is counted per texture reference, a deliberately conservative reading: for each image, `w * h * 4 * 4/3 * max(1, number of glTF textures that list the image)`. Unreferenced images count once because the analysis decodes every image.

`src/safety/violation.ts`:

```ts
export interface Violation {
  kind: 'exceeds' | 'indeterminate';
  limit: LimitName;
  value: number | null;          // measured or estimated; null for 'indeterminate'
  max: number;                   // the limit value
  detail: string;                // human reason, e.g. "image 3 declares 20000 x 20000 px" or "KTX2 image 2"
}
export class LimitExceededError extends Error { constructor(readonly violation: Violation) { super(formatViolation(violation)); } }
export function formatViolation(v: Violation): string;       // names limit, value, max, and "This safety limit is separate from the Budgets."
export function rejectionReason(violations: Violation[]): string;   // "Skipped for safety: <first>[ and N more]."
```

### 5. Preflight (Requirement 6)

`src/safety/preflight.ts` is pure and has no DOM or Three.js import.

```ts
export interface PreflightEstimates {
  nodes: number; maxDepth: number | null; vertices: number | null; indices: number | null;
  renderedTriangles: number | null; maxInstances: number | null;
  maxImageSide: number | null; decodedTextureBytes: number | null;
}
export interface PreflightResult { violations: Violation[]; estimates: PreflightEstimates }

export function preflightGlb(
  json: Record<string, unknown>,
  byteLength: number,                                  // whole file, defence in depth against maxFileBytes
  bytesOfImage: (imageIndex: number) => Uint8Array | null,
  jsonBytes?: number,                                  // JSON chunk length when known
): PreflightResult;
```

Algorithm, linear in the JSON size, never allocating in proportion to a declared count:

1. File and JSON size against `maxFileBytes` and `maxJsonBytes`.
2. `nodes.length > maxNodes` is reported and the traversal is skipped (the typed array below is sized by the checked node count only).
3. Iterative DFS over `scenes[*].nodes` and every node with no parent, using a `Uint8Array(nodeCount)` colour array (0 white, 1 on path, 2 done). A back edge to a node on the path is a cycle: stop, and report `kind: 'exceeds'`, `limit: 'maxNodeDepth'`, `value: depthAtDetection`, `detail: 'The node graph contains a cycle'`. Depth over `maxNodeDepth` reports `exceeds`. Per-node multiplicity (root-to-node path count, DP over the DFS post-order, saturating at `Number.MAX_SAFE_INTEGER`) feeds the triangle total.
4. Meshes: per primitive, read `accessors[attributes.POSITION].count` and `accessors[indices].count`. A count that is missing, non-integer, negative or not finite is `indeterminate` (`detail: 'accessor N has no usable count'`). A primitive with `KHR_draco_mesh_compression`, or whose accessors use a bufferView with `EXT_meshopt_compression`, is `indeterminate`. Vertices and indices are summed over unique primitives; triangles per primitive follow mode 4 (`n/3`), 5 and 6 (`n-2`), others 0, with `n = indices count ?? POSITION count`.
5. Rendered triangles = `sum over nodes with a mesh of multiplicity * instances * trianglesOfMesh`, where `instances` comes from the first `EXT_mesh_gpu_instancing` attribute accessor's `count` (missing is `indeterminate`; above `maxInstancesPerNode` is `exceeds`).
6. Images: for each `images[i]`, `bytes = bytesOfImage(i)`. `null`, a failed sniff, a missing width or height, an unsupported MIME type (`image/ktx2`, anything not PNG, JPEG or WebP), or a texture with `KHR_texture_basisu` is `indeterminate` for `maxDecodedTextureBytes`. Otherwise `side = max(w, h)` against `maxImageSide`, and the aggregate decoded estimate is added up as described in section 4. Header sizes come from the existing `sniffImage`, which reads a few header bytes and never decodes pixels.
7. At most 20 violations are returned, ordered by `LimitName` declaration order.

`bytesOfImage` is built by the caller from the existing `resolveBuffers` and `imageBytes` helpers, which return subarray views (no copy) except for `data:` URIs, whose size is bounded by `maxJsonBytes`.

Callers: the controller (after `analyzeGlb`, before `parse`) and `measureGlb` (see section 8).

`glb.ts`: `parseGlbContainer(buffer, opts = { maxJsonBytes: limitValue('maxJsonBytes') })` checks `first.length > opts.maxJsonBytes` after the chunk-structure checks and before `TextDecoder`. The failure variant gains an optional field:

```ts
| { ok: false; errors: string[]; violations?: Violation[] }
```

`analyzeGlb` gains `{ kind: 'rejected'; violations: Violation[] }` (returned when the container parser reports violations). `createGltfParser` rejects with the violation text for that kind (layer 2), so even a direct caller cannot reach `GLTFLoader` with an oversized JSON chunk.

### 6. Bounded loading (Requirements 5, 7)

#### FileSource

```ts
export interface FileSource {
  name: string;
  size?: number;                                         // File.size; undefined for samples
  arrayBuffer(signal?: AbortSignal): Promise<ArrayBuffer>;
}
```

`openFile(file)` in `main.ts` passes `size: file.size` and `arrayBuffer: () => file.arrayBuffer()` (`File.arrayBuffer` cannot be cancelled; the controller races it against the signal and the size gate keeps it small).

#### Sample source: `src/safety/sampleSource.ts`

```ts
export function sampleSource(name: string, url: string, fetchFn: typeof fetch = fetch, cap = limitValue('maxFileBytes')): FileSource {
  return { name, arrayBuffer: (signal) => readCapped(fetchFn, url, cap, signal) };
}

export async function readCapped(fetchFn: typeof fetch, url: string, cap: number, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetchFn(url, { signal });
  if (!response.ok) throw new Error(`sample not found (HTTP ${response.status})`);
  const header = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(header) && header > cap) { await response.body?.cancel(); throw new LimitExceededError(exceeds('maxFileBytes', header, cap, 'Content-Length')); }
  const reader = response.body?.getReader();
  if (!reader) {
    // No stream available: only read the body when a trustworthy Content-Length is within the cap.
    if (Number.isFinite(header) && header > 0) return response.arrayBuffer();
    throw new Error('The response cannot be read with a size cap.');
  }
  const chunks: Uint8Array[] = []; let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > cap) { await reader.cancel(); throw new LimitExceededError(exceeds('maxFileBytes', received, cap, 'streamed bytes')); }
    chunks.push(value);
  }
  // concatenate into one buffer of exactly `received` bytes
}
```

At most `cap + one chunk` is held before the abort.

#### Abortable helpers: `src/safety/abortable.ts`

```ts
export class DeadlineError extends Error { constructor(readonly label: string, readonly ms: number) { super(`${label} timed out after ${ms / 1000} s`); } }
export class AbortedError extends Error {}
/** Run `work(signal)`; settle with its result, or reject on abort/deadline even when `work` ignores the signal. */
export function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, ms: number, outer: AbortSignal, label: string,
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout }): Promise<T>;
```

The inner `AbortController` is aborted on deadline or on `outer` abort; the timer is always cleared in `finally`.

#### Controller

New state, and `FileSource` change above:

```ts
export type RejectionStage = 'size' | 'container' | 'preflight';
| { status: 'rejected'; fileName: string; fileSize: number | null; stage: RejectionStage; violations: Violation[]; references: ExternalReference[] }
```

`rejected` carries no buffer. Zero or non-finite `size` becomes `invalid` with an explanatory error (`fileSize: 0` when not finite).

Serialisation: one slot, one pending request, newest wins.

```ts
interface Request { id: number; source: FileSource; abort: AbortController; done: () => void }

class InspectorController {
  private token = 0;
  private active: Request | null = null;
  private pending: Request | null = null;
  private draining = false;
  /** Test instrumentation: max number of reads/parses running at once. Always <= 1. */
  readonly stats = { inFlight: 0, maxInFlight: 0, reads: 0 };

  constructor(parse: GltfParser, private readonly timers = realTimers, private readonly limits = HARD_LIMITS) {}

  open(source: FileSource): Promise<void> {
    const req = makeRequest(++this.token, source);
    const previous = this.state;
    this.setState({ status: 'loading', fileName: source.name });         // show the newest name at once
    if (previous.status === 'ready') this.release(previous.scene);        // as today: notify first, then release
    this.pending?.done();                                                  // earlier pending request is dropped
    this.pending = req;
    this.active?.abort.abort();                                            // supersede the running read
    void this.drain();
    return req.promise;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    await Promise.resolve();                       // coalesce a burst of open() calls in one turn: only the last runs
    try {
      while (this.pending) {
        const req = this.pending; this.pending = null; this.active = req;
        this.stats.inFlight++; this.stats.maxInFlight = Math.max(this.stats.maxInFlight, this.stats.inFlight);
        try { await this.run(req); } finally { this.stats.inFlight--; this.active = null; req.done(); }
      }
    } finally { this.draining = false; }
  }
  private current = (req: Request) => req.id === this.token;
}
```

`run(req)`:

```ts
private async run(req: Request): Promise<void> {
  const { source } = req;
  // 1. size gate, before any read (Requirement 5.1, 5.2, 5.6)
  if (source.size !== undefined) {
    if (!Number.isFinite(source.size) || source.size <= 0) return this.finish(req, { status: 'invalid', fileName: source.name, fileSize: Number.isFinite(source.size) ? source.size : 0, errors: ['The file is empty or its size is not valid.'] });
    if (source.size > this.limits.maxFileBytes.value) return this.finish(req, rejected('size', source, source.size, [exceeds('maxFileBytes', source.size, this.limits.maxFileBytes.value, 'File.size')], []));
  }
  // 2. read with abort + read deadline
  let buffer: ArrayBuffer;
  try {
    this.stats.reads++;
    buffer = await withDeadline((signal) => source.arrayBuffer(signal), this.limits.readDeadlineMs.value, req.abort.signal, 'Reading the file', this.timers);
  } catch (error) {
    if (!this.current(req)) return;                                        // superseded: nothing to report
    if (error instanceof LimitExceededError) return this.finish(req, rejected('size', source, null, [error.violation], []));
    return this.finish(req, { status: 'error', fileName: source.name, fileSize: source.size ?? null, message: `The file could not be read: ${describe(error)}`, buffer: null });
  }
  if (!this.current(req)) return;
  if (buffer.byteLength > this.limits.maxFileBytes.value) return this.finish(req, rejected('size', source, buffer.byteLength, [exceeds(...)], []));   // sources without size

  // 3. container, JSON gate, external references (main thread, bounded by maxJsonBytes)
  const analysis = analyzeGlb(buffer);
  if (analysis.kind === 'rejected') return this.finish(req, rejected('container', source, buffer.byteLength, analysis.violations, []));
  if (analysis.kind === 'invalid') return this.finish(req, { status: 'invalid', ... });

  // 4. preflight, also for blocked files so their buffer is never handed to the analysis when it is dangerous
  const pre = preflightGlb(analysis.container.json, buffer.byteLength, imageBytesFor(analysis.container, buffer), analysis.container.chunks[0]!.length);
  const references = analysis.kind === 'blocked' ? analysis.references : [];
  if (pre.violations.length) return this.finish(req, rejected('preflight', source, buffer.byteLength, pre.violations, references));
  if (analysis.kind === 'blocked') return this.finish(req, { status: 'blocked', fileName: source.name, fileSize: buffer.byteLength, references, buffer });

  // 5. parse with a deadline; the loader cannot be aborted, so a late result is released by the controller
  let parsed: ParsedModel;
  const late = this.parse(buffer);
  try {
    parsed = await withDeadline(() => late, this.limits.parseDeadlineMs.value, req.abort.signal, 'Loading the model', this.timers);
  } catch (error) {
    late.then((m) => this.release(m.scene), () => undefined);              // a model finishing after we gave up is released here, once
    if (!this.current(req)) return;
    return this.finish(req, { status: 'error', fileName: source.name, fileSize: buffer.byteLength, message: `The model could not be loaded: ${describe(error)}`, buffer });
  }
  if (!this.current(req)) { this.release(parsed.scene); return; }          // superseded while parsing
  this.finish(req, { status: 'ready', fileName: source.name, fileSize: buffer.byteLength, scene: parsed.scene, model: parsed, buffer });
}
```

`finish(req, state)` sets the state only when `this.current(req)`. A superseded request's catch branch must not release a scene twice: the `late.then(release)` path is only attached when the race lost, and the success path releases only when `parsed` was returned to this function.

Honest limit: a `withDeadline` race cannot interrupt synchronous main-thread work, and an abandoned parse keeps running until it settles. The deadline frees the slot logically; the preflight is what actually prevents the dangerous work.

`dispose()` also does `this.token++`, aborts `active`, calls `pending?.done()`, and sets `pending = null`.

`modelBinding.ts` keeps its API; it gains an optional third argument `{ replay: boolean }` so a recreated Viewer can show the current model immediately.

### 7. Analysis deadline and retry (Requirement 8)

```ts
export type AnalysisState =
  | { status: 'idle' }
  | { status: 'running'; stage: string; fraction: number }
  | { status: 'done'; measurements: Measurements }
  | { status: 'cancelled' }
  | { status: 'timed-out'; deadlineMs: number }
  | { status: 'failed'; message: string };

export interface SessionOptions {
  deadlineMs?: number;                                   // default limitValue('analysisDeadlineMs')
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
}

class AnalysisSession {
  constructor(start: StartAnalysis, options: SessionOptions = {});
  private buffer: ArrayBuffer | null = null;           // retained for retry()
  private timer: ReturnType<typeof setTimeout> | null = null;

  private begin(buffer: ArrayBuffer): void {
    ...existing token / cancel logic...
    this.buffer = buffer;
    this.timer = this.timers.setTimeout(() => this.expire(id), this.deadlineMs);
  }
  private expire(id: number): void {
    if (id !== this.token || this.state.status !== 'running') return;
    this.token++;                                        // late results of this run are ignored
    this.handle?.cancel(); this.handle = null;           // terminates the worker
    this.set({ status: 'timed-out', deadlineMs: this.deadlineMs });
  }
  /** Start a fresh worker for the retained buffer after cancelled, timed-out or failed. */
  retry(): void { if (this.buffer && ['cancelled', 'timed-out', 'failed'].includes(this.state.status)) this.begin(this.buffer); }
}
```

- `set()` clears the timer for every state other than `running`; `cancel()`, `reset()` and the `.then` handlers also clear it, so no timer outlives a run. `reset()` drops `this.buffer`.
- `startWorkerAnalysis` already creates a new `Worker` per call, so `retry()` starts a new worker.
- A worker `result` rejection after `expire` carries a `CancelledError` and is ignored by the token check.
- URL override, in `src/safety/deadline.ts`:

```ts
/** `?analysisDeadlineMs=N` may only shorten the deadline (for browser tests). Anything else is ignored. */
export function resolveAnalysisDeadlineMs(search: string, base = limitValue('analysisDeadlineMs')): number {
  const raw = new URLSearchParams(search).get('analysisDeadlineMs');
  if (raw === null || !/^\d{1,9}$/.test(raw)) return base;
  const n = Number(raw);
  return n >= 1 && n < base ? n : base;
}
```

`main.ts`: `new AnalysisSession(startWorkerAnalysis, { deadlineMs: resolveAnalysisDeadlineMs(location.search) })`.

- UI: `InspectorView` gets `onRetryAnalysis`; for `cancelled`, `timed-out` and `failed` it shows the text and a "Run analysis again" button. Timed-out text: "The analysis timed out after 45 s and was stopped. The checks that need it are listed under Not checked."
- "Keep the checks completed before the deadline" (8.3): the worker returns its measurements as one message, so no partial worker result exists. The checks that stay are the main-thread ones (container, external references, file size, resource safety, texture-load). All worker-dependent checks become Not Checked.

### 8. `measureGlb` and disposal

`measureGlb` (defence in depth, same code path in tests and in the worker):

```ts
const container = parseGlbContainer(buffer);                       // now carries violations for an oversized JSON chunk
if (!container.ok) return notRan(container.violations ? rejectionReason(container.violations) : 'The file is not a valid GLB container.');
const buffers = resolveBuffers(json, bin);
const pre = preflightGlb(json, buffer.byteLength, (i) => imageBytesByIndex(json, buffers, i), jsonChunkLength);
if (pre.violations.length) return notRan(rejectionReason(pre.violations), pre.violations);
// only now: readSourceModel, validator, geometry, decodeImage ...
```

`notRan(reason)` returns `allNotRun(reason)` with `metrics: null`, `validator: null`, and `limitations: [reason]`. The Khronos validator and `decodeImage` are never called after a violation.

`disposeObject3D`: collect `ImageBitmap` instances while walking textures, then close each once after the resources are disposed:

```ts
const bitmaps = new Set<{ close(): void }>();
// in the texture loop: for (const data of [texture.source?.data, texture.image]) if (isImageBitmap(data)) bitmaps.add(data);
for (const resource of unique) resource.dispose();
for (const bitmap of bitmaps) bitmap.close();     // a Set: each bitmap closed once even when shared
const isImageBitmap = (v: unknown): v is ImageBitmap => typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap;
```

Tests define `globalThis.ImageBitmap` as a stub class with a `close` spy.

### 9. Viewer context loss (Requirement 10)

```ts
export interface ViewerEvents { onContextLost?(): void; onContextRestored?(): void }
static tryCreate(host: HTMLElement, labelHost: HTMLElement, readout: HTMLElement, events?: ViewerEvents): Viewer | null;

// in the constructor, after the renderer exists:
private readonly onLost = (event: Event) => { event.preventDefault(); this.lost = true; this.renderer.setAnimationLoop(null); this.events.onContextLost?.(); };
private readonly onRestored = () => {
  this.environment.dispose();
  this.environment = createPbrEnvironment(this.renderer);        // PMREM targets are GL objects and do not survive a loss
  this.scene.environment = this.environment.texture;
  this.lost = false; this.renderer.setAnimationLoop(this.frame); this.events.onContextRestored?.();
};
canvas.addEventListener('webglcontextlost', this.onLost);
canvas.addEventListener('webglcontextrestored', this.onRestored);
// dispose(): removeEventListener for both, before renderer.dispose()
get contextLost(): boolean;
```

The frame function becomes a field (`private readonly frame = () => {...}`) so the loop can be restarted. `WebGLRenderer` registers its own listeners first and re-initialises its GL state on restore; geometries, materials and textures re-upload on the next render from the retained scene, so no model reload is needed.

`main.ts` makes `viewer` a `let`, adds a `#context-lost` box inside `#viewer-pane` (role `status`, hidden by default) with text "The 3D view lost its graphics context." and a button "Recreate 3D view":

```ts
function createViewer(): void {
  unbindDisplay?.(); viewer?.dispose();
  viewer = Viewer.tryCreate(canvasHost, boundsHost, readoutChip, { onContextLost: () => showLost(true), onContextRestored: () => showLost(false) });
  unbindDisplay = viewer ? bindModelDisplay(controller, viewer, { replay: true }) : null;
  watchReserved(); applyBounds(); applyHighlight(); setMode(currentMode); refresh();
}
```

"Report the loss to the Controller" (10.1) is implemented as a callback to this wiring layer, not as a new `InspectorController` state. Loss is a view concern, `InspectorController` stays the model owner, and the findings, hierarchy and Export report stay usable because the controller and session are untouched (10.2, 10.6).

### 10. Inspection and report (Requirement 9)

`buildInspection` changes:

- `Context` is unchanged; `fromAnalysis` takes the reason from state. `hasData` is false for `rejected`. The reason becomes `rejectionReason(violations)` for `rejected`, and the current text otherwise.
- `case 'timed-out'`: `{ status: 'not-checked', reason: 'analysis timed out after 45 s' }` (the deadline value from `deadlineMs`). `cancelled` becomes "analysis cancelled". A superseded load never reaches `buildInspection` (a `loading` state returns `null`).
- `containerValid` is false for `rejected` with `stage` `size` or `container`. `external-references` shows the references of a `rejected` state with references, like `blocked`.
- New File-group check after `file-size`:

```ts
b.add('resource-safety', 'Resource safety limits', 'File',
  state.status === 'rejected'
    ? { findings: state.violations.map((v) => finding({
        id: `resource-safety:${v.limit}:${v.kind}`, checkId: 'resource-safety', severity: 'error',
        title: v.kind === 'exceeds' ? `Safety limit exceeded: ${v.limit}` : `Cannot verify safety limit: ${v.limit}`,
        summary: formatViolation(v),
        evidence: { limit: v.limit, value: v.value, max: v.max, kind: v.kind, unit: HARD_LIMITS[v.limit].unit },
        targets: [fileTarget()],
        action: v.kind === 'exceeds' ? 'Reduce the resource named above and export again. Budgets do not change this limit.' : 'Re-export without the compressed or unreadable data named above.',
      })) }
    : isNotChecked ? { status: 'not-checked', reason: 'The file is not a readable GLB container.' } : { findings: [] });
```

- `Inspection.analysis` gains `'timed-out'`. `summaryView` already ignores unknown statuses for the percent text.
- Summary counting is unchanged: `passed` counts only `status === 'passed'`, so a check that did not run is never a pass.

`report.ts`: `Report.analysis` follows `Inspection['analysis']` (additive value, `REPORT_SCHEMA_VERSION` stays 1). `STATIC_LIMITATIONS` gains: "The hard safety limits are conservative estimates made from file headers and declared counts, not guarantees that a browser will or will not cope with a file." The coverage section already lists every Not Checked check with its reason, which now includes the policy, timeout and cancel reasons.

`rejected` blocks the preview, not the report: `exportButton` is enabled because the inspection exists and has no `pending` checks.

### 11. Documents and scripts (Requirements 4, 13, 14)

- `docs/SAFETY.md`: what runs on the main thread (container parse and JSON parse, external-reference scan, preflight, `GLTFLoader` parse, texture upload, rendering), what the worker does (Khronos validator, geometry and image analysis, image decode through `createImageBitmap`) and does not (it does not protect main-thread parsing or GPU memory; terminating it frees its memory but not GPU allocations), the limit table generated from `HARD_LIMITS` in a unit test (the test fails when the document and the module differ), deadlines cannot interrupt synchronous work, and the estimates are conservative, not guarantees.
- `README.md`: the Requirement 4.3 and 4.4 statements, new test count, new Verification Script check count, remaining limitations, and checks not run. It links to `docs/SAFETY.md`.
- `LICENSE`: MIT text, `Copyright (c) <year> GLB Inspector contributors`. `package.json` gets `"license": "MIT"`. See "Recorded deviations" below.
- `scripts/generate-notices.mjs`: reads `package.json` `dependencies`, walks them recursively through `node_modules/*/package.json`, and writes `THIRD_PARTY_NOTICES.md` with name, exact installed version, SPDX license, repository URL and the license file text found in the package. A fixed section lists three.js examples code used (`OrbitControls`, `GLTFLoader`) and `gltf-validator`, and records provenance for the Source Artwork, the Header Artwork derivative and the sample GLBs (generated by `scripts/generate-samples.mjs`), each with status "owner to confirm" where the origin is not provable from the repository. `npm run notices` writes it; `node scripts/generate-notices.mjs --check` exits non-zero when the file is stale.
- `docs/KIRO_CONTRIBUTIONS.md`: per-artefact attribution exactly as in Requirement 13.1 (the original glb-inspector specs by Kiro; Amendments A and B, later tasks and all source under `src/` and `scripts/` by Codex; this spec by Kiro). Nothing from Codex is described as Kiro work.
- `docs/SUBMISSION_CHECKLIST.md`: the Requirement 13.7 items with a status each (`done`, `not done`, `needs owner decision`), the 13.8 statement that the full Official Rules page could not be read, the outstanding deliverables (public demo URL, public GitHub repository, demo video), the result of checking `.gitignore` (currently it contains `node_modules/`, `dist/`, `*.local`, `verify-output/` and a generated sample, so `.kiro` is not excluded), and the traceability table from Requirement 14.
- A small Vitest file `src/docs.test.ts` covers the mechanical parts: `.gitignore` has no `.kiro` rule, `package.json` `license` equals the SPDX id in `LICENSE`, the limit table in `docs/SAFETY.md` matches `HARD_LIMITS`, and the header art files exist, are under 150 KB and have an alpha flag.

## Data Models

```ts
// src/controller.ts
export type InspectorState =
  | { status: 'idle' }
  | { status: 'loading'; fileName: string }
  | { status: 'ready'; fileName: string; fileSize: number; scene: Object3D; model: ParsedModel; buffer: ArrayBuffer }
  | { status: 'invalid'; fileName: string; fileSize: number; errors: string[] }
  | { status: 'blocked'; fileName: string; fileSize: number; references: ExternalReference[]; buffer: ArrayBuffer }
  | { status: 'rejected'; fileName: string; fileSize: number | null; stage: RejectionStage; violations: Violation[]; references: ExternalReference[] }
  | { status: 'error'; fileName: string; fileSize: number | null; message: string; buffer: ArrayBuffer | null };

// src/analysis.ts
export type Analysis =
  | { kind: 'invalid'; errors: string[] }
  | { kind: 'rejected'; violations: Violation[] }
  | { kind: 'blocked'; container: GlbContainer; references: ExternalReference[] }
  | { kind: 'ok'; container: GlbContainer };
```

`AnalysisSession.bind` treats `rejected` like `invalid`: no buffer, so `reset()`.

### Summary of where each limit is enforced

| Limit | First enforced | Second line |
|---|---|---|
| `maxFileBytes` | controller size gate (before read); sample `Content-Length` and stream cap | post-read length check; `preflightGlb`; `measureGlb` |
| `maxJsonBytes` | `parseGlbContainer` before decode | `preflightGlb`, `measureGlb` |
| `maxNodes`, `maxNodeDepth`, `maxVertices`, `maxIndices`, `maxRenderedTriangles`, `maxInstancesPerNode`, `maxImageSide`, `maxDecodedTextureBytes` | `preflightGlb` in the controller | `preflightGlb` in `measureGlb` |
| `readDeadlineMs` | `withDeadline` in the controller | none |
| `parseDeadlineMs` | `withDeadline` in the controller | none |
| `analysisDeadlineMs` | `AnalysisSession` timer | none |

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Prework reflection: criteria 2.1, 2.2, 2.7 and 2.12 are all facts about every planned dimension and are combined into Property 1. Criteria 2.5 and 2.6 are both collision-freedom and are combined into Property 2. Criteria 6.3, 6.4, 6.5 and 4.5 are one estimate-and-limit relation and are combined into Property 11. Criteria 7.1, 7.2, 7.4, 7.5 and 7.8 are checked by one model-based property over request sequences. Layout (Requirement 1), header markup, documentation and the browser-only criteria are not properties and are covered by example, smoke and Browser tests.

### Property 1: Planned dimensions are well-formed and visible

For any bounds, camera pose (including poses behind, inside and far from the model), viewport size and reserved rectangles, every planned dimension has a dimension line, two extension lines and two ticks; the dimension line is offset from its projected edge by exactly `PLAN.offsetPx`; every endpoint is finite, in front of the camera and inside the clip volume; and every endpoint and the label rectangle lie inside the safe rectangle of the viewport.

**Validates: Requirements 2.1, 2.2, 2.7, 2.12**

### Property 2: Labels and lines never collide

For any bounds, camera pose, viewport and reserved rectangles, no two label rectangles of a plan intersect, no label rectangle intersects a reserved rectangle, no label intersects a dimension line other than its own, and no two dimension lines are closer than `PLAN.lineGapPx`.

**Validates: Requirements 2.5, 2.6**

### Property 3: Omission follows priority

For any input, the height dimension is planned if and only if at least one height candidate passes the hard filters; and for any omitted axis that has at least one hard-feasible candidate, every such candidate collides with a dimension of higher priority that was planned. `readout` is `null` exactly when `omitted` is empty and otherwise contains the formatted value of every omitted axis.

**Validates: Requirements 2.5, 2.8**

### Property 4: Labels use one precision and the measured value

For any bounds size triple, each planned label text equals the axis letter, a space, the size with exactly three decimals, and ` m`, and parsing that number back equals `size.toFixed(3)` for the axis (`height` uses `size[1]`, `width` uses `size[0]`, `depth` uses `size[2]`).

**Validates: Requirements 2.4**

### Property 5: Planning is deterministic

For any input, calling `planDimensions` twice with the same input returns deeply equal plans, and the input objects are not modified.

**Validates: Requirements 2.3, 2.10**

### Property 6: Hard limits cannot be changed by settings

For any stored settings contents (any keys and values in a fake storage) and any `parseBudget` or `parseThreshold` input, `HARD_LIMITS` is deeply equal to its initial snapshot, is frozen at every level, and contains an entry for each limit name with a positive finite `value`, a `unit` and a non-empty `rationale`.

**Validates: Requirements 4.1, 4.2**

### Property 7: Rejection messages are complete

For any violation, `formatViolation` contains the limit name, the value (or the word indeterminate), the limit value, and the statement that the check is separate from the Budgets; for any non-empty violation list, `rejectionReason` names the first violation and the count of the remaining ones.

**Validates: Requirements 4.6, 9.1**

### Property 8: Oversized or invalid sizes never reach the reader or the parser

For any `FileSource` whose `size` is greater than `maxFileBytes`, zero, negative, `NaN` or infinite, opening it ends in `rejected` (size greater than the limit) or `invalid` (the other cases), `arrayBuffer` is never called, and the parser is never called. For any size from 1 up to `maxFileBytes` the reader is called.

**Validates: Requirements 5.1, 5.2, 5.6**

### Property 9: Sample reads are capped

For any `Content-Length` header (absent, smaller than, equal to or larger than the real body) and any split of the body into chunks, `readCapped` rejects with a `maxFileBytes` violation if and only if the header exceeds the cap or the cumulative byte count exceeds the cap; in the streaming case it cancels the reader on the first chunk that crosses the cap and has pulled no more than `cap` plus one chunk of bytes; a body within the cap returns exactly its bytes.

**Validates: Requirements 5.3, 5.4**

### Property 10: Header-only image estimates

For any PNG or JPEG header declaring width and height and any trailing bytes, the preflight estimate depends only on the declared width and height; changing the trailing bytes does not change `estimates` or `violations`; and a GLB containing it is checked without a call to any image decoder.

**Validates: Requirements 6.2**

### Property 11: Estimates equal declared totals and are checked against their limits

For any set of images with declared dimensions, any accessor counts, any instancing counts and any node reuse, `estimates.decodedTextureBytes` equals the sum of `width * height * 4 * 4 / 3` per texture reference, vertices, indices and rendered triangles equal the declared sums, and a violation naming a limit is present if and only if the matching estimate is greater than that limit; in particular many images that are each below `maxImageSide` and `maxDecodedTextureBytes` individually are rejected when their sum exceeds `maxDecodedTextureBytes`.

**Validates: Requirements 4.5, 6.3, 6.4, 6.5**

### Property 12: Preflight is total and does not allocate by declared size

For any JSON document, including forged counts up to 2^32, negative or fractional counts, missing arrays and wrong types, `preflightGlb` returns without throwing, in time that does not depend on the declared counts, and a count that is missing or not a non-negative integer yields an `indeterminate` violation rather than an exception or a default of zero.

**Validates: Requirements 6.6, 6.9**

### Property 13: Node cycles terminate

For any node graph, including graphs with self-references and cycles, `preflightGlb` terminates, and it reports a violation if and only if the graph (reachable from the scenes or from parentless nodes) contains a cycle or a path deeper than `maxNodeDepth`.

**Validates: Requirements 6.10**

### Property 14: Nothing decodes after a violation

For any GLB for which `preflightGlb` returns at least one violation, the controller does not call the parser, `measureGlb` does not call `decodeImage` or `validate`, and every intrinsic check outcome is `ran: false` with a reason that names the first violated limit.

**Validates: Requirements 6.1, 6.5, 6.6, 6.7, 9.1**

### Property 15: Newest request wins with one slot and exact release

For any sequence of `open` calls with arbitrary completion order (reads that finish, abort or fail; parses that finish before or after being superseded), the final state corresponds to the last request, the number of simultaneously running reads or parses never exceeds 1, a burst of calls in one turn starts at most one read, every aborted read has its signal aborted, and every model produced is released exactly once unless it is the final `ready` model.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5, 7.8**

### Property 16: ImageBitmaps are closed once

For any set of textures, with any pattern of sharing one ImageBitmap between textures and materials, `disposeObject3D` closes each distinct ImageBitmap exactly once and disposes each texture exactly once.

**Validates: Requirements 7.6**

### Property 17: The analysis deadline always ends a run cleanly

For any deadline `D` and any completion time `T` of a fake runner (finish, fail or never), the session ends `done` or `failed` with the timer cleared when it completes before `D`, and otherwise ends `timed-out` with `deadlineMs = D`, `terminate` called exactly once, no pending timers, and any later result from that run ignored.

**Validates: Requirements 8.1, 8.2, 8.4**

### Property 18: The URL override can only shorten the deadline

For any query string, `resolveAnalysisDeadlineMs` returns a finite integer in `[1, base]`; it returns `base` for any value that is not a plain decimal integer or is not smaller than `base`.

**Validates: Requirements 8.7**

### Property 19: Skipped checks are never passes

For any combination of load state (`ready`, `blocked`, `rejected` with any violation list, `error`, `invalid`) and analysis state (`idle`, `running`, `done` with any outcomes, `cancelled`, `timed-out`, `failed`), every analysis-dependent check whose analysis did not complete with that outcome has status `not-checked` or `pending`, never `passed`; each `not-checked` check has a non-empty reason that names its cause; `summary.passed` equals the number of checks with status `passed`; and the exported report lists each `not-checked` check with its reason in `coverage.notChecked`.

**Validates: Requirements 8.3, 8.5, 8.8, 9.1, 9.2, 9.3, 9.4**

### Property 20: The scan line follows the analysis state

For any `AnalysisState`, `scanLine` is active if and only if the status is `running`, its fraction equals the analysis fraction clamped to `[0, 1]` (and `0` for a non-finite fraction), and it is inactive with fraction `0` for `idle`, `done`, `cancelled`, `timed-out` and `failed`.

**Validates: Requirements 3.9, 3.10, 3.11**

## Error Handling

| Situation | Detected where | Result | User sees |
|---|---|---|---|
| File larger than `maxFileBytes` (picker, drop) | controller size gate | `rejected`, stage `size`; no read, no parse | Overlay with limit, size, max, "separate from Budgets"; Open GLB button |
| `File.size` is 0, negative, `NaN` or infinite | controller size gate | `invalid` | "The file is empty or its size is not valid." |
| Sample `Content-Length` over the cap | `readCapped` | `rejected`, stage `size`; body cancelled | Same overlay |
| Sample body over the cap with no or wrong header | `readCapped` stream count | reader cancelled, `rejected` | Same overlay |
| Sample HTTP error or network failure | `readCapped` | `error` (existing behaviour) | "The file could not be read: ..." |
| Read takes longer than `readDeadlineMs` | `withDeadline` | signal aborted, `error` | "Reading the file timed out after 30 s" |
| Request superseded during read, parse or analysis | token check | result dropped, signal aborted, model released once, analysis reset | Nothing; the newest file shows |
| JSON chunk larger than `maxJsonBytes` | `parseGlbContainer` | `rejected`, stage `container`; JSON never decoded | Overlay; File checks show container as not checked |
| Counts, depth, textures or instancing over a limit | `preflightGlb` | `rejected`, stage `preflight`; loader not called; no analysis | Overlay lists each violation; checks show reasons |
| Indeterminate estimate (KTX2, Basis, Draco, meshopt, unreadable image header, missing count) | `preflightGlb` | `rejected` with `indeterminate` violation | Overlay says which estimate and why |
| Node cycle or depth over `maxNodeDepth` | `preflightGlb` iterative DFS | `rejected`; no stack overflow | Overlay: cycle or depth |
| External references and preflight clean | `analyzeGlb` | `blocked` (existing) | Existing blocked overlay |
| External references and a violation | controller | `rejected` carrying `references` | Overlay lists references and violations |
| Loader throws or rejects | `parse` | `error` (existing) | "The model could not be loaded: ..." |
| Loader does not settle within `parseDeadlineMs` | `withDeadline` | `error`; slot freed; a late model is released | "Loading the model timed out after 60 s" |
| Analysis exceeds `analysisDeadlineMs` | session timer | worker terminated, `timed-out` | Banner with deadline and "Run analysis again"; worker checks Not checked |
| User cancels analysis | `cancel()` | worker terminated, `cancelled` | "Analysis cancelled" with retry |
| Worker error or unavailable | runner | `failed` (existing) | Message with retry |
| Preflight violation inside the worker | `measureGlb` | all outcomes `ran: false` | Checks Not checked with the policy reason |
| `?analysisDeadlineMs=` invalid, zero or larger than the limit | `resolveAnalysisDeadlineMs` | ignored | Default deadline |
| `webglcontextlost` | Viewer | event prevented, loop stopped, callback | Viewport message; findings, hierarchy and report still work |
| `webglcontextrestored` | Viewer | environment rebuilt, loop restarted | Message clears |
| Context never restored | user action | Viewer disposed and recreated; model re-shown (`replay`) | "Recreate 3D view" button; results kept |
| WebGL cannot be created on recreate | `Viewer.tryCreate` | `viewer = null` (existing) | "3D preview unavailable" overlay |
| Planner finds no feasible annotation for an axis | `planDimensions` | axis omitted, `readout` set | Readout chip with the omitted values |
| Projection non-finite, behind camera, clipped | `planDimensions` hard filter | candidate dropped | Annotation hidden |
| Header image fails to load | `img` `error` event | slot removed | Header without art |
| `sharp` missing or output too large or without alpha | `optimize-header-art.mjs` | non-zero exit with message | Console message |
| Source PNG present in `dist/` | `check-dist.mjs` (`postbuild`) | non-zero exit | Build fails |

## Testing Strategy

Dual approach: example tests for structure, wiring and the failure paths, fast-check properties (minimum 100 runs each) for the pure logic. Each property test carries the tag `Feature: workspace-hardening, Property N: <title>`. Vitest, fast-check 3.23.2 and jsdom are already installed; `sharp` is the only new dependency and is used only by the asset script.

Fixture rule (Requirement 12.6): GLBs are tiny synthetic buffers whose JSON or image header declares large values (for example a 69-byte PNG header with 20000 x 20000, an accessor `count: 4294967295`). No test allocates memory in proportion to a declared value. Decoder, loader, reader, worker and timers are instrumented doubles: `File` doubles with `size` set to `maxFileBytes + 1` and `arrayBuffer`/parse spies, a fake `fetch` returning a `ReadableStream` of generated chunk sizes, a fake worker runner recording `cancel`/`terminate`, `vi.useFakeTimers()`, and a stub `ImageBitmap` class with a `close` spy.

| Area | Test files | Kind |
|---|---|---|
| Planner (Properties 1 to 5) | `src/viewport/dimensions.test.ts` | fast-check over bounds, camera poses, viewports, reserved rects; example for readout chip |
| Overlay DOM | `src/viewport/dimensionOverlay.test.ts` | jsdom: toggle survives `setBounds`, aria-hidden, DOM diffing, no model access |
| Limits and settings (Property 6, 7) | `src/safety/limits.test.ts` | property plus frozen-object example |
| Size gate and sample (Properties 8, 9) | `src/safety/sampleSource.test.ts`, `src/controller.safety.test.ts` | property with spies |
| Preflight (Properties 10 to 13) | `src/safety/preflight.test.ts` | properties; one example per Indeterminate cause: KTX2 image, Draco primitive, meshopt buffer view, unreadable image header, missing accessor count; forged dims, forged counts, deep graph, excessive instancing, many moderate textures |
| No decode after violation (Property 14) | `src/safety/pipeline.test.ts` | loader, `decodeImage`, `validate` spies |
| Newest wins (Property 15) | `src/controller.concurrency.test.ts` | model-based fast-check with deferred sources |
| ImageBitmap close (Property 16) | `src/dispose.test.ts` (extended) | property |
| Deadline and retry (Properties 17, 18) | `src/analysisSession.test.ts` (extended), `src/safety/deadline.test.ts` | fake timers, fake runner |
| Skipped checks and report (Property 19) | `src/inspection.safety.test.ts`, `src/report.test.ts` (extended) | property over state combinations |
| Scan line (Property 20) | `src/ui/headerScan.test.ts` | property |
| Context loss | `src/viewport/contextLoss.test.ts` | fake canvas dispatching events against a stub renderer: `preventDefault`, loop stopped, callbacks, listener removal |
| Layout CSS structure | `src/layoutCss.test.ts` | reads `style.css`: grid areas, `min-height: 0` on the chain (Requirements 1.1, 1.3) |
| Header art and docs | `src/docs.test.ts` | WebP size under 150 KB and alpha flag, `alt=""` and `aria-hidden`, CSP allows the image, `.gitignore`, license id, limit table in `docs/SAFETY.md` |

The existing 190 tests keep passing, with one deliberate change: the `boundsAnchors` test in `src/viewport/viewport.test.ts` is replaced by the planner tests because `boundsAnchors` is removed (see below).

Browser verification (`scripts/verify-browser.mjs`, extended; existing helpers `check`, `evalJs` and `text` are reused):

- **Layout** at 1440x900, 1280x720, 1024x600 and 390x844: open a sample; record `#viewer-pane` width and height; open and close every `details` in `#inspector` and switch the three tabs, asserting at most 2 px change each time; assert `#object-tree` and the active `.tabpanel` scroll (`scrollHeight > clientHeight`, `scrollTop` writable) while `document.scrollingElement.scrollTop` and the Viewport rectangle stay put; at 1024x600 assert the Viewport is at least 240 px tall; at 390x844 assert at least 340 x 400 px. A test hook `window.__viewerDebug.camera()` (present only with `?debug=1`) proves the camera is unchanged.
- **Bounds labels** at desktop and mobile widths, and again after an orbit (synthetic pointer drag), a resize and Frame selection: every `.bounds-label:not([hidden])` lies inside `#viewer-pane`, intersects no other label, and intersects none of the reserved elements (`#view-modes`, `#mode-hint` when not empty, `.viewport-actions`, `#selection-label` when shown, the readout chip). The expected text becomes `W 0.600 m`, `H 0.740 m`, `D 0.600 m` (previously `0.6 m`, so the existing check is updated).
- **Header**: art visible with `naturalWidth > 0` at 1440, hidden at 1024, no header control clipped (`scrollWidth <= clientWidth` for `.topbar`), art PNG transparency retained (the WebP's alpha flag is covered by the unit test). The scan line is visible only while `data-analysis="running"`.
- **Oversized file**: create a sparse file of `maxFileBytes + 1` bytes in `os.tmpdir()` (`fs.openSync`, `ftruncate`, no data written), attach it through the harness file-input mechanism, with `File.prototype.arrayBuffer`, `Blob.prototype.arrayBuffer`, `Blob.prototype.stream` and `FileReader.prototype.readAsArrayBuffer` wrapped by an init script that counts calls; assert the count is 0 and the rejected overlay shows the limit name. The temp file is deleted afterwards. Whether the harness can attach a file this way (CDP `DOM.setFileInputFiles`) is to be confirmed when implementing; if not, the check is reported as skipped rather than faked.
- **Forged header**: a tiny GLB from `scripts/fixtures.mjs` with an embedded PNG header declaring 20000 x 20000; assert `createImageBitmap` (wrapped by an init script) was called 0 times and the rejected overlay names `maxImageSide`.
- **Timeout**: open the page with `?analysisDeadlineMs=1`, open the dense sample, assert `data-analysis="timed-out"`, the banner shows the deadline, worker-dependent checks are Not checked with "analysis timed out", then reload without the parameter, open a sample and see it complete.
- **Rapid replacement**: in one `evalJs` call click 20 sample buttons in a row; assert the file chip shows the last sample and the count of `/samples/` requests is 1.
- **Context loss**: `getExtension('WEBGL_lose_context')` on the canvas context; `loseContext()`, assert the message appears and the Export report button is still enabled; `restoreContext()`, assert the message clears. Skipped with a printed note when the extension is not exposed.
- Screenshots of every measured state go to `verify-output/`.

## Recorded deviations and interpretations

1. **License file (Requirement 13.3, 13.4).** The requirements say not to insert a license on the owner's behalf. The project owner has since asked explicitly for an open-source license to be prepared, so the implementation creates `LICENSE` (MIT) with the holder `GLB Inspector contributors` and sets `"license": "MIT"`. The holder and the license choice remain an owner decision and are listed as `needs owner decision` in `docs/SUBMISSION_CHECKLIST.md`. This deliberately overrides the wording of 13.3 and 13.4.
2. **"Controller" in Requirement 10.1.** Context loss is reported to the application wiring (`main.ts`) through a callback, not to `InspectorController`, which only owns model lifecycle.
3. **Decoded texture estimate (Requirement 6.3).** Counted per texture reference (an image referenced by several textures counts for each), which is stricter than a plain sum over images.
4. **Cycle reporting (Requirement 6.10).** The violation type has only `exceeds` and `indeterminate`, so a cycle is reported as `exceeds` on `maxNodeDepth` with a `detail` that says "cycle".
5. **Partial results on timeout (Requirement 8.3).** The worker returns one message, so no partial worker result exists. The checks that remain are the main-thread ones.
6. **Blocked files are preflighted too.** A `blocked` file with violations becomes `rejected` (carrying its references), so its buffer never reaches the analysis worker.
7. **Browser sizes (Requirement 11.3).** The requirement lists three viewport sizes; this design measures four, adding 1024x600 for the Short Window rule.
8. **Existing bounds label test.** `boundsAnchors` and its unit test are replaced by the planner, and the Browser check that expects `0.6 m` is updated to `0.600 m`. These are the only changes to the existing behaviour tests.
9. **Deadlines are cooperative.** `readDeadlineMs` and `parseDeadlineMs` race a promise. They cannot interrupt synchronous main-thread work or cancel `File.arrayBuffer()` and `GLTFLoader`; only the preflight and the size gate prevent that work. `docs/SAFETY.md` states this.
10. **`sharp` version.** Installed with `npm install -D -E sharp` at implementation time so `package.json` pins the exact resolved version; no version is assumed here.
