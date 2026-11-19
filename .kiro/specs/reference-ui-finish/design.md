# Design Document

## Overview

This design finishes the GLB Inspector (v0.3.0, Vite + TypeScript + Three.js 0.172) user interface to match the reference design. It keeps the current architecture: `InspectorController` owns loading and the preview variants, `AnalysisSession` owns analysis, `OptimizeSession` owns one optimization run, and `optimizeWiring.ts` connects them to the DOM. Every existing safety gate stays where it is and is not edited: preflight limits, `semantics.ts` preservation checks, the validator occurrence gate in `verify.ts` and `compare.ts`, the session `exportAllowed` flag, and the comparison worker.

The work is organised as the five implementation steps from the requirements. Each step compiles, passes `npm test`, passes the browser suites, and can be checkpointed on its own. Later steps depend only on earlier ones, never the reverse.

| Step | Scope | Requirements |
|------|-------|--------------|
| 1 | Settings storage seam (`SettingsRepository`, two adapters, injection at the composition root) | 1, 9 |
| 2 | Automatic optimize strip: pure estimate, presentational strip view, verified preview/download flow, advanced disclosure, footprint | 2, 3, 4, 5, 9 |
| 3 | Compact issue cards with a pure finding-to-action mapping | 6, 9 |
| 4 | Viewer overlays: height-first dimensions, axis gizmo, variant/camera rules | 7, 9 |
| 5 | Visual pass, verification scripts, documentation, version bump | 8, 9, 10 |

### Design decisions

- **Pure core, thin shell.** Each new behaviour is a pure function over plain data (`estimateOptimized`, `deriveStripModel`, `issueActions`, `buildCardModel`, `planAxes`, `gizmoAxes`, `focusAfter`). DOM modules only render a model and forward events. This is what makes the correctness properties testable with fast-check, which the project already uses.
- **Estimates are never trusted.** An Estimate is only display. No gate, download, or export decision reads it. Only `VerifyResult.gate` and `exportAllowed` decide downloads.
- **One source of truth for options.** The Cleanup dropdown and the Advanced checkboxes both edit the same `{dedup, prune}` state. The dropdown is a view of that state, so the two cannot disagree.
- **No new dependencies, no network.** The axis gizmo is SVG, not a second WebGL pass, so it adds no GL context or resources to lose.

## Architecture

```mermaid
flowchart TD
  main[main.ts composition root] --> repo[SettingsRepository]
  repo --> local[LocalStorageSettingsRepository]
  repo --> mem[InMemorySettingsRepository]
  main --> settings[createSettings repo]
  main --> view[InspectorView / issue cards]
  main --> wiring[optimizeWiring.ts controller]
  wiring --> est[estimateOptimized pure]
  wiring --> derive[deriveStripModel pure]
  derive --> strip[optimizeStrip.ts presentational view]
  wiring --> session[OptimizeSession unchanged gates]
  session --> verify[verify.ts + compare.ts + semantics worker]
  view --> actions[issueActions pure]
  main --> viewer[Viewer Three.js]
  viewer --> dims[planAxes + DimensionOverlay]
  viewer --> gizmo[gizmoAxes + AxisGizmo SVG]
```

Dependency direction: DOM modules import pure modules; pure modules import only types and other pure modules. `src/settings.ts` imports no adapter that touches `localStorage` except through the injected interface.

## Components and Interfaces

The interfaces are specified in detail in each step section below. In summary:

| Interface | Step | Implementations or callers |
|-----------|------|----------------------------|
| `SettingsRepository` | 1 | `LocalStorageSettingsRepository`, `InMemorySettingsRepository`, injected into `createSettings` by `main.ts` |
| `estimateOptimized(input, options)` | 2 | Called by `optimizeWiring.ts`; independent of `OptimizeSession` |
| `deriveStripModel(state)` and `renderOptimizeStrip(root, model, callbacks)` | 2 | Model derived by the controller (`optimizeWiring.ts`), rendered by the presentational view |
| `issueActions(finding)` and `buildCardModel(finding, check)` | 3 | Used by `InspectorView`; callbacks `onRevealResize`, `onInspectNormals` handled in `main.ts` |
| `visibleAxes(mode)`, `gizmoAxes(quaternion)` | 4 | Used by `DimensionOverlay`, `Viewer` and `AxisGizmo` |

## Step 1: Settings storage seam

### Repository, adapters and settings factory

New file `src/settingsRepository.ts` (interface and in-memory adapter, no browser globals):

```ts
export type MaybePromise<T> = T | Promise<T>;

export interface SettingsRepository {
  /** Raw stored text for a key, or null when absent. Never rejects for storage problems. */
  read(key: string): MaybePromise<string | null>;
  /** True when the value was persisted. False (never a throw) when persistence is unavailable. */
  write(key: string, value: string): MaybePromise<boolean>;
}

export class InMemorySettingsRepository implements SettingsRepository {
  private readonly map = new Map<string, string>();
  constructor(initial: Record<string, string> = {}) { for (const [k, v] of Object.entries(initial)) this.map.set(k, v); }
  read(key: string) { return this.map.get(key) ?? null; }
  write(key: string, value: string) { this.map.set(key, value); return true; }
}
```

New file `src/localStorageSettings.ts` is the only file that names `localStorage`:

```ts
export class LocalStorageSettingsRepository implements SettingsRepository {
  constructor(private readonly storage: () => Pick<Storage, 'getItem' | 'setItem'> | undefined = defaultStorage) {}
  read(key: string): string | null {
    try { return this.storage()?.getItem(key) ?? null; } catch { return null; }
  }
  write(key: string, value: string): boolean {
    try { const s = this.storage(); if (!s) return false; s.setItem(key, value); return true; } catch { return false; }
  }
}
function defaultStorage() {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
}
```

The storage accessor is a function so a test can inject a throwing or absent storage without touching the global.

`src/settings.ts` keeps `parseThreshold`, `parseBudget`, `DEFAULT_BUDGETS`, `Budgets` and the key table unchanged (they are pure) and replaces the four storage-parameter functions with a factory:

```ts
export interface Settings {
  loadBudgets(): Promise<Budgets>;
  saveBudget(key: BudgetKey, value: number): Promise<boolean>;
}
export function createSettings(repo: SettingsRepository = new LocalStorageSettingsRepository()): Settings;
```

`loadBudgets` reads each key with `await repo.read(...)`, parses with `parseBudget`, and falls back to the default for that key on a missing, unparseable, or throwing read. `settings.ts` contains no occurrence of `localStorage`.

### Composition root

`main.ts` builds `const settings = createSettings(new LocalStorageSettingsRepository())`. Because loading is now async, `budgets` starts as `DEFAULT_BUDGETS`, and the loaded budgets are applied in one `.then` that updates `budgets`, the Budgets dialog fields, and calls `refresh()`. Budgets are applied to stored measurements without re-analysis, so a late arrival is safe and a `LocalStorage` read resolves in a microtask, before first paint of any opened file. `setupBudgetsDialog` keeps its signature; its `onChange` calls `void settings.saveBudget(key, value)`.

Existing helpers `loadThreshold`/`saveThreshold` are removed. The only test that references them, `src/sizeCheck.test.ts`, is rewritten against `createSettings(new InMemorySettingsRepository())` and the fake-storage adapter.

### Error handling

- Blocked or absent storage: adapter `read` returns `null`, `write` returns `false`; the in-memory value still applies for the session (same as today).
- Unparseable value: `parseBudget` rejects it and the default for that key is used. Other keys are unaffected.
- A custom async backend that rejects is treated like a blocked store: `createSettings` wraps each `read`/`write` in `try/catch`.

### Checkpoint

The per-step gate (see Testing Strategy). The budget persistence checks in `verify-browser.mjs` (lines 223 and 225) must still pass unchanged. Then take the snapshot `v6.1-settings-seam`.

## Step 2: Automatic optimize strip

### Structure

| Module | Kind | Responsibility |
|--------|------|----------------|
| `src/optimize/estimate.ts` | pure | `estimateOptimized(input, options) -> EstimateResult` |
| `src/optimize/stripOptions.ts` | pure | Dropdown values, preset lens, per-texture map, staleness key |
| `src/optimize/noChange.ts` | pure | `isNoChange(report)` |
| `src/ui/optimizeStripModel.ts` | pure | `deriveStripModel(...)`, `changeText(...)`, `stripActions(...)`, `focusAfter(...)` |
| `src/ui/optimizeStrip.ts` | DOM, presentational | `renderOptimizeStrip(root, model, callbacks)`; no session, controller or analysis imports |
| `src/optimizeWiring.ts` | controller | Gathers state, calls the pure modules, forwards events to `OptimizeSession` |

`src/ui/optimizePanel.ts` is replaced by `optimizeStrip.ts`. Its still-useful pure parts (`parseMax`, `describePlan`) move to `stripOptions.ts` unchanged. `OptimizeSession`, `verify.ts` and `compare.ts` are not modified, with one exception described under "No-change outcome".

### Options model

```ts
export type CleanupPreset = 'prune' | 'prune+dedup' | 'none' | 'custom';
export type ResizePreset = 'keep' | 4096 | 2048 | 1024 | 512;

export interface StripOptions {
  dedup: boolean;
  prune: boolean;
  resize: ResizePreset;
  /** Advanced per-texture overrides, keyed by texture index. Absent means "use the preset". */
  overrides: ReadonlyMap<number, number>;
}

export const cleanupPreset = (o: Pick<StripOptions, 'dedup' | 'prune'>): CleanupPreset =>
  o.prune && o.dedup ? 'prune+dedup' : o.prune ? 'prune' : o.dedup ? 'custom' : 'none';
export const applyCleanupPreset = (p: Exclude<CleanupPreset, 'custom'>) =>
  ({ dedup: p === 'prune+dedup', prune: p !== 'none' });
```

`custom` (dedup without prune) is reachable only through the Advanced checkboxes; the dropdown then shows a read-only "Custom" entry, so no state is hidden from the user. The default state on open is `prune`, `resize: 'keep'`. This default only fills the dropdowns; nothing is transformed until the user activates "Preview optimization". (Assumption: the requirements do not name a default; "Remove unused data" is the safest option that makes the estimate informative.)

`perTextureMax(rows, options)` returns `Map<textureIndex, max>`: for every resizable row, the override if present, else the preset limit when it is not `keep`. Images shared by several textures keep the existing rule in `effectiveMaxDimensions` (the smallest value applies). The result is passed unchanged to `session.start({ perTexture })`.

`optionsKey(options)` serialises `{dedup, prune, resize, sorted overrides}` to a stable string. Staleness is `copyKey !== currentKey`.

### Estimate function

Input is plain data derived from the inspection, not from the optimize session:

```ts
export interface EstimateTexture {
  textureIndex: number;
  imageIndex: number | null;
  width: number | null; height: number | null;
  encodedBytes: number | null;
  usedByMaterials: readonly number[];
  resizable: boolean;
  /** Image digest group: textures whose images are byte-identical share the same id. */
  duplicateOf: number | null;       // imageIndex of the first identical image, else null
}
export interface EstimateInput {
  fileBytes: number;
  triangles: number | null;          // rendered triangles; null until the analysis is done
  textures: readonly EstimateTexture[];
  unusedMaterials: readonly number[]; // from the texture-usage finding evidence
}
export type EstimateRowId = 'triangles' | 'textures' | 'textureBytes' | 'fileBytes';
export interface EstimateRow { id: EstimateRowId; label: string; original: number | null; optimized: number | null }
export interface EstimateResult { rows: [EstimateRow, EstimateRow, EstimateRow, EstimateRow] }

export function estimateOptimized(input: EstimateInput, options: StripOptions): EstimateResult;
```

Rules (all pure, no I/O):

1. **Triangles.** `optimized = original`. Nothing implemented changes triangles; there is no simplification option (Requirement 2.10). When `triangles` is `null` both sides are `null` ("measuring…").
2. **Prune.** A texture is removed when, after dropping `unusedMaterials`, no material uses it. Its `encodedBytes` leave the totals and the texture count drops by one.
3. **Dedup.** A texture with `duplicateOf !== null` is merged into the first identical image: its bytes leave the totals. This is an upper-bound approximation of what the transform merges; the Measured_Value replaces it after verification.
4. **Resize.** For each surviving resizable texture with a known size and a limit `m` from `perTextureMax`, `fitDimensions(w, h, m)` (the existing pure function) gives the new size. If `changed`, the texture's bytes are scaled by `(newW*newH)/(w*h)`, rounded. Images are never enlarged.
5. **File size.** `fileBytes - (originalTextureBytes - optimizedTextureBytes)`, clamped to `[0, fileBytes]`.
6. Unknown inputs (`null` width, height or bytes) contribute no change, so an estimate never claims savings it cannot support.

The estimate is a pure function of its two arguments, so recomputing on a dropdown change (Requirement 2.8) is a plain call.

`estimateInputFrom(...)` in `optimizeWiring.ts` builds the input from `prepare()` rows (available at open, without the analysis), `analysis.measurements.metrics.triangles` (when `complete`), the `texture-usage:unused-materials` finding evidence, and `digestBytes` over image bytes (already in `src/optimize/digest.ts`). Only this adapter does I/O.

### Change text

```ts
export function changeText(original: number | null, optimized: number | null): string
// equal -> "(no change)"; either null -> ""; original === 0 -> ""; otherwise "-37.5%" / "+4.2%"
```

The sign follows the direction of `optimized - original`. Magnitude is `round(|optimized-original| / original * 1000) / 10`, with at most one decimal and no trailing `.0`. A non-equal pair whose rounded magnitude is `0` shows `<0.1%` with the correct sign, so "(no change)" appears only for exactly equal values.

### Strip view model and presentational view

```ts
export type ColumnSource = 'estimate' | 'measured';

export interface StripModel {
  title: 'Optimize a copy';
  cleanup: { value: CleanupPreset; disabled: boolean };
  resize: { value: ResizePreset; disabled: boolean; unavailableReason: string | null };
  column: { label: 'Optimized (preview)' | 'Optimized'; source: ColumnSource };
  rows: Array<{ id: EstimateRowId; label: string; original: string; optimized: string; estimate: boolean; change: string }>;
  status: { text: string; tone: '' | 'ok' | 'error'; reasons: string[] };
  actions: StripActions;
  originalPreserved: boolean;
  stale: boolean;
  advanced: { open: boolean; dedup: boolean; prune: boolean; textures: TextureRow[]; inputs: ReadonlyMap<number, string>; errors: ReadonlyMap<number, string> };
  progress: { fraction: number; text: string } | null;
  focus: FocusTarget | null;
}

export interface StripActions {
  preview: { enabled: boolean; why: string | null };
  cancel: { visible: boolean };
  download: { enabled: boolean; why: string | null };
  variantToggle: { enabled: boolean; value: PreviewVariant; optimizedEnabled: boolean };
  discard: { enabled: boolean };
}
```

`deriveStripModel(state)` takes one plain `StripState` object (availability, resize capability, options, rows, `OptimizeState<VerifyResult>`, current variant, `copyKey`, `downloadStarted`, estimate result, advanced-open flag, pending focus) and returns a `StripModel`. It reads the `VerifyResult.comparison.rows` ids `triangles`, `textures`, `textureBytes`, `bytes` for the measured column.

The action rules are the single place where download and toggle availability are decided:

- `variantToggle.enabled` and `originalPreserved` are true iff a Verified_Copy exists (`currentResult(state) !== null` and `gate.allowed && outputValid && previewAttached`).
- `download.enabled` is true iff there is a Verified_Copy, `!stale`, `gate.allowed`, `outputValid`, and the session is not running.
- When the gate fails, `download.enabled` is false and `status.reasons` carries `gate.reasons`.
- `preview.enabled` is true iff the model is available, the session is not running, and `describePlan` reports an effective change. Otherwise `preview.why` states the reason.

`optimizeStrip.ts` renders the model with native controls only: a `<select>` for each dropdown, an info button with `aria-describedby` pointing to a `role="tooltip"` element that is shown on hover and focus and dismissed with Escape, a four-row `<table>`, a segmented radio group for Original/Optimized, buttons, and a `<details>`-style disclosure implemented as a `<button aria-expanded aria-controls>` plus a region. It never imports the session, controller or analysis. Focus is preserved across re-renders by element id, as `renderOptimizePanel` does today.

Status strings come from one function: "Copy ready \u2014 previewing optimized model" when verified and the variant is optimized; "Copy ready \u2014 showing the original. Choose Optimized to preview the copy." when verified and original is shown; "No changes made" with the reasons list when unchanged; "Download started" after a download; the gate failure reason on failure. The existing `statusLine` text for refused, failed, timed-out and cancelled is reused.

### Verified preview flow

"Preview optimization" calls the existing `onStart`: `session.start({...})` runs the real transform, then `createVerifier` (preflight, preview parse, analysis, `semantics.ts` comparison in the worker, validator occurrence gate). On `done` with `gate.allowed && outputValid && previewAttached`, the existing subscription calls `controller.setVariant('optimized')`. The strip then swaps the column to Measured_Values. A stale copy (options key differs from the key stored at `onStart`) shows estimates for the new options again, an "out of date" note, and a disabled Download. The previous copy stays in the session until the next accepted run releases it, so the toggle still works. `onDownload` re-checks staleness and the gate before calling `session.createDownload()`, which itself refuses when `exportAllowed` is false. The download path is therefore guarded in three places: model, wiring, session.

### No-change outcome

`isNoChange(report: TransformReport): boolean` is true iff `resizedImages.length === 0`, every field of `before` equals the same field of `after`, and `outputBytes >= inputBytes`. In `OptimizeSession.execute`, right after the transform reply, when `isNoChange(report)` the session ends in the existing `unchanged` state (no copy, no verification, workers released) instead of continuing to verify. This only skips producing a copy that would be identical; it removes no check from any copy that can be downloaded. The reasons list comes from the per-image outcomes already in `unchanged`, plus one line "Nothing unused or duplicated was found" when cleanup was selected.

### Advanced disclosure

Collapsed by default. It holds the two cleanup checkboxes (bound to `{dedup, prune}`), the per-texture largest-side table (the current `textureTable`), and Discard copy. Discard calls `session.discard()`. Focus after removal is decided by `focusAfter` (see Focus management).

### Footprint

The strip is a bottom grid row (`grid-area: optimize`) that is always visible. Its maximum height is the v0.3.0 open-panel budget: `calc(2.75rem + clamp(8rem, 28dvh, 18rem))`, stored as `--strip-max`. At 600 px high that is 212 px. Layout inside the strip at widths of 900 px and above: controls and buttons in the left column, the comparison table in the right column. Below 900 px it stacks. The strip body has `overflow: auto` and `min-height: 0`, so content beyond the budget scrolls inside the strip and never shrinks the viewer. The existing `.viewer-pane { min-height: 15rem }` (240 px) stays. If the header and summary rows leave less than 240 px at 1024x600 with the strip at its budget, the strip budget is reduced for that height until the browser check passes; the viewer minimum is the fixed constraint.

### Focus management

```ts
export type FocusTarget = 'preview' | 'cancel' | 'status' | 'resize-select';
export function focusAfter(event: 'start' | 'finish' | 'cancel' | 'discard' | 'resize-options', m: Pick<StripModel, 'actions'>): FocusTarget
```

`start` goes to `cancel`; `finish` goes to `status`; `cancel` and `discard` go to `preview` when it is enabled, else `status`; `resize-options` goes to `resize-select`. The result is always an element that exists and is not disabled (the existing code already avoids focusing a disabled Create button; this generalises it).

### Test impact (unit)

`src/ui/optimizePanel.test.ts` is replaced by `optimizeStrip.test.ts` and `optimizeStripModel.test.ts`. `modelLifetime*.test.ts`, `session.*.test.ts` and `verify.test.ts` are unchanged apart from one added case in `session.lifecycle.test.ts` for the no-change path.

### Checkpoint

The per-step gate with all three browser suites (with the changes listed in the testing strategy), then the snapshot `v6.2-optimize-strip`.

## Step 3: Compact issue cards

### Pure mapping

New file `src/ui/issueActions.ts`:

```ts
export type IssueAction =
  | { kind: 'locate'; target: Target }
  | { kind: 'resize-options' }
  | { kind: 'inspect-normals'; target: Target };

export const TEXTURE_BUDGET_CHECKS: ReadonlySet<string> = new Set(['texture-budget']);
export const NORMAL_CHECKS: ReadonlySet<string> = new Set(['winding-consistency']);

export function issueActions(f: Pick<Finding, 'checkId' | 'targets'>): IssueAction[];
```

Rules, in order: `locate` with the first target whose `kind !== 'file'`, if any; `resize-options` if `checkId` is in `TEXTURE_BUDGET_CHECKS`; `inspect-normals` with the same locatable target if `checkId` is in `NORMAL_CHECKS` and a locatable target exists. The two check-id sets are constants in one file so a new normal-related check is added in one place. (Checked against `src/analysis/surfaces.ts`: `winding-consistency` is the only existing check whose action text points to the Normals view.) Whether the buttons are enabled (preview available, optimize strip present) is decided in the view from `InspectorContext`, not in the mapping.

### Card model

```ts
export interface CardModel {
  id: string; severity: Severity; badge: string; title: string;
  objects: Array<{ label: string; target: Target; locatable: boolean }>;
  rowLabel: 'Details' | 'Explanation'; rowText: string;
  actions: IssueAction[];
  evidence: Array<{ key: string; value: string }>;
  recommended: string; source: string;
}
export function buildCardModel(f: Finding, check: CheckResult): CardModel;
```

`rowLabel` is `Explanation` for inspector findings and `Details` for Khronos validator findings; `rowText` is `f.summary`. `evidence` reuses `humanKey` and `formatEvidence`.

### View changes in `inspectorView.ts`

Card layout: header (severity badge and title, no longer a button), Object row (chips from `objects`), the Details/Explanation row clamped to two lines with `-webkit-line-clamp: 2`, an action row, and a "Details" toggle button (`aria-expanded`, `aria-controls`) that reveals the full summary, evidence, recommended action and source. No card is expanded by default, including errors. The `expanded` set is kept so open cards survive progress updates, as now.

Action handlers:

- `locate` calls `onSelect(target, true)` as today.
- `resize-options` calls new callback `onRevealResize()`. In `main.ts` it calls `optimize.revealResize()`, which scrolls the strip into view (`block: 'nearest'`), opens Advanced only when the preset dropdown is unavailable, and focuses the Resize dropdown via `focusAfter('resize-options', ...)`.
- `inspect-normals` calls new callback `onInspectNormals(target)`. `main.ts`'s `select()` now returns `boolean` (false when it refuses because the optimized variant is shown). Only when it returns true does the callback call `setMode('normals')`, so the Normals view is never shown for a different model than the selection.

"Passed checks (N)" already exists as a collapsed fold with N computed from `status === 'passed'`; it is covered by a property and left otherwise unchanged. On narrow screens `select(..., true)` already switches to the Viewer tab.

### Checkpoint

The per-step gate with the card-related browser checks updated, then the snapshot `v6.3-issue-cards`.

## Step 4: Viewer overlays and camera

### Height-first dimensions

`DimensionOverlay` gains an axis filter. New pure function in `dimensions.ts`:

```ts
export type DimensionMode = 'off' | 'height' | 'all';
export function visibleAxes(mode: DimensionMode): ReadonlySet<Axis>;
// off -> {}, height -> {height}, all -> {height, width, depth}
```

`Viewer.setBoundsVisible(boolean)` is replaced by `setDimensionMode(mode)`. With a model displayed and bounds known, mode is at least `height`, so the Height_Label and the bounding box are always present (Requirement 7.3). The Dimensions_Toggle (`#bounds-toggle`) now defaults to unchecked and switches between `height` and `all`; it stays disabled when no bounds exist. `planDimensions` already plans all three axes; `DimensionOverlay.render` filters the plan by `visibleAxes(mode)`, so the layout planner and its tests are untouched. The bounding box drawn by `boundsOverlay.ts` is always visible with the height label; confirm at implementation that the box and the label are drawn together and adjust `Viewer` if the box is currently tied to the toggle.

### Selection outline

The highlight already renders in the overlay scene in violet (`selectionOverlay.ts`). Step 4 changes only the colour constant to the reference purple and confirms the outline is still drawn on top in wireframe mode (existing browser check at `verify-browser.mjs:145`).

### Axis gizmo

New pure function in `src/viewport/gizmo.ts`:

```ts
export interface GizmoAxis { axis: 'x' | 'y' | 'z'; x: number; y: number; depth: number }
/** Unit axis directions rotated into camera space, then flattened to 2-D with y up. */
export function gizmoAxes(cameraQuaternion: readonly [number, number, number, number]): GizmoAxis[];
```

`AxisGizmo` (DOM, SVG, about 64x64 px) is appended to the viewer pane at the bottom-left, draws three labelled lines from the centre using `gizmoAxes`, and sorts by `depth` so the nearer axis is drawn last. It is updated from the viewer's existing render loop only when the quaternion changes. It is `aria-hidden` (decorative; the view keys remain the accessible path). Its element is added to the `reserved` list passed to `Viewer.tryCreate`, so the dimension planner keeps labels clear of it. Because it is SVG, it needs no extra WebGL state and survives a lost context.

### Camera on variant switch

Already implemented: `bindModelDisplay` swaps models without touching the camera, and `verify-optimize.mjs` lines 125 to 200 check position and target. Zoom is part of position for the perspective camera, so the same check covers it; the check is extended to also compare `camera.zoom` and fov through `__viewerDebug.camera()`. The first display of the optimized copy uses the same camera (Requirement 7.7) because no re-frame is triggered on `setVariant`. "Frame model" remains and frames the displayed model.

### Status chips

The five chips (errors, warnings, review, passed, not checked) already come from `summaryView.ts`. Step 4 changes no logic; the browser check asserts exactly five `[data-stat]` chips are present in the header area when a model is open.

### Checkpoint

The per-step gate with the dimension checks updated, then the snapshot `v6.4-viewer-overlays`.

## Step 5: Visual pass, scripts, docs, release

- **CSS (`style.css`).** Dark header strip, card panels with a larger radius and a border, amber primary buttons (`--amber` custom property used by `.btn--primary`, which covers "Export report" and "Download copy"), segmented toggle, strip layout rules. The "Samples" and "Budgets" buttons stay in `.topbar__actions`. Focus rings stay visible on every interactive element, including `select`, info buttons and the disclosure.
- **Layout tests.** `layoutCss.test.ts` already asserts grid areas, the viewer minimum and the optimize row. It gains assertions for `--strip-max` and for `min-height: 15rem` on the viewer; existing assertions are kept.
- **Scripts.** `verify-browser.mjs`, `verify-optimize.mjs` and `verify-e2e.mjs` are updated as listed under Testing Strategy. They are the only places where pixel, layout and download behaviour are exercised in a real browser.
- **Docs.** `README.md`, `docs/CHANGELOG.md`, `docs/KIRO_CONTRIBUTIONS.md` describe Requirements 1 to 8. `docs.test.ts` already constrains the contributions record (claims only in allowed sections) and the README structure; text is written to satisfy it. Add a short "Estimates versus measured values" note to the README.
- **Version.** `package.json` and `src/version.ts` go from 0.3.0 to 0.4.0 (a UI feature release). A small example test asserts the two agree.
- **Final checkpoint.** The per-step gate, with the browser suites covering 1440x900, 1024x600 and 390x844, then the snapshot `v6.5-release`. No publishing step is added.

## Data Models

```ts
// Step 1
type MaybePromise<T> = T | Promise<T>;
interface SettingsRepository { read(key: string): MaybePromise<string | null>; write(key: string, value: string): MaybePromise<boolean>; }

// Step 2
interface StripOptions { dedup: boolean; prune: boolean; resize: ResizePreset; overrides: ReadonlyMap<number, number>; }
interface EstimateInput { fileBytes: number; triangles: number | null; textures: readonly EstimateTexture[]; unusedMaterials: readonly number[]; }
interface EstimateResult { rows: [EstimateRow, EstimateRow, EstimateRow, EstimateRow] }
interface StripModel { /* see Step 2 */ }

// Step 3
type IssueAction = { kind: 'locate'; target: Target } | { kind: 'resize-options' } | { kind: 'inspect-normals'; target: Target };
interface CardModel { /* see Step 3 */ }

// Step 4
type DimensionMode = 'off' | 'height' | 'all';
interface GizmoAxis { axis: 'x' | 'y' | 'z'; x: number; y: number; depth: number }
```

No persisted data format changes. The four existing storage keys keep their names (`glb-inspector.sizeThresholdMiB`, `maxTriangles`, `maxMaterials`, `maxTextureDimension`), so settings saved by 0.3.0 still load. Dropdown choices are not persisted.

## Error Handling

| Situation | Behaviour |
|-----------|-----------|
| `localStorage` blocked, absent, or throws | Adapter returns `null` / `false`; defaults apply; no error reaches the caller |
| Stored budget unparseable | Default for that key; other keys unaffected |
| Async repository rejects | `createSettings` catches and treats as blocked |
| Estimate input has unknown sizes | Those textures contribute no change; triangles `null` shows "measuring…" |
| Resize capability probe fails | Resize dropdown is disabled with the reason; cleanup still works; estimates assume `keep` |
| Verification gate fails | Failure reasons shown; Download and variant toggle disabled; copy not downloadable |
| Options changed after a copy exists | Copy marked stale; Download disabled until "Preview optimization" runs again |
| Transform produces no change | Session ends in `unchanged`; "No changes made" with reasons; no copy kept |
| Run refused, failed, cancelled, timed out | Existing session behaviour and status text; workers and URLs released |
| `exportAllowed` false | `session.createDownload()` returns null; Download stays disabled |
| Locate or Inspect normals while the optimized variant is shown | Existing toast asks to switch to Original; the Normals view is not entered |
| Preview unavailable (no WebGL, blocked file) | Locate and Inspect normals buttons disabled with the existing title text |
| WebGL context lost | Gizmo (SVG) unaffected; dimension overlay behaviour unchanged |

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Prework reflection: the three settings-degradation criteria were kept as two properties (degraded storage, unparseable value). The estimate criteria 2.3, 2.8 and 2.10 were merged into a totality/purity property and a dominance property. Action-availability criteria 3.7, 3.8, 3.9, 3.11, 3.12 and 9.1 were merged into one property over the pure action function, with staleness kept separate because it has its own generator. The three issue-action criteria 6.6, 6.8 and 6.10 stay separate because they have different triggers. Criteria that are layout, visual or process steps are covered by browser checks or examples, not properties.

### Property 1: Settings round trip across repositories

For any budget key, any valid value for that key, and any `SettingsRepository` implementation (in-memory, fake `Storage`, or an asynchronous wrapper that resolves on a later tick), saving the value through `createSettings(repo)` and then loading budgets yields that value for the key and the defaults for all other keys.

**Validates: Requirements 1.1, 1.4, 1.9**

### Property 2: Degraded storage yields defaults without errors

For any sequence of reads and writes over any keys and values, when the storage accessor is absent or throws on every access, `LocalStorageSettingsRepository.read` returns `null`, `write` returns `false`, none of them throws, and `loadBudgets` returns `DEFAULT_BUDGETS`.

**Validates: Requirements 1.7**

### Property 3: Unparseable stored values fall back per key

For any budget key and any stored string that `parseBudget` rejects, `loadBudgets` returns the default for that key, and for any other key that holds a valid value it returns that value.

**Validates: Requirements 1.8**

### Property 4: Estimate is total, deterministic and never worse than the original

For any `EstimateInput` and any `StripOptions`, `estimateOptimized` returns exactly four rows with ids `triangles`, `textures`, `textureBytes`, `fileBytes` in that order, returns equal results when called twice, and for every row with known values `0 <= optimized <= original`. The triangles row has `optimized === original`.

**Validates: Requirements 2.3, 2.5, 2.8, 2.10**

### Property 5: Estimate is neutral when nothing is selected

For any `EstimateInput`, with `dedup = false`, `prune = false`, `resize = 'keep'` and no overrides, every row has `optimized === original`.

**Validates: Requirements 2.7, 2.9**

### Property 6: Estimate is monotonic in the chosen operations

For any `EstimateInput`, enabling an additional cleanup flag never increases `textures`, `textureBytes` or `fileBytes`, and lowering the resize limit from one preset to a smaller preset never increases `textureBytes` or `fileBytes`.

**Validates: Requirements 2.8**

### Property 7: Change text is signed, exact on equality, and rounded to one decimal

For any pair of non-negative numbers with `original > 0`: if they are equal the text is `(no change)`; otherwise the text starts with `-` when `optimized < original` and `+` when `optimized > original`, and its numeric part equals `|optimized - original| / original * 100` rounded to one decimal (or `<0.1%` when that rounds to zero).

**Validates: Requirements 2.6, 2.7**

### Property 8: Cleanup preset lens round trip

For any `{dedup, prune}`, `applyCleanupPreset(cleanupPreset(x))` equals `x` for every state whose preset is not `custom`, and `cleanupPreset` returns `custom` exactly when `dedup && !prune`.

**Validates: Requirements 2.1, 4.2**

### Property 9: Column source follows verification

For any strip state, `column.source` is `measured` and the label is `Optimized` if and only if a Verified_Copy exists and is not stale; otherwise `column.source` is `estimate`, the label is `Optimized (preview)`, and every row has `estimate === true`. When the source is `measured`, each row's values equal the corresponding `VerifyResult.comparison.rows` entries (`triangles`, `textures`, `textureBytes`, `bytes`).

**Validates: Requirements 2.4, 3.3**

### Property 10: Download and toggle availability are gated

For any strip state, `download.enabled` is true if and only if a Verified_Copy exists, it is not stale, `gate.allowed` is true, `outputValid` is true, and the session is not running. `variantToggle.enabled` and `originalPreserved` are true if and only if a Verified_Copy exists. In particular, `download.enabled` implies `gate.allowed`.

**Validates: Requirements 3.7, 3.8, 3.9, 3.12, 9.1**

### Property 11: Changing options makes a copy stale

For any two `StripOptions` values that differ in `dedup`, `prune`, `resize`, or any override, `optionsKey` returns different strings, a copy made with the first is stale under the second, and `download.enabled` is false. For equal options the keys are equal and the copy is not stale.

**Validates: Requirements 3.11**

### Property 12: No-change detection

For any `TransformReport`, `isNoChange` is true if and only if `resizedImages` is empty, every property count in `before` equals the matching count in `after`, and `outputBytes >= inputBytes`.

**Validates: Requirements 3.6**

### Property 13: Locate action iff a locatable target exists

For any finding, `issueActions` contains a `locate` action if and only if at least one target has `kind !== 'file'`, and the action's target is the first such target.

**Validates: Requirements 6.6**

### Property 14: Resize options action iff texture budget

For any finding, `issueActions` contains `resize-options` if and only if `checkId` is in `TEXTURE_BUDGET_CHECKS`, whatever its targets are.

**Validates: Requirements 6.8**

### Property 15: Inspect normals action iff normal finding with a target

For any finding, `issueActions` contains `inspect-normals` if and only if `checkId` is in `NORMAL_CHECKS` and at least one target has `kind !== 'file'`; its target equals the target of the `locate` action.

**Validates: Requirements 6.10, 6.11**

### Property 16: Card model reflects the finding

For any finding and check, `buildCardModel` returns the finding's id, severity and title unchanged, one `objects` entry per target (so the chip count equals the target count), `rowText` equal to the summary, and an `evidence` entry for every evidence key.

**Validates: Requirements 6.1, 6.2, 6.3**

### Property 17: Passed-checks title counts passed checks

For any list of check results, the Passed checks group title is `Passed checks (N)` where `N` is the number of results whose status is `passed`.

**Validates: Requirements 6.12**

### Property 18: Dimension axes are nested by mode

For any mode, `visibleAxes('off')` is empty, `visibleAxes('height')` is exactly `{height}`, `visibleAxes('all')` is `{height, width, depth}`, and `visibleAxes(a)` is a subset of `visibleAxes(b)` whenever `a` precedes `b` in the order `off`, `height`, `all`. For any plan from `planDimensions`, the dimensions rendered under mode `height` are those of the plan whose axis is `height`.

**Validates: Requirements 7.3, 7.4**

### Property 19: Gizmo axes are a rotation of the unit frame

For any unit quaternion, `gizmoAxes` returns three axes whose 3-D camera-space vectors (`x`, `y`, `depth`) each have length 1 within 1e-9 and are pairwise orthogonal within 1e-9. For the identity quaternion, `x` points right, `y` points up and `z` points toward the viewer.

**Validates: Requirements 7.5**

### Property 20: Focus always lands on a usable control

For any strip model and any event, `focusAfter` returns a target whose control exists in the rendered model and is not disabled; when `preview` is disabled the result for `cancel` and `discard` is `status`.

**Validates: Requirements 9.4**

## Testing Strategy

### Approach

Both unit tests and property tests are used. Properties 1 to 20 are implemented with fast-check (already a dev dependency, 3.23.2) and Vitest, with at least 100 runs each. Each property test carries a tag comment in the form `Feature: reference-ui-finish, Property N: <title>`. Example tests cover wiring, DOM structure, focus, and text. Property-based testing is not used for layout, colour, pixels, tooltips, or the real transform; those are browser checks and the existing session tests.

### Step-by-step unit and property tests

| Step | New or changed test files | What they cover |
|------|---------------------------|-----------------|
| 1 | `src/settings.test.ts` (new), `src/localStorageSettings.test.ts` (new), `src/sizeCheck.test.ts` (updated) | Properties 1 to 3; the source of `settings.ts` has no `localStorage` token; default repository is the local adapter when none is injected (stubbed global); `InMemorySettingsRepository` works with `localStorage` replaced by a throwing getter |
| 2 | `src/optimize/estimate.test.ts`, `src/optimize/stripOptions.test.ts`, `src/optimize/noChange.test.ts`, `src/ui/optimizeStripModel.test.ts`, `src/ui/optimizeStrip.test.ts` (all new); `session.lifecycle.test.ts` (one case added); `optimizePanel.test.ts` (removed, cases ported) | Properties 4 to 12 and 20; strip DOM: title, two dropdowns with the five and three option labels, tooltips, collapsed Advanced with `aria-expanded`, keyboard toggle, no simplification control text |
| 3 | `src/ui/issueActions.test.ts` (new), `src/ui/ui.test.ts` (updated) | Properties 13 to 17; cards hide evidence until Details is activated and expose `aria-expanded`; Resize options focuses the dropdown (jsdom) |
| 4 | `src/viewport/dimensions.test.ts` and `dimensionOverlay.test.ts` (updated), `src/viewport/gizmo.test.ts` (new) | Properties 18 and 19; overlay shows only the height label under mode `height`, all three under `all` |
| 5 | `src/layoutCss.test.ts` (updated), `src/docs.test.ts` (updated), `src/version.test.ts` (new) | `--strip-max`, viewer minimum, amber primary token; docs name the changes; `package.json` version equals `src/version.ts` and is greater than 0.3.0 |

The 563 existing tests keep passing. Only tests that assert changed UI are edited: `ui.test.ts` (card structure), `optimizePanel.test.ts` (replaced), `sizeCheck.test.ts` (settings API), `dimensionOverlay.test.ts` (default mode), and the layout and docs tests above.

### Browser suites

Run per step with the existing commands: `npm run build`, then `node scripts/verify-browser.mjs preview`, `npm run verify:optimize`, `npm run verify:e2e`. Each suite also keeps its network and console checks (every request stays on the app origin; no unexpected console error or CSP violation).

**`scripts/verify-browser.mjs` changes**

| Existing check (line) | Change | Step |
|-----------------------|--------|------|
| Dimension labels H/W/D shown with a clean sample (101) | Open the sample, assert only `H 0.740 m` is shown; enable `#bounds-toggle`, then assert `W 0.600 m` and `D 0.600 m` | 4 |
| Defect sample: errors expanded, evidence present (186) | Assert no card is expanded initially and no evidence text is visible; activate Details on the UV card, assert `aria-expanded="true"` and evidence text | 3 |
| Locate object (190), material chip (194) | Selector update only (the Locate button keeps `data-act="locate"`) | 3 |
| Mobile "Locate object switches to the viewport" (299) | Unchanged | 3 |
| Texture budget (206, 209) | Add: the texture-budget card shows `Resize options`; activating it makes `document.activeElement.id` the Resize dropdown id | 3 |
| Layout, small screen (292) | Add `scrollWidth <= clientWidth` at 1440x900, 1024x600 and 390x844; at 1024x600 add `viewer-pane` height >= 240 and strip height <= `--strip-max` | 2, 5 |
| Accessibility names (165) | Covers the new selects, info buttons, disclosure and gizmo (gizmo is `aria-hidden`) | 2, 4 |
| New | Five `[data-stat]` chips present with a model open; the axis gizmo is inside the bottom-left quadrant of `#viewer-pane`; purple outline pixels after selection; Samples and Budgets buttons present; Export report background is amber | 4, 5 |
| New (step 1) | Reload persistence of budgets still passes (223, 225) with the async loader | 1 |
| Initial state: Export disabled (74) | Unchanged | - |

**`scripts/verify-optimize.mjs` changes**

| Existing check (line) | Change | Step |
|-----------------------|--------|------|
| Panel collapsed at start with `aria-expanded` (106, 110, 122, 129) | Replace with strip checks: the strip is visible without opening anything, shows the title and both dropdowns; Advanced is collapsed and toggles with Enter and Space; with no model, Preview, Download and the toggle are disabled | 2 |
| Layout 1280x600 viewer shrinks when the panel opens (124, 130, 142, 146) | Replace with: opening the sample leaves viewer height >= 240 at 1024x600; opening and closing Advanced and switching tabs leaves the viewer rect and camera unchanged | 2, 5 |
| Cancel (154 to 156), unsupported content (291, 292), new model cancels (301) | Selector update (`#opt-start` becomes the Preview button id); behaviours unchanged | 2 |
| Textures tab table (165 to 168, 245 to 247) | Move to the Advanced region; open it before asserting | 2 |
| Result headline `Reduced by` and comparison table (175, 176) | Assert the four strip rows and the "(preview)" label before the run, measured label and values after; the strip rows equal the `VerifyResult.comparison.rows` entries; assert estimate and measured values have the same direction on `optimize-demo.glb` (no exact match required) | 2 |
| Download (217 to 219), discard (222), re-open (227) | Selector update; assert the status text `Download started`; assert Download is disabled after changing a dropdown (stale) and enabled again after a new Preview | 2 |
| Toggle (200 to 211) | Selector update to the segmented control; one model rendered after each switch; camera position, target and zoom unchanged | 2, 4 |
| Scope (306) | Keep: no simplify, decimate, repair, topology or weld control text anywhere in the strip, including Advanced | 2 |
| New | Estimates appear within the analysis time after open with no click; changing Resize to `Max 512` changes the Textures size estimate; `None` + `Keep original` shows `(no change)` in every row; a no-op run shows `No changes made` with reasons | 2 |
| Network/console (308, 309) | Unchanged | - |

**`scripts/verify-e2e.mjs` changes**

The flow opens the lounge chair, inspects, locates, and finishes with an optimized copy and download. Update selectors for the strip and the Details toggle, add the "Preview optimization" then "Download copy" path through the new buttons, assert the downloaded file name and bytes still match the existing expectations, and add one pass at 390x844 that confirms the strip is reachable and the Findings tab still shows the card actions. The step-2 `Download started` status and the "Original preserved" badge are asserted here as well.

### Per-step gate

For each step: `npm run build` (runs `tsc --noEmit`, Vite build and `check-dist.mjs`), `npm test`, the three browser suites against the built output, then a checkpoint before the next step begins. The project folder is not a git repository, so a checkpoint is a `robocopy` snapshot to `D:\work\rendervis\GLB-Inspector-checkpoints\v6.<step>-<name>` (excluding `node_modules`, `dist` and `verify-output`), not a commit or tag. The exact command list is in `tasks.md` (Overview); it runs each browser suite in `preview`, `preview nocsp` and `dev` modes. A step is not complete while any of these fail.
