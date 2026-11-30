# Design Document

## Overview

This design fixes the ten owner-reported problems in the Edit/Optimize experience of GLB Inspector and adds the UV-mapping and pivot/position controls the owner asked for. It touches styling (`src/style.css`), the verdict and report pipeline (`src/profiles/*`, `src/report.ts`, `src/reportHtml.ts`), the strip and editor UI (`src/ui/optimizeStrip.ts`, `src/ui/optimizeStripModel.ts`, `src/ui/editDetail.ts`, `src/ui/editDetailModel.ts`), the preview/selection wiring (`src/optimizeWiring.ts`, `src/optimize/simplifyPreview.ts`), the pure placement and planning modules (`src/optimize/placement.ts`, `src/optimize/runPlan.ts`, `src/optimize/stripOptions.ts`), the transform library (`src/optimize/transform/*`), the semantic comparison (`src/optimize/semantics.ts`, `src/optimize/compressedGeometry.ts`), the inspector context (`src/inspectionContext.ts`, `src/ui/inspectorView.ts`), and the layout tests (`src/layoutCss.test.ts`). It adds one new capability, UV editing, as a new pure module plus a new transform step, following the existing shape of the placement feature.

No backend, no network call, no push or deploy. Every edit still produces a copy; the original bytes are never mutated (Requirement 11.1), and the Export_Gate (`canDownload` in `src/optimize/compare.ts`) still blocks on any verification failure (Requirement 11.2).

### Decisions carried into this design

These are called out because the requirements document left them to the design:

- **UV accessor sharing (7.8):** **split** the accessor (copy-on-write) rather than block. The transform library already renumbers accessors freely during cleanup, so giving the edited primitives their own accessor is a small, well-understood step, and it keeps the user's edit from being refused just because glTF-Transform's deduplication happened to merge two unrelated primitives' UVs. Blocking would be surprising ("my edit was rejected because of an optimization I didn't ask for"). The design records which path was taken in the Expected_Change_Manifest and tells the user in the panel ("This UV set is also used by *N* other part(s); they keep their own copy.").
- **Existing `KHR_texture_transform` on an affected slot (7.9):** **block**, not compose. Composing an affine UV transform that is partly expressed as vertex data and partly as a material-level matrix is exactly the kind of change that is hard to verify byte-for-byte and easy to get subtly wrong (order of the two transforms, point of composition, texel density computed from which one). Requirement 7.5 already says the Inspector must not add `KHR_texture_transform`; blocking when one already exists keeps the feature's semantics simple and keeps the semantic comparison exact. The panel names the extension and the slots and explains why.
- **Pivot in glTF terms (Requirement 8, option A, anchor-based):** a GLB has no pivot separate from position, so "set pivot" means "move the model so that a chosen anchor point of its measured world bounds sits at the file origin (plus an optional Move offset)". It is expressed as one uniform scale factor and one world offset written into the local transforms of the **root nodes of the default scene only**, by the existing placement step (`placeRoot` / `placedMatrix` / `applyPlacement`), exactly as "Place on floor and centre" and "Fix units" are written today. No node is inserted, renamed or reparented, and no child node transform changes, so hierarchy, names, geometry and materials stay as they are. The previous counter-offset approach (offset the root and counter-offset its children so that world geometry stays fixed) is **removed**: it moved nothing in world space and so could not place the model at the origin. Animations and skins that conflict with moving the roots are refused with the existing `placementRefusal` / `placementProblem` reasons (Requirement 8.16), and the semantic comparison verifies the result from world-space bounds, the technique `verify.ts` (`checkPlacement`) already uses.
- **Baked/atlas detection (7.10):** implemented as a pure, deterministic heuristic over UV data already read by `src/analysis/surfaces.ts` (uv-overlap check) and `src/analysis/accessors.ts` (texture-slot UV sets): a set is flagged baked/atlas when every UV lies in [0,1] **and** the set shows no out-of-range coordinates **and** (the overlap check reports no meaningful overlap, i.e. it looks like packed, non-repeating islands, **or** the UV set is used only by occlusion/lightmap-style slots). A set with any UV outside [0,1] is always treated as tiled (Requirement 7.11) and overrides the heuristic.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ main.ts                                                                      │
│  - view-mode buttons (unchanged) -> setMode()                               │
│  - mobile tabs (data-mtab) -> extended with the Editor_Panel's own reachable │
│    area inside the "viewer" tab                                             │
└───────────────┬───────────────────────────────────────────┬─────────────────┘
                │ selection store (src/ui/selection.ts)      │ controller state
                ▼                                           ▼
┌───────────────────────────────┐   ┌─────────────────────────────────────────┐
│ optimizeWiring.ts              │   │ inspectionContext.ts                    │
│  - selectedPart() (existing)   │   │  - ShownModel: 'original' | 'preview'   │
│  - editSession state:          │   │    | 'copy' (preview is NEW)            │
│    target, sessionId,          │   │  - buildInspectorContext() reads the    │
│    generation, pending edits   │   │    editSession's live preview buffer    │
│    per object (geometry/UV/    │   │    when Edit mode is open               │
│    pivot/move)                 │   └───────────────┬─────────────────────────┘
└───────────────┬────────────────┘                   │
                │                                     ▼
                ▼                           ┌───────────────────────────┐
┌────────────────────────────┐              │ ui/inspectorView.ts        │
│ ui/editDetail.ts (moved)    │              │  - Shown_Version label     │
│  Editor_Panel: docked next  │              │  - Object_Info section     │
│  to viewer, mode-aware      │              │    (new) vs Whole_File     │
│  contents via editorFor-    │              │    Totals (existing)       │
│  Mode(ViewMode)             │              └───────────────────────────┘
└───────┬─────────┬───────────┘
        │         │
        ▼         ▼
┌───────────────┐ ┌───────────────────┐        ┌───────────────────────────┐
│ simplifyPreview│ │ uvPreview.ts (new) │        │ optimize/transform/*       │
│  throttled,    │ │  throttled UV      │  Apply │  - apply.ts: + applyUv    │
│  tagged preview│ │  preview, same      │ ─────▶ │    Edit; existing         │
│  requests      │ │  tagging scheme     │        │    applyPlacement (anchor)│
└───────────────┘ └────────────────────┘          │  - types.ts: + UvEditOp   │
                                                    └──────────┬─────────────┘
                                                               ▼
                                                    ┌───────────────────────────┐
                                                    │ semantics.ts                │
                                                    │  ExpectedChanges + uv;      │
                                                    │  placement covers anchor    │
                                                    │  compareSemantics() checks  │
                                                    │  world-space positions and  │
                                                    │  the affine UV change       │
                                                    └───────────────────────────┘
```

Rendering/view-mode diagnostics (`src/viewport/diagnosticViews.ts`) stay override-material-only and untouched in spirit; the UV checker already samples `TEXCOORD_0` through the mesh's own geometry, so a UV_Edit that rewrites `TEXCOORD_0` is visible through the existing checker view with no changes to `DiagnosticViews` (Requirement 5.8).

## Components and Interfaces

### 1. Menus (Requirement 1) — `src/style.css`

- Add explicit, tested colour pairs for `.menu__item` normal/hover/focus/selected text-on-background, replacing the inherited dark-bar text colour. Add `.menu__item[aria-current="true"]` with a visible left-border/background distinct from hover.
- Replace the fixed `right: 0` anchor with a **clamped position** computed in a small pure helper (`src/ui/menuPosition.ts`, new) that takes the trigger's bounding rect, the panel's natural size, and the viewport size, and returns `{ left, top, maxHeight }` such that the panel never leaves the viewport and scrolls internally when too tall. The menu's `<details>`/`<summary>` element keeps using `position: fixed` with these computed inline styles instead of a single static CSS rule, recalculated on open and on resize.
- Escape-to-close and click-outside-to-close already exist for `<details>`-based menus in most of this codebase's patterns; this spec adds the missing listener(s) if absent and a unit test for both paths.

```ts
// src/ui/menuPosition.ts (new, pure)
export interface Rect { left: number; top: number; width: number; height: number }
export interface MenuPlacement { left: number; top: number; maxHeight: number }

/** Clamps a panel anchored below `trigger` so it stays fully inside `viewport`, scrolling internally if too tall. */
export function placeMenu(trigger: Rect, panel: { width: number; height: number }, viewport: { width: number; height: number }, margin = 8): MenuPlacement {
  const left = Math.min(Math.max(margin, trigger.left + trigger.width - panel.width), viewport.width - panel.width - margin);
  const top = trigger.top + trigger.height + 6;
  const maxHeight = Math.max(80, viewport.height - top - margin);
  return { left: Math.max(margin, left), top, maxHeight };
}
```

### 2. Texture resolution in Advanced (Requirement 2)

- `stripOptions.ts`: add `floorOptions(largestSide: number): ResizePreset[]` — pure, returns the fixed ladder values `[4096, 2048, 1024, 512]` filtered to `<= largestSide`, plus `'keep'` always included as the last option.
- `stripOptions.ts`: add `clampFloor(stored: ResizePreset, largestSide: number): { floor: ResizePreset; changed: boolean }` — if `stored !== 'keep' && stored > largestSide`, returns the largest allowed option (or `'keep'` if none fit) with `changed: true`; otherwise returns the input unchanged.
- `runPlan.ts`: `planRun` already only uses `floor` to gate the size ladder and never compares it to the Budgets cap directly; this design adds an explicit assertion-style guard at the call site (`optimizeWiring.ts`) that always calls `clampFloor` before building `RunInputs.floor`, so the contradictory pair (max 512, floor 1024) structurally cannot reach `planRun`. `runPlan.ts` itself gets a defensive `Math.min(floor, budgets.maxTextureDimension)` style clamp inline (belt-and-braces, pure, no behavior change for already-valid input).
- `ui/optimizeStrip.ts` / `optimizeStripModel.ts`: move the `#opt-budget-floor` control's markup into the Advanced section (same element id, so existing tests and styling selectors keep working), add the explanatory sentence from 2.3, disable it while a run is in progress (existing `disabled` wiring pattern used elsewhere in the strip), and show the one-line "Lowest allowed resolution changed from X to Y because it was above the Budgets limit" note when `clampFloor` reports `changed`.
- The read-only Budgets line in the main column reuses the existing "Edit budgets" button and budget-reading code already used elsewhere in the strip (no new data source).

### 3. Destination verdict with reasons (Requirement 3)

New pure module `src/profiles/verdictResult.ts`:

```ts
export type ResultLabel = 'Meets the checked requirements' | 'Needs corrections' | 'Incomplete check';

export interface VerdictReason { text: string; advisory: boolean; target?: Finding['targets'][number] }
export interface DestinationResult { label: ResultLabel; destinationLabel: string; reasons: VerdictReason[]; shownVersion: 'Original' | 'Work-in-progress preview' | 'Verified copy'; sourceNote: string }

/** Requirement 3.2-3.4, 3.10: any validator error forces "Needs corrections"; a required 'unknown' forces "Incomplete
 * check" only when nothing already failed; everything else maps from the existing VerdictStatus. */
export function resultLabelFor(status: VerdictStatus, validatorErrors: number): ResultLabel {
  if (status === 'not-accepted' || validatorErrors > 0) return 'Needs corrections';
  if (status === 'cannot-tell') return 'Incomplete check';
  return 'Meets the checked requirements'; // 'accepted' and 'accepted-with-warnings'
}

export function reasonsFor(v: Verdict, label: ResultLabel): VerdictReason[] { /* walks v.results, building the three
  reason shapes described in Requirement 3.5 */ }
```

- `verdictNote` in `verdictFor.ts` is replaced by a one-sentence `scopeNote(v: Verdict): string` that states the result covers the checked requirements only (no "platform makes the final decision"), keeping `v.rulesRead`/source/date next to each rule (already in `RuleResult.source`), satisfying 3.7.
- `reportHtml.ts` and `report.ts` both render from `DestinationResult` instead of re-deriving wording, so the same three labels and the same reason strings reach the screen, the JSON export, and the printable HTML (3.9). The JSON report keeps the existing `VerdictStatus` string (`'accepted' | 'accepted-with-warnings' | ...`) as the stable identifier alongside the new human label, so existing JSON consumers are unaffected.
- `evaluateProfile`'s inputs (`Metrics`, `ValidatorSummary`) are read from whichever `AnalysisState` the current `ShownModel` carries (3.8); `buildInspectorContext` already can select the preview's analysis state once Requirement 9's `'preview'` shown-model is added (see Component 9).
- Reasons that reference a rule's evidence/target reuse the existing issue-card targeting plumbing (`src/ui/issueActions.ts`), so "select and frame" behaves identically to today's issue cards (3.6).

### 4. Editor_Panel docked next to the viewer (Requirement 4)

- `editDetail.ts`'s `renderEditPanel` moves out of `#optimize-strip` into a new sibling container `#editor-panel`, placed in the DOM next to `#viewer-pane` (structurally: a new `.viewer-with-editor` wrapper holds `#viewer-pane` and `#editor-panel` side by side on wide layouts; see Component 10 for the responsive rules).
- `#editor-panel` keeps the exact controls and keyboard semantics it has today (native `<input type=range>`, radio part targets, `<button>` Apply/Discard, `aria-live="polite"` readout) — Requirement 4.6 is satisfied by not changing these primitives, only their container and position.
- Apply/Discard are pinned (`position: sticky` inside the panel, or a non-scrolling panel footer) so they're always reachable (4.3). `main.ts` keeps a reference to the element that opened Edit mode and restores focus to it on Apply/Discard (4.4), extending the existing `openEditor()`/`closeEditor()` lifecycle functions already implied by `OFF_VIEW`/`active` phases in `editDetailModel.ts`.
- `EDIT_PREVIEW_LABEL` / `EDIT_DOWNLOAD_WHY` / `EDIT_NEEDS_3D` stay as the single source of wording (4.5, 4.7); no change needed to `editDetailModel.ts` constants.

### 5. Contextual editing by view mode (Requirement 5)

`editDetailModel.ts` gains a pure mapping:

```ts
export type EditorSection = 'geometry' | 'uv' | 'material-link' | 'inspect-only';

/** Requirement 5.1-5.4: total function over the four view modes. */
export function editorSectionFor(mode: ViewMode): EditorSection {
  switch (mode) {
    case 'wireframe': return 'geometry';
    case 'uv': return 'uv';
    case 'material': return 'material-link';
    case 'normals': return 'inspect-only';
  }
}
```

- `editDetail.ts` renders the section indicated by `editorSectionFor(viewer.viewMode)`:
  - `'geometry'`: today's slider, relabelled "Reduce triangles" (5.5).
  - `'uv'`: the new UV panel (Component 7) labelled "Adjust UV mapping".
  - `'material-link'`: the real-texture view (already the default material view — `DiagnosticViews` needs no change since `'material'` already clears the override) plus a button "Adjust UV mapping" that switches `viewMode` to `'uv'` and keeps the session open.
  - `'inspect-only'`: a single sentence, "No normal repair exists in this version.", no buttons. The existing "Inspect normals" issue-card action keeps only switching the view (unchanged), consistent with 5.4.
- **Pending edits persist across mode switches.** The Editor_Panel's state moves from "one target's one slider value" to a per-session map keyed by target:

```ts
export interface PendingEdits { geometryRatio?: number; uv?: UvEditState; anchor?: Anchor; move?: [number, number, number] }
export interface EditSession { id: string; byTarget: Map<EditTargetKey, PendingEdits> }
```

  Switching view mode only changes which section of the *current* target's `PendingEdits` is shown; it never clears `byTarget` (5.6). A small helper `pendingCount(session): number` drives the "N parts have unapplied changes" text.
- **Apply applies every unapplied change in one run** (5.7): `optimizeWiring.ts`'s Apply handler folds `EditSession.byTarget` into a single `TransformOptions` (`simplify` + the new `uvEdits` + the existing `placement` `{ factor, offset }` computed by `anchorPlacement`) and a single `optimizeGlb` call, so geometry, UV and pivot changes land in one verified copy and one `ExpectedChanges` manifest (see Component 11).

### 6. Selection-driven target and safe, throttled preview (Requirement 6)

**Target follows selection** (6.1–6.4): `optimizeWiring.ts`'s existing `selectedPart()` becomes the single source of truth for `EditTarget`; the "Selected part" radio is removed as a separate user action and instead reflects `selectedPart()` reactively. When the selection does not map to an editable part, the target is *not* silently changed (6.3): the panel shows the previous target, a reason (`partWhy`, already modeled in `editDetailModel.ts`), and only switches to "whole model" after an explicit confirm click. Changing selection mid-session updates the displayed target name but leaves other targets' `PendingEdits` untouched (6.4) — this falls directly out of the `byTarget` map from Component 5.

**Throttled, tagged preview** (6.5–6.9) replaces the trailing debounce in `simplifyPreview.ts` with a leading+trailing throttle and a request tag:

```ts
// simplifyPreview.ts (revised)
export const PREVIEW_THROTTLE_MS = 250;

export interface PreviewTag { sessionId: string; targetKey: EditTargetKey; generation: number }

export interface Previewer {
  load(load: SimplifyLoad): void;
  /** Requirement 6.5: called on every slider input; internally throttled (leading + trailing, >= every 250 ms). */
  request(tag: PreviewTag, target: SimplifyTarget, ratio: number): void;
  cancel(): void;
  dispose(): void;
}
```

- Throttle semantics: the first call in an idle period posts immediately (leading edge); while calls keep arriving, at most one more post happens per 250 ms window (so during continuous dragging the worker never goes longer than 250 ms without a fresh request); the last call's value always posts once more after movement stops (trailing edge), matching 6.5 exactly ("at least once every 250 ms during continuous movement and once more when movement stops").
- Every posted request carries `{ sessionId, targetKey, generation }` (6.7). `generation` increments on every request so that even same-target, same-session replies can be ordered.
- On reply, the previewer compares the reply's echoed tag to the *current* `{ sessionId, targetKey, generation }`; a mismatch on any of the three fields discards the reply without touching the viewer or any object (6.8) — this subsumes and replaces today's single `latest` counter comparison.
- A selection change during a pending request changes `targetKey`, which immediately makes the in-flight reply's tag stale, so it will be discarded when it arrives — no explicit cancel message is required for correctness, though `cancel()` (posting `{type:'cancel'}`) is still called to avoid wasted worker effort.
- Worker errors keep the last good preview and surface `callbacks.onError` (6.9) — unchanged from today's behavior, just re-verified under the new tagging.
- **Main-thread cost (6.6):** the only main-thread work in the preview path is applying the returned index buffer to the Three.js geometry (`setIndex`) and updating the readout text; the simplification itself already runs in `simplifyWorker.ts`. This is structural (verified by reading the code path, not by a timed property test) plus a manual profiling pass during the interactive check (task 20.2).
- The same tagging scheme is reused verbatim by the new UV preview path (Component 7) and by the pivot preview (Component 8), so there is exactly one throttling/tagging implementation shared by all three kinds of live preview (`src/optimize/previewTag.ts`, new, holding `PreviewTag` and the match function).

### 7. UV mapping for tiled textures (Requirement 7)

**New pure module `src/optimize/uvEdit.ts`:**

```ts
export interface UvTransform { scaleU: number; scaleV: number; rotationDeg: number; offsetU: number; offsetV: number }
export const IDENTITY_UV: UvTransform = { scaleU: 1, scaleV: 1, rotationDeg: 0, offsetU: 0, offsetV: 0 };

/** Applies `t` to one UV pair: scale, then rotate about (0.5, 0.5), then offset — matches how KHR_texture_transform
 * orders its own scale/rotate/offset, kept identical so Texel_Density math is familiar to anyone who has read that spec. */
export function applyUv(t: UvTransform, u: number, v: number): [number, number];

/** Requirement 7.15: refuses a transform with any non-finite field. */
export function isFiniteTransform(t: UvTransform): boolean;

/** Requirement 7.4: repeat size (metres) <-> UV scale, given texel density inputs (pixel size, world area of one UV unit). */
export function scaleForRepeatSize(repeatM: { u: number; v: number }, pxPerUvUnit: { u: number; v: number }, texturePx: { w: number; h: number }): { scaleU: number; scaleV: number };
export function texelDensityOf(transform: UvTransform, baseDensity: { u: number; v: number }): { u: number; v: number };

/** Requirement 7.2: keeps scaleV/scaleU ratio constant when `axis` changes and lock is on. */
export function lockedScale(prev: UvTransform, axis: 'u' | 'v', value: number, locked: boolean): UvTransform;

export type BakedReason = 'packed-0-1' | 'second-set-occlusion' | null;
/** Requirement 7.10-7.11: UVs outside [0,1] always win (tiled); otherwise flags atlas-like sets. */
export function bakedMappingReason(uv: { allInUnitRange: boolean; hasOverlap: boolean }, usage: { isOcclusionOrLightmapSet: boolean }): BakedReason;

export type UvAccessorKind = 'plain-float' | 'normalized-integer' | 'sparse' | 'draco' | 'meshopt';
/** Requirement 7.17: classifies the Edit_Target's TEXCOORD_n accessor so UV_Edit can refuse anything but plain float
 * data. A 'normalized-integer' component type (quantized UVs), a sparse accessor, or an accessor fed by a Draco or
 * Meshopt compressed primitive are all refused; the reason text names the kind returned here. */
export function uvAccessorKind(accessor: Facts['accessors'][number], primitive: Facts['primitives'][number]): UvAccessorKind;
```

This reuses the UV-overlap detector already computed by `src/analysis/surfaces.ts` (`uvOverlapOf`) rather than re-implementing it, so "non-overlapping packed islands" uses the exact same geometry test the inspection panel already shows the user.

**Material/slot validation** (7.6, 7.7, 7.9) lives in a small pure checker used before any preview or Apply:

```ts
export interface SlotCheck { ok: true; uvSet: number } | { ok: false; reason: string }
/** Requirement 7.6-7.7, 7.9: every texture slot of the material must share the Edit_Target's UV set and have no
 * KHR_texture_transform; otherwise returns a reason naming the offending slot(s)/set(s)/extension. */
export function checkMaterialSlots(material: Facts['materials'][number], targetUvSet: number): SlotCheck;
```

**Accessor-kind refusal** (7.17, 7.18): `checkMaterialSlots` (or a sibling check called alongside it, before any preview or Apply) calls `uvAccessorKind` on the Edit_Target's `TEXCOORD_n` accessor and refuses with a reason naming the kind ("quantized", "sparse", "Draco-compressed" or "Meshopt-compressed") whenever it is not `'plain-float'`. This is a read-only classification, not a new decode step: `src/decompress/*` already decodes a Draco- or Meshopt-compressed input file to plain accessors when the file is opened (7.18's "a compressed input file is decoded to plain data when it is opened and does not by itself block UV_Edit"), so by the time the Editor_Panel runs this check, a primitive only still reports `'draco'`/`'meshopt'` if the *run plan itself* would re-compress with that codec without having gone through the decode-on-open path (defence in depth; in the normal flow every open file is plain by the time UV_Edit is offered). `runPlan.ts`'s transform order is **resize/encode textures → simplify → UV edit → cleanup → placement/anchor → compression** (7.18), so the UV_Edit step always runs on uncompressed `TEXCOORD` data and always before the compression step chosen for the copy encodes the (possibly edited) UVs; this also means a Floor/Wall/Ceiling/Custom anchor or a Move offset is written after the UV edit, consistent with Component 8's order (Fix units → anchor → Move, itself the last geometry-affecting step before compression).

**Accessor sharing** (7.8) is handled in the transform layer (not the pure UV math), because it needs to walk the glTF JSON's primitive→accessor graph: `src/optimize/transform/apply.ts` gets `splitSharedUvAccessor(doc, primitive)` which, if the primitive's `TEXCOORD_n` accessor is referenced by any other primitive, clones the accessor and its buffer view before writing the transformed data, leaving all other referencing primitives bit-identical (verified by Property 23 below). The UI reports which path was taken (7.8's "state which was done").

**Preview:** `src/optimize/uvPreview.ts` (new) mirrors `simplifyPreview.ts`'s shape (same `PreviewTag`, same throttle), running the UV math in the existing simplify/transform worker (no new worker process) since `applyUv` is cheap pure arithmetic over a typed array — it can also run acceptably on the main thread for preview purposes (not the Verified_Copy write), but for consistency with Requirement 6.6 it is posted to the worker alongside geometry preview requests.

**Apply path** (7.5, 7.12, 7.13): pressing Apply with a non-identity, finite `UvTransform` adds a `uvEdits: UvEditOp[]` entry to the single `TransformOptions` built in Component 5; `transform/apply.ts` adds `applyUvEdit(doc, op)` which writes the transformed `TEXCOORD_n` floats directly into the accessor's buffer (baked, no `KHR_texture_transform` added — enforced by a unit test asserting the written material JSON is unchanged). The write only happens on Apply, never from moving a slider (7.12), because the preview path only ever touches the Three.js-side geometry buffer, not the document that will be exported.

**Reset** (7.16): the Editor_Panel records the `UvTransform` that was in effect when the Edit_Session started for that target (normally `IDENTITY_UV` unless the file already has baked non-identity UVs, in which case "reset" still means "what it was when the session opened", i.e. the panel stores a snapshot, not `IDENTITY_UV`, at session start) and "Reset" restores exactly that snapshot.

### 8. Anchor-based pivot and position (Requirement 8)

Extends `src/optimize/placement.ts` (pure). The controls "Set pivot" (anchor) and "Move object" (extra offset) both reduce to the existing placement shape `{ factor, offset }`, which the existing placement step applies to the default scene's root nodes. The old `pivotMoveFor` function, its `rootOffset` / `childCounterOffset` pair and `MoveChoice` are removed.

```ts
export type Anchor =
  | { kind: 'keep' }
  | { kind: 'floor' }                              // bottom centre: (cx, min.y, cz)
  | { kind: 'wall' }                               // centre of the back face at min Z: (cx, cy, min.z)
  | { kind: 'ceiling' }                            // top centre: (cx, max.y, cz)
  | { kind: 'custom'; offset: [number, number, number] }; // bounds.min + [x, y, z], metres

/** Requirement 8.2-8.5: the anchor point in WORLD coordinates of the given (measured, pre-placement) bounds.
 * Returns null for 'keep', or when a custom value is not finite (8.6). */
export function anchorPoint(bounds: Bounds, anchor: Anchor): [number, number, number] | null;

/**
 * Requirement 8.2-8.8, 8.14: the single transform that puts the anchor point at `move` (the file origin plus the Move
 * offset). Order: Fix units -> anchor -> Move. With `factor` = unitFactor ?? 1, the anchor point after the unit fix is
 * factor * anchorPoint(bounds, anchor), so
 *     offset = move - factor * anchorPoint(bounds, anchor)
 * and a world point p of the original ends at factor * p + offset (the same form `applyPlacement` writes).
 * - 'keep' has no anchor point: offset = unitOffset + move, where unitOffset is what `placementFor` gives today for
 *   "Fix units" alone (scale about the base centre), or [0,0,0] when no unit fix is chosen.
 * - Returns null when nothing is chosen (keep, no unit fix, zero move), when the bounds are missing or approximate
 *   (8.17), or when any value is not finite (8.6).
 */
export function anchorPlacement(
  bounds: Bounds | null,
  anchor: Anchor,
  move: readonly [number, number, number],
  unitFactor: number | null,
): { factor: number; offset: [number, number, number] } | null;
```

- **No new apply step.** The result is passed as `PlacementOptions` to the existing `applyPlacement(doc, placement)`, which calls `placeRoot` on each root node of the default scene (TRS: `t' = f*t + d`, `s' = f*s`; matrix: `M' = T(d) * S(f) * M`). No other node is touched (8.15). `placementProblem(doc)` runs first and refuses as today (8.16).
- **Order inside a run (8.14, 7.18).** The transform order is: resize/encode textures, simplify, UV edit, cleanup, placement/anchor, compression. Anchoring runs after cleanup so it works on the final roots, and before compression so a quantized or compressed copy stores the already placed transforms. "Fix units" and the anchor are one combined `anchorPlacement` call, so the anchor is computed from the world bounds after the unit fix.
- **Floor replaces "Place on floor and centre" (8.14).** `#opt-place-floor`, `PlacementChoice.floorAndCentre`, `PLACEMENT_FLOOR_TEXT` and the checkbox wiring in `optimizeStripModel.ts` / `optimizeStrip.ts` are removed. The Floor anchor gives the same result as the old control (bottom centre at the origin). `PlacementChoice` becomes `{ anchor: Anchor; move: [number, number, number]; unitFactor: number | null }`, and `placementFor` is replaced by (or delegates to) `anchorPlacement`. Existing tests and browser checks that clicked `#opt-place-floor` are migrated to choose the Floor anchor (see Testing Strategy). "Fix units" keeps its control unchanged.
- **Opt-in only (8.7, 8.10, 8.11).** The default is `{ kind: 'keep' }` with a zero move and no unit factor for every destination; `anchorPlacement` returns null in that state, so no run changes any root transform unless the user chose an anchor, a Move offset or Fix units. Anchor choices only take effect on Apply (8.7).
- **Move object (8.8).** A separate control with its own X, Y, Z fields (metres). It is added after the anchoring, and it works alone with Keep original (offset = unitOffset + move). Non-finite values are refused with a reason and the previous value is kept (8.6).
- **Preview before Apply (8.9).** The working preview applies the same `{ factor, offset }` in the viewer by transforming the root objects of the preview scene (the same `placeRoot` arithmetic on their local matrices, so the preview and the written file agree). No reload and no re-parse of the model happens. The viewer also draws an origin marker (axes at the origin) and keeps the grid, so the move is visible, and the panel shows the resulting position change in metres (`offset` for Keep, `move - anchorPoint` for an anchor). Discard restores the preview roots to the transforms they had when the session started. The preview reuses the shared `PreviewTag` throttle (Component 6).
- **Floor suggestion (8.12, 8.13).** A pure helper `floorSuggestion(verdict, anchor): boolean` is true only when the active destination has a failing floor rule (`resting-on-floor` or `origin-at-base`) in the verdict for the Shown_Version **and** the user has not chosen Wall or Ceiling. Only then does the strip show the hint, with neutral wording ("The model's lowest point is not at Y = 0. The Floor anchor puts its bottom centre at the origin."), and it only offers Floor, never applies it. When the destination has no such failing rule (a mirror, a ceiling lamp, a destination without floor rules), or Wall or Ceiling is chosen, no hint and no suggestion are shown, and the Advanced line "This model is not on the floor" is removed.
- **Refusals (8.16, 8.17).** `placementRefusal(json)` and `placementProblem(doc)` gate "Set pivot" and "Move object" together (animation channel on a root node of the default scene; skin joints outside the moved roots), and missing or approximate bounds disable Floor, Wall, Ceiling, Custom and Move object (and Fix units, as today) with the existing reason. Non-finite values are refused (8.6).

### 9. Consistent data across versions and selection (Requirement 9)

`inspectionContext.ts`:

```ts
export type ShownModel = 'original' | 'preview' | 'copy'; // 'preview' is new

export const SHOWN_VERSION_LABEL: Record<ShownModel, string> = { original: 'Original', preview: 'Work-in-progress preview', copy: 'Verified copy' };
```

- `buildInspectorContext` gains a branch: while an `EditSession` is open and has a measurable working buffer, `variant`/`shown` resolves to `'preview'`, sourced from the session's live preview buffer (the same bytes the viewer is drawing), not from `state`/`optimized` (today's two-way choice). When the preview cannot be measured (worker error, mid-flight, or too large), the inspector shows the literal string "not measured for the preview" in place of numbers instead of falling back to another version's numbers (9.7) — this reuses the `AnalysisState = { status: 'failed', message } ` shape already used for `COPY_UNMEASURED`.
- `ui/inspectorView.ts` renders `SHOWN_VERSION_LABEL[shown]` instead of the old `CONTEXT_ORIGINAL`/`CONTEXT_COPY` strings (9.1).
- **Object_Info** (9.4–9.6, 9.8): a new pure selector `objectInfoFor(model: SourceModel, measurements: Measurements, target: SceneTarget): ObjectInfo | { notInVersion: true }` restricts triangles/materials/textures/UV-set counts and issue filtering to the node/mesh subtree the selection names, using `src/sceneIndex.ts`'s existing node→mesh/primitive indices (no new traversal engine). `ui/inspectorView.ts` renders this in a new "Selected object" section, always alongside (never instead of) the existing "Whole file" totals section, which keeps using the unrestricted `Measurements` it already computes (9.5). Clearing the selection hides the "Selected object" section and leaves only Whole_File_Totals (9.6). Every version switch or Apply/Discard re-evaluates `objectInfoFor` against the *current* `ShownModel` and the *current* selected id; if that id doesn't resolve in the new version (e.g. a part a geometry edit emptied out), it renders "This object is not in this version." (9.8).
- The 1-second update budget (9.3) is a performance target verified by a timed integration test (`npm run build` + a scripted measurement on a representative ~200k-triangle fixture) rather than a property test, since it concerns wall-clock cost of the existing measurement pipeline, not new branching logic.

### 10. Responsive layout (Requirement 10)

- `src/style.css`: replace the two-tier breakpoint (`1180px` three-narrower-columns, `899px` tabs) with a single `Narrow_Layout` breakpoint at **1024px** matching the Glossary definition. At 1024px and narrower (`max-width: 1024px`): tabs (`Objects`, `Viewer`, `Findings`) as today, *plus* the Reduce-file-size strip's actions and the Editor_Panel both become reachable from the `Viewer` tab — concretely, `#editor-panel` is moved in the DOM (or re-parented via a CSS `order`/grid-area reassignment under the narrow media query) to sit directly under `#viewer-pane` inside the same tab panel, so Requirement 4's "docked next to the viewer" becomes "docked under the viewer" on mobile without a second implementation (10.1, 10.2).
- Above 1024px, the viewer keeps a `min-width: 480px` (10.3) via the existing CSS grid `minmax()` pattern, now with the editor panel as an explicit grid column rather than an absolutely-positioned overlay, which is what actually prevents the overlap failures named in 10.4 (menus, viewport actions, axis gizmo, selection label) — those are each pinned with `position: absolute` inside `#viewer-pane` today and are unaffected by the editor panel's own layout as long as the editor panel is a sibling, not an overlay, of the viewer.
- `src/layoutCss.test.ts` is updated to assert the new single breakpoint and the new grid areas (10.5) — this is the deliverable itself, not a behavior to assert about the deliverable.
- Real-browser verification (10.6–10.9) is executed as described in Testing Strategy; this design does not treat it as code.

### 11. Data model additions — `ExpectedChanges`

```ts
// src/optimize/semantics.ts (extended)
export interface ExpectedUvEdit {
  /** `${mesh}/${primitive}` using ORIGINAL indices, one entry per primitive in the Edit_Target that was rewritten. */
  key: string;
  /** The exact affine transform that was baked into this primitive's TEXCOORD_n (n = `uvSet`). */
  uvSet: number;
  matrix: UvTransform; // from src/optimize/uvEdit.ts
  /** Float tolerance for the baked UV comparison (Requirement 7.13). */
  toleranceUv: number;
  /** True when this primitive's accessor was split off from a shared one (Requirement 7.8). */
  splitAccessor: boolean;
}

// No ExpectedPivotMove type: the anchor and Move offset are fully described by the existing `placement` entry below
// (`{ factor, offset, roots }` as computed by `anchorPlacement`). The old ExpectedPivotMove is removed.

export interface ExpectedChanges {
  images: readonly ExpectedImage[];
  geometry: ReadonlyMap<string, ExpectedGeometry>;
  /** Covers Fix units, every Pivot_Anchor and Move object (Requirement 8.18): the root nodes of the default scene
   * become `t' = factor * t + offset`, `s' = factor * s` (matrix: T(offset) * S(factor) * M). Null when none ran. */
  placement: { factor: number; offset: [number, number, number]; roots: readonly number[] } | null;
  uv: readonly ExpectedUvEdit[]; // new, defaults to [] via NO_CHANGES
  compression: 'draco' | 'meshopt' | null;
  addedExtensions: readonly string[];
  quantizedNodes?: readonly number[];
  attributeBits?: AttributeBits;
}
export const NO_CHANGES: ExpectedChanges = { images: [], geometry: new Map(), placement: null, uv: [], compression: null, addedExtensions: [] };
```

`compareSemantics` gains:
- A UV pass: for every primitive key present in `expected.uv`, read the ORIGINAL's `TEXCOORD_n` and the OPTIMIZED's, apply `applyUv(entry.matrix, …)` to every original UV and require equality with the optimized UV within `toleranceUv`; for every *other* primitive that references the (possibly split) original accessor, require the optimized UV to be **exactly** the original (no change at all) — this is the formal form of "accepts exactly this affine UV change, fails closed otherwise" from the requirements, and it is what makes the accessor-split decision (7.8) verifiable rather than just asserted.
- No new pass for the anchor. The existing placement comparison (`placedMatrix` on the roots, every other node unchanged) already accepts exactly `expected.placement`. The Export_Gate's `checkPlacement` in `src/optimize/verify.ts` is generalised (8.19): when `expected.placement` came from an anchor, it measures the copy's world bounds, computes the same anchor point (`anchorPoint`) on the **copy's** bounds, and blocks unless it equals the Move offset within `PLACEMENT_TOLERANCE_M` (1 cm), for Floor, Wall, Ceiling and Custom alike (not only Floor). `ExpectedChanges.placement` is accompanied by the chosen `Anchor` and Move values in the run record (for the check and for messages). For Keep original with Fix units and/or Move, it keeps comparing the copy's bounds with the original bounds transformed by `{ factor, offset }`, as today. Missing or approximate bounds block, as today.

## Data Models

The data model additions are all in `ExpectedChanges` (Component 11) plus the small supporting types introduced by each component. Summary:

- `UvTransform { scaleU, scaleV, rotationDeg, offsetU, offsetV }` — the baked UV edit's parameters (`src/optimize/uvEdit.ts`).
- `Anchor = { kind: 'keep' | 'floor' | 'wall' | 'ceiling' } | { kind: 'custom'; offset: [x,y,z] }` plus a Move offset `[x,y,z]` and an optional unit factor — the inputs of `anchorPoint` and `anchorPlacement`, which output the existing `{ factor, offset }` placement shape (`src/optimize/placement.ts`).
- `PendingEdits { geometryRatio?, uv?, anchor?, move? }` and `EditSession { id, byTarget: Map<EditTargetKey, PendingEdits> }` — the per-session, per-target state that survives view-mode and selection switches (`src/ui/editDetailModel.ts`).
- `PreviewTag { sessionId, targetKey, generation }` — shared by the geometry, UV and pivot preview channels to detect and discard stale results (`src/optimize/previewTag.ts`).
- `ExpectedUvEdit { key, uvSet, matrix, toleranceUv, splitAccessor }` — a new entry in `ExpectedChanges`, alongside the existing `images`, `geometry`, `placement` (which now also expresses every anchor and Move offset; `ExpectedPivotMove` is removed), `compression` and `addedExtensions` fields (`src/optimize/semantics.ts`), detailed in Component 11 above.
- `ShownModel = 'original' | 'preview' | 'copy'` — the inspector's three-way version label (`src/inspectionContext.ts`), and `ObjectInfo` — the per-selection subset of measurements shown alongside Whole_File_Totals (`src/ui/inspectorView.ts`).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Menu panel stays inside the viewport

For any trigger rectangle, panel size and viewport size (widths 320–1920 px, heights 480–1080 px), the placement returned by `placeMenu` keeps the panel's left, top, right and bottom within the viewport, and `maxHeight` is set so the panel never exceeds the available vertical space.

**Validates: Requirements 1.4, 1.5**

### Property 2: The current sample is always marked current

For any list of menu items and any one item designated "current" (including none), rendering the menu marks exactly that item, and no other item, with `aria-current="true"` and the selected style.

**Validates: Requirements 1.3**

### Property 3: Floor options never exceed the Budgets limit

For any Budgets largest-texture-side value, `floorOptions` returns only values less than or equal to that side, plus `'keep'`, and never an empty list.

**Validates: Requirements 2.4**

### Property 4: A stored floor above the limit is always corrected downward, visibly

For any stored floor value and any Budgets largest-side smaller than it, `clampFloor` returns a value that is at most the Budgets side (or `'keep'`) and reports `changed: true`; for any stored floor already at or below the side, `clampFloor` returns it unchanged with `changed: false`.

**Validates: Requirements 2.5, 2.6**

### Property 5: The contradictory pair never reaches the planner

For any Budgets largest-side value and any floor value (including one originally above the side), the `floor` value `planRun` receives is always less than or equal to the Budgets largest-side value.

**Validates: Requirements 2.6**

### Property 6: Per-texture overrides still win over the floor

For any set of per-texture overrides and any floor value, the per-texture cap `planRun` computes for an overridden texture equals the override whenever the override is smaller than what the floor alone would produce, matching today's precedence.

**Validates: Requirements 2.7**

### Property 7: The result label is a total, consistent function of rule outcomes

For any combination of required-rule statuses (pass/fail/unknown), advisory-rule statuses, and any validator error count, `resultLabelFor` returns exactly one of the three labels, and: any validator error or any failed required rule yields "Needs corrections"; otherwise any unknown required rule yields "Incomplete check"; otherwise the result is "Meets the checked requirements" regardless of advisory failures.

**Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.10**

### Property 8: Reasons match the label exactly

For any set of rule results, `reasonsFor` lists every failed required rule and the validator's error groups (with counts) when the label is "Needs corrections", every unevaluated required rule or check (with a reason) when the label is "Incomplete check", and every failed advisory rule, marked as advice, when the label is "Meets the checked requirements" — and lists nothing else.

**Validates: Requirements 3.5**

### Property 9: All three report surfaces agree

For any `Verdict`, the label and the reason text produced for the screen, the JSON report and the printable HTML report are identical, and the JSON report's `VerdictStatus` identifier is unchanged from today's four stable values.

**Validates: Requirements 3.9**

### Property 10: The editor's offered controls are a total function of the view mode

For each of the four view modes, `editorSectionFor` returns exactly the section specified for that mode (Wireframe → geometry, UV checker → UV editing, Material → the material-link control, Normals → inspection-only with no edit control), and no other section.

**Validates: Requirements 5.1, 5.2, 5.3, 5.4**

### Property 11: Switching view mode never drops unapplied changes

For any sequence of pending edits recorded against any set of targets, followed by any sequence of view-mode switches, the set of `PendingEdits` in `EditSession.byTarget` after the switches equals the set before them, and the displayed pending count equals the number of targets with a non-empty `PendingEdits`.

**Validates: Requirements 5.6**

### Property 12: Apply commits exactly the session's pending edits, once

For any combination of pending geometry, UV and pivot/move edits across any set of targets in a session, folding the session into `TransformOptions` and running it produces exactly one `optimizeGlb` call whose `ExpectedChanges` (geometry map, uv list, placement) covers precisely those pending edits and no others.

**Validates: Requirements 5.7**

### Property 13: Selection sets the target without an extra click, except when it can't

For any selection that maps to an editable mesh, the Edit_Target becomes that mesh immediately. For any selection that does not map to an editable mesh, the Edit_Target is unchanged and a reason is shown, unless the user explicitly confirms switching to the whole model.

**Validates: Requirements 6.1, 6.3**

### Property 14: Selection changes never discard other targets' pending edits

For any sequence of selection changes during an open Edit_Session, and any `PendingEdits` recorded for targets other than the newly selected one, those other entries are unchanged after the selection change, and the panel's displayed target name always equals the current selection's resolved target.

**Validates: Requirements 6.4**

### Property 15: The preview throttle never goes silent for more than 250 ms and always fires once at rest

For any sequence of slider-move timestamps during a continuous drag, the time between consecutive posted preview requests never exceeds 250 ms while new moves keep arriving, and exactly one more request is posted using the final value after the moves stop.

**Validates: Requirements 6.5**

### Property 16: Every preview request is tagged, and stale replies never change anything

For any sequence of preview requests (varying target, session id and generation) and any reply whose echoed tag does not exactly match the tag of the most recent request for that previewer, applying the reply logic leaves the viewer, the geometry and every object unchanged; a reply whose tag matches is applied exactly once.

**Validates: Requirements 6.7, 6.8**

### Property 17: A worker error never erases the last good preview

For any sequence of preview replies where a later reply is an error, the previewer's visible state after the error equals the state produced by the last preceding successful, matching-tag reply, with the error message shown alongside it.

**Validates: Requirements 6.9**

### Property 18: Lock proportions preserves the scale ratio

For any starting `UvTransform` with `scaleU/scaleV = r` and lock proportions on, changing either `scaleU` or `scaleV` to any new finite value produces a transform whose `scaleU/scaleV` ratio is still `r` (within float tolerance), and with lock off, changing one axis never changes the other.

**Validates: Requirements 7.2**

### Property 19: Repeat size and texel density round-trip through the UV scale

For any positive repeat size in metres, any positive texture pixel dimensions and any positive base texel density, computing the UV scale with `scaleForRepeatSize` and then the resulting `texelDensityOf` and repeat size from that scale reproduces the originally requested repeat size within float tolerance.

**Validates: Requirements 7.3, 7.4**

### Property 20: The UV bake changes exactly the targeted UVs, exactly as the transform specifies

For any finite `UvTransform` and any primitive's UV data, the written TEXCOORD data equals `applyUv(transform, original)` pointwise, and no material in the document gains a `KHR_texture_transform` extension as a result.

**Validates: Requirements 7.5**

### Property 21: All slots of an edited material stay aligned to the edited UV set — or the edit is blocked

For any material and any assignment of UV sets to its texture slots, `checkMaterialSlots` either confirms every slot already uses the target set (in which case, after applying a UV_Edit, every slot's `texCoord` still equals the target set), or it blocks with a reason that names every offending slot and its UV set.

**Validates: Requirements 7.6, 7.7**

### Property 22: An existing KHR_texture_transform on an affected slot always blocks the edit

For any material where an affected texture slot already carries `KHR_texture_transform`, attempting a UV_Edit on that material is refused, and the refusal message names the extension and the slot.

**Validates: Requirements 7.9**

### Property 23: Splitting a shared UV accessor never changes any other primitive's UVs

For any accessor referenced by N primitives where only a strict subset is the Edit_Target, after `splitSharedUvAccessor` and the UV bake, every primitive outside the Edit_Target has UV data bit-identical to before the edit, and every primitive inside the Edit_Target has the transformed UVs.

**Validates: Requirements 7.8**

### Property 24: The baked/atlas heuristic is decided correctly from UV shape, with out-of-range UVs always winning

For any UV set, `bakedMappingReason` returns a non-null reason whenever every UV lies in [0,1] and the set is either non-overlapping-packed or occlusion/lightmap-used, and returns null whenever any UV lies outside [0,1], regardless of the other inputs.

**Validates: Requirements 7.10, 7.11**

### Property 25: No UV change happens without Apply

For any sequence of UV-control interactions (including dragging every slider through arbitrary values) that never includes pressing Apply, the UV data in the document that would be exported remains byte-identical to its value at the start of the Edit_Session.

**Validates: Requirements 7.12**

### Property 26: Exported UVs match the applied transform, and reopening shows it

For any finite `UvTransform` applied and exported through the real pipeline, parsing the downloaded GLB's affected TEXCOORD data and comparing it to `applyUv(transform, original)` succeeds within the stated float tolerance, and the texel density computed from the reopened file equals the texel density shown before export within tolerance.

**Validates: Requirements 7.13, 7.14**

### Property 27: Non-finite UV input is always refused, never applied

For any UV control change that would produce a non-finite `scaleU`, `scaleV`, `rotationDeg`, `offsetU` or `offsetV`, the stored `UvTransform` after the attempted change equals the stored transform before it, and a refusal reason is shown.

**Validates: Requirements 7.15**

### Property 28: Reset always returns to the session-start mapping

For any sequence of UV parameter changes within an Edit_Session, pressing Reset produces the exact `UvTransform` that was in effect when that session started for that target, regardless of how many changes were made in between.

**Validates: Requirements 7.16**

### Property 29: Floor, Wall and Ceiling are the correct bounding-box point

For any finite, non-degenerate world bounding box, `anchorPoint` for `'floor'` returns the base centre (centre X, centre Z, minimum Y); for `'ceiling'` returns the top centre (centre X, centre Z, maximum Y); for `'wall'` returns the back-face centre (centre X, centre Y, minimum Z).

**Validates: Requirements 8.2, 8.3, 8.4**

### Property 30: Custom anchor values are used when finite and refused when not

For any bounds and any numeric X, Y, Z input, `anchorPoint` for `'custom'` returns exactly `bounds.min + (X, Y, Z)` when all three are finite; when any Custom or Move value is non-finite, the stored value after the attempted change equals the value before it, and a refusal reason is shown.

**Validates: Requirements 8.5, 8.6**

### Property 31: Anchoring changes only take effect for a non-"keep" anchor after Apply

For any sequence of anchor and move selections that either stays on `{ kind: 'keep' }` with a zero move throughout, or never reaches an Apply action, the root node transforms after the sequence equal the root node transforms at the start of the Edit_Session.

**Validates: Requirements 8.7**

### Property 32: Set pivot and Move object contribute independently to the offset

For any bounds, any anchor and any Move offset applied together, `anchorPlacement`'s result equals `move - factor * anchorPoint(bounds, anchor)` (with `factor` from the chosen unit fix, or 1): changing only the anchor leaves the move's additive contribution unchanged, and changing only the move leaves the anchor's contribution unchanged.

**Validates: Requirements 8.8**

### Property 33: The preview matches what Apply actually produces

For any bounds, anchor, unit factor and Move offset, the position change shown in the Working_Preview before Apply equals `anchorPlacement`'s `offset` (and `factor`), and after Apply the copy's measured anchor point equals the Move offset within 1 cm; every non-root node's local transform is unchanged by the preview and by Apply alike.

**Validates: Requirements 8.9**

### Property 34: Anchoring and position never change outside an explicit run

For any run configuration (Create optimized copy, cleanup, texture resizing, re-encoding, simplification or compression) that does not include a chosen anchor other than `'keep'`, a non-zero Move offset, or a Fix units factor, the root node transforms in the output are byte-identical to the input's.

**Validates: Requirements 8.10**

### Property 35: Floor is never preselected, and the floor suggestion appears only when the active destination requires it and no incompatible anchor is chosen

For any destination profile, any model and any chosen anchor, the initial anchor is always `{ kind: 'keep' }`, and the floor suggestion is shown if and only if the destination's verdict has a failing floor rule (`resting-on-floor` or `origin-at-base`) for the Shown_Version and the chosen anchor is neither Wall nor Ceiling.

**Validates: Requirements 8.11, 8.12**

### Property 36: Fix units, then anchor, then Move, computed from the post-unit-fix bounds

For any bounds, any unit factor, any anchor and any Move offset, `anchorPlacement(bounds, anchor, move, unitFactor)` returns `{ factor, offset }` where `factor` equals the unit factor (or 1 when none is chosen) and `offset` equals `move - factor * anchorPoint(bounds, anchor)`, so the anchor point is always computed on the bounds already scaled by the unit fix.

**Validates: Requirements 8.14**

### Property 37: Anchoring and Move touch only the default scene's root node transforms

For any model and any anchor/move combination applied, the resulting document differs from the original only in the local transform of each root node of the default scene; every other node's transform, every node's name and hierarchy position, and all geometry and material data are byte-identical to the original.

**Validates: Requirements 8.15**

### Property 38: Animation or skin conflicts, and approximate bounds, disable the anchoring controls together

For any glTF JSON where `placementRefusal`/`placementProblem` finds a conflicting animation channel or an out-of-subtree skin joint, both "Set pivot" and "Move object" are disabled with that refusal's reason, and when no conflict is found, neither is disabled for that reason. For any bounds value with `approximate: true` or missing, Floor, Wall, Ceiling, Custom and Move object are all disabled with a reason; for exact bounds, none of them are disabled for that reason.

**Validates: Requirements 8.16, 8.17**

### Property 39: Applied anchoring is verifiable from world-space bounds, for every anchor

For any anchor (Keep with Fix units/Move, Floor, Wall, Ceiling or Custom) applied through the real export pipeline, the measured world-space anchor point of the output (computed by `anchorPoint` on the copy's measured bounds, or the transformed original bounds for Keep) equals the Move offset within 1 cm, the Expected_Change_Manifest's `placement` entry records the exact `{ factor, offset }` used, and the Export_Gate blocks the download whenever that equality does not hold.

**Validates: Requirements 8.18, 8.19**

### Property 40: Quantized, sparse or compressed TEXCOORD accessors always refuse UV_Edit, naming the kind

For any TEXCOORD accessor whose kind (as classified by `uvAccessorKind`) is `'normalized-integer'`, `'sparse'`, `'draco'` or `'meshopt'`, UV_Edit is refused with a reason naming that kind, and the edited document is unchanged; for any accessor classified as `'plain-float'`, UV_Edit is not refused for this reason.

**Validates: Requirements 7.17**

### Property 41: Displayed numbers always come from the Shown_Version, never another version

For any model with a measurable Working_Preview, every number the inspector displays (triangles, materials, textures, issues, dimensions, verdict) equals the value computed from the Working_Preview's own measurements, and never equals the corresponding value from the Original or the Verified_Copy when they differ.

**Validates: Requirements 9.2, 9.3**

### Property 42: Object_Info always restricts to the selected object's subtree

For any model and any selected node or mesh, `objectInfoFor` returns triangles, materials, textures, UV sets, dimensions and issues computed only from that object's subtree, matching a direct recomputation restricted to the same subtree, and never including data from sibling or unrelated parts.

**Validates: Requirements 9.4**

### Property 43: Whole_File_Totals never depends on the selection

For any model and any selection state (none, one object, a different object), the displayed Whole_File_Totals are identical, and clearing the selection removes the Object_Info section while leaving Whole_File_Totals displayed.

**Validates: Requirements 9.5, 9.6**

### Property 44: An unmeasurable preview never borrows another version's numbers

For any state where the Working_Preview cannot be measured, every figure that would normally show a number instead shows "not measured for the preview," and never shows a number taken from the Original or the Verified_Copy.

**Validates: Requirements 9.7**

### Property 45: Object_Info follows the Shown_Version or says the object is absent

For any selected object identity and any transition between Original, Working_Preview and Verified_Copy, Object_Info after the transition either reflects that object's data in the new version, or states that the object is not in that version, and never shows the previous version's data unlabelled.

**Validates: Requirements 9.8**

### Property 46: The original bytes are never mutated by any edit

For any sequence of geometry, UV and anchoring/move edits performed during one or more Edit_Sessions, the byte content of the original file buffer held by the controller after the sequence is identical to its content before the sequence began.

**Validates: Requirements 11.1**

### Property 47: The Export_Gate blocks exactly when a check fails, including the new UV and anchoring checks

For any combination of pass/fail outcomes across the validator comparison, the semantic comparison's geometry/placement checks and its new UV check, `canDownload` returns `false` if and only if at least one of those checks fails.

**Validates: Requirements 11.2**

### Property 48: The semantic comparison accepts exactly the listed UV and placement changes, and nothing else

For any `ExpectedChanges` whose `uv` and `placement` entries describe a specific set of changes, and any actual optimized output, `compareSemantics` passes if and only if every UV and world-space difference between the original and the optimized file is accounted for by exactly those listed entries within their stated tolerances; any additional or different UV, transform or other change causes it to fail.

**Validates: Requirements 11.3**

### Property 49: Existing hard limits apply unchanged to UV and anchoring operations

For any model at or beyond the existing edit-mode triangle limit, decompress deadline, run deadline or memory budget, a UV_Edit or an anchoring/move change is rejected or deferred by the same existing limit-enforcement logic that already governs geometry edits, with no separate, looser path for the new operations.

**Validates: Requirements 11.5**

## Error Handling

| Situation | Where caught | User-visible behavior |
|---|---|---|
| Menu would render outside the viewport | `placeMenu` (pure, called before paint) | Clamped position; internal scroll if too tall. No error state — this is geometry, not failure. |
| Stored floor above the live Budgets limit | `clampFloor`, called whenever Budgets or the stored option changes | One-sentence note naming the old and new value; the control itself always offers a valid set. |
| Validator reports errors for the Shown_Version | `resultLabelFor` | Forces "Needs corrections" regardless of profile rule outcomes; reasons list each validator error group with its count. |
| A required rule or check could not be evaluated | `resultLabelFor` / `reasonsFor` | "Incomplete check" (unless something already failed), with each unevaluated rule named and why. |
| Selected object cannot be edited | `optimizeWiring.ts` selection handler | Target is kept; a plain-language reason is shown; whole-model fallback requires an explicit confirm click. |
| Preview worker reports an error | `createPreviewer`/`uvPreview.ts` `onError` | Last good preview is kept on screen; the error message appears in the Editor_Panel; nothing is discarded silently. |
| A stale preview reply arrives (tag mismatch) | Previewer's reply handler | Silently discarded; no state change, no user-visible error (this is expected, not a failure). |
| A texture slot uses a different UV set than the Edit_Target's material | `checkMaterialSlots` | UV_Edit is blocked before any preview or Apply; the message names the slots and sets. |
| A texture slot already has `KHR_texture_transform` | `checkMaterialSlots` | UV_Edit is blocked; the message names the extension and the slot. |
| A UV accessor is shared with primitives outside the Edit_Target | `splitSharedUvAccessor` | Edit proceeds; the panel states that a private copy was made and the other parts are unaffected. |
| A UV set looks baked/atlas | `bakedMappingReason` | UV_Edit is disabled for that set until the user clicks "Edit anyway"; UVs outside [0,1] always override this and stay enabled. |
| The Edit_Target's TEXCOORD accessor is quantized, sparse, or Draco/Meshopt-compressed | `uvAccessorKind` | UV_Edit is blocked before any preview or Apply; the message names the accessor kind. A compressed file is already decoded to plain data when opened, so this mainly guards a run plan that would re-introduce compression before the UV step. |
| A UV or Custom-anchor/Move field would be non-finite | `isFiniteTransform` / `anchorPoint` | The change is refused; the previous valid value is kept; a reason is shown. No partial write ever reaches the document. |
| The file has an animation or skin conflict for root-level movement | `placementRefusal` / `placementProblem` | "Set pivot" and "Move object" are both disabled with the existing refusal reason; no partial application. |
| Bounds are approximate or missing | existing `bounds.approximate` check (`placementFor`'s successor, `anchorPlacement`) | Floor, Wall, Ceiling, Custom and Move object are disabled with a reason; "Keep original" remains available. |
| The active destination's floor rule fails, but Wall or Ceiling is chosen, or the destination has no floor rule | `floorSuggestion` | No floor hint and no Advanced "not on the floor" line are shown. |
| Apply would combine edits the semantic comparison can't verify (e.g. a slot check failed earlier but was bypassed) | `compareSemantics` (defense in depth) | The comparison fails closed; `canDownload` blocks the download; this should be unreachable given the UI's own gating, but the comparison does not trust the UI. |
| The copy's measured anchor point does not equal the Move offset within 1 cm, for any anchor | `checkPlacement` (`src/optimize/verify.ts`) | The Export_Gate blocks the download; the reason names the anchor and the measured difference. |
| Working_Preview cannot be measured | `buildInspectorContext` | Every figure shows "not measured for the preview" instead of falling back to another version's numbers. |
| Selected object does not exist in the newly shown version | `objectInfoFor` | "This object is not in this version." instead of stale or borrowed numbers. |

## Testing Strategy

**Unit tests** (one or two concrete examples per behavior, plus the fixed enumerable cases — Requirements 1.1, 1.2, 1.6, 2.1, 2.2, 2.3, 2.8, 3.6, 3.7, 3.8, 4.1–4.7, 5.5, 5.8, 6.2, 7.18, 8.1, 9.1, 10.1–10.4, 11.4):
- Contrast ratios for the fixed menu-item colour pairs (normal/hover/focus/selected) computed from the actual CSS variables.
- Escape-to-close and click-outside-to-close for the Samples and Export menus.
- Budgets line is read-only text; `#opt-budget-floor` renders inside the Advanced section with its explanatory sentence; disabled while a run is in progress.
- The old disclaimer sentence is absent from the Issues panel and both report formats; the source/date line is present.
- Editor_Panel DOM location (sibling of `#viewer-pane`, not inside `#optimize-strip`); focus returns to the opener on Apply and on Discard; Download stays disabled with `EDIT_DOWNLOAD_WHY` while a session is open.
- Button label text for every editing action, and the absence of the string "Edit detail".
- "Inspect normals" switches the view only; no edit control renders in Normals mode.
- No selection → target is "whole model" and the panel says so.
- Default `Anchor` is `{ kind: 'keep' }` with a zero Move and no unit factor for every destination fixture; `#opt-place-floor` no longer exists in the strip DOM.
- The floor hint is absent for a destination without a failing floor rule and when Wall or Ceiling is chosen; its wording is neutral.
- Preview: choosing an anchor transforms the preview scene's root objects without reloading, shows the origin marker, and Discard restores the original root transforms.
- `placementRefusal` / `placementProblem` cases (animated root, skin joints outside the roots) disable Set pivot and Move object; approximate or missing bounds disable every anchor.
- `applyUvEdit` refusal cases: a quantized (normalized integer), sparse or Draco/Meshopt-compressed TEXCOORD accessor each give a reason that names the kind.
- Migrated tests: every existing unit test, `scripts/verify-*.mjs` check and browser check that used `#opt-place-floor` or `floorAndCentre` now chooses the Floor anchor and asserts the same outcome (bottom centre within 1 cm of the origin).
- `planRun`/`runPlan.ts` step order is resize/encode → simplify → UV edit → cleanup → placement/anchor → compression (Requirement 7.18); a fixture with a UV edit and compression both chosen asserts the UV data is written before encoding and that the written UVs are what compression operates on.
- Opening a Draco- or Meshopt-compressed sample file decodes its TEXCOORD accessors to plain float before UV_Edit is offered, so it is not refused for that reason once open (Requirement 7.18).
- `SHOWN_VERSION_LABEL` renders the three exact strings for the three `ShownModel` values.
- `src/layoutCss.test.ts` updated for the single 1024px breakpoint and the new editor-panel grid area; four fixed-width (390/768/1024/1280) layout assertions for the controls named in 10.4.
- No `fetch`/`XMLHttpRequest` call sites added; CSP, worker, and same-origin Draco loading unit tests kept passing unchanged.

**Property tests** (minimum 100 iterations each, tagged **Feature: editor-ux-fixes, Property N: \<text\>**) implement Properties 1–49 above, using `fast-check` (already used elsewhere in this codebase's test style) with generators for: viewport/trigger rectangles; rule-result combinations (pass/fail/unknown × required/advisory); `ViewMode` (exhaustive, 4 values); arbitrary `PendingEdits` maps and mode-switch sequences; arbitrary selection sequences and non-editable targets; slider-move timestamp sequences (for the throttle property, using a fake clock); arbitrary `UvTransform` values including deliberately non-finite ones; synthetic glTF JSON fragments with shared accessors, multi-slot materials, and `KHR_texture_transform`; arbitrary bounding boxes (including degenerate and approximate ones), `Anchor` values, unit factors and Move offsets; arbitrary `ExpectedChanges` paired with both matching and deliberately mismatched optimized outputs (for Property 48, reusing the existing `compareSemantics` test fixtures' mutation style already used for geometry/placement); and TEXCOORD accessor fixtures covering plain-float, normalized-integer, sparse and Draco/Meshopt-compressed kinds (for Property 40).

**Integration / manual verification** (Requirement 10.6–10.9, plus the timing and layout aspects of 4.2, 6.6, 9.3, 10.1–10.4 that a pure-function property test cannot reach):
1. Build and run the app (`npm run build` then serve `dist/`, or `npm run dev` if present) and drive it in a real browser (GPU-accelerated if available; headless or software WebGL only if recorded as such in the report, and real GPU rendering listed as blocked) at viewport widths 390, 768, 1024 and 1280 (and 1440×900 / 1024×600 for the Editor_Panel visibility requirement) with screenshots at each width.
2. Interactively exercise: both menus at a short, narrow viewport; the Advanced floor control with a Budgets change that would otherwise contradict it; all three verdict states (construct or pick fixtures that produce each); Edit mode with continuous slider dragging (observing live preview and no dropped frames); a selection-driven target change mid-drag; a UV edit including the lock-proportions and repeat-size fields, and a UV edit refused on a quantized or compressed TEXCOORD accessor; each anchor (Floor, Wall, Ceiling, Custom) and a separate Move object action, observing the origin/grid marker move in the preview before Apply; Apply; Discard; downloading the Verified_Copy; reopening the downloaded file in the app to confirm the UV mapping and the anchor position persisted.
3. Profile the preview path during dragging (browser performance panel) to confirm no main-thread task in that path exceeds 50 ms (Requirement 6.6), and time a version switch on a ~200k-triangle fixture to confirm the 1 s budget (Requirement 9.3).
4. Produce the final report in three parts — **fixed**, **verified** (stating for each item whether it was confirmed by screenshot/interaction in the running app or by automated test only), and **blocked** (listing anything that could not be verified, such as a missing GPU or unavailable device, with the reason) — per Requirements 10.7, 10.8, 10.9. The work is not pushed to any remote and nothing is deployed (10.10).


## Correction round 2 (0.6.2): Requirements 12–17

This section is additive. It supersedes three specific pieces of the design above and leaves everything else (Components 1–3, 5–9, Properties 1–47, 49, the Error Handling table and the Testing Strategy's structure) as written:

- **Superseded — dock placement (Component 4, "Editor_Panel docked next to the viewer", and Component 10's narrow-layout re-parenting of `#editor-panel`/`#editor-dock`).** Requirement 16 replaces the dock with an "Edit" tab inside `#inspector`. `#editor-dock` is removed from `index.html` and from `src/style.css` (the "editor dock" rules, including the 1405 px four-column rule referenced in Requirement 16.10). Component 4 and the dock-related parts of Component 10 are not implemented; Component 16 below replaces them.
- **Superseded — UV_WITH_REDUCE refusal (Component 7, "UV mapping for tiled textures", the paragraph on combining a UV edit with a triangle reduction).** Requirement 13 removes this refusal. The transform's run order (resize → simplify → UV edit → cleanup → placement → compression) stays exactly as Component 7 and `src/optimize/transform/index.ts` already have it; what changes is that the semantic comparison is taught to verify a UV edit on a simplified primitive (Component 13 below), so the combination no longer needs to be refused.
- **Superseded — "Original-only" edit source (Component 5, "Contextual editing by view mode", and the `editDetail.ts` behaviour described in the Correction-round-2 introduction above).** `createEditMode.enter()` no longer always reads `controller.getState().buffer`. Component 12 below makes it read the Shown_Source.

Everything else in Properties 1–47 and 49, and in Components 1, 2, 3, 6, 8, 9, 11, continues to hold: those requirements (1–11) are unaffected by this round except where marked "Superseded by" in requirements.md.

### Architecture addition: Shown_Source and the single Optimized_Copy

Today `OptimizeSession<V>` holds at most one `OptimizeResult<V>` (`currentResult()`), and `InspectorController` holds at most one `OptimizedPreview` (`getOptimized()`) plus a `variant: 'original' | 'optimized'`. That part of the architecture is kept — "exactly one Original, at most one Optimized_Copy" (17.1) is already true of the data structures; this round changes what a run starts from and what it is checked against, and adds the Copy_Record the run reads to avoid repeating itself.

```
Shown_Source = variant === 'optimized' && optimized ? optimized.buffer : state.buffer   // controller.ts, new helper
Run_Baseline = Shown_Source at the moment Apply or "Create/Optimize" is pressed
```

No new byte-holding slot is added. `Shown_Source` is a derived read, not a third copy.

### 12. The editor starts from the Shown_Source (Requirement 12)

**Supersedes:** the "Editor source" paragraph in the Correction-round-2 introduction and the part of Component 5 that assumed the preview is always built from the Original.

`createEditMode.enter()` (`src/ui/editDetail.ts`) changes its one line that decides what to parse:

```ts
// before: const extracted = deps.extract(s.buffer);                      // always the Original
// after:
const shown = deps.shownSource();                 // new dependency: { buffer: ArrayBuffer; variant: PreviewVariant }
const extracted = deps.extract(shown.buffer);
```

`EditModeDeps` gains `shownSource(): { buffer: ArrayBuffer; variant: PreviewVariant }`, supplied by `optimizeWiring.ts` as:

```ts
shownSource: () => {
  const s = controller.getState();           // status === 'ready' is already checked before enter() reads this
  const optimized = controller.getOptimized();
  return controller.getVariant() === 'optimized' && optimized ? { buffer: optimized.buffer, variant: 'optimized' } : { buffer: s.buffer, variant: 'original' };
},
```

`working = await controller.attachOptimized(shown.buffer, ...)` replaces `attachOptimized(s.buffer, ...)`. Everything downstream of `extract()` (triangle counts, `eligible`, `primOriginal`) is already a pure function of whatever buffer is handed in, so no other line in `enter()` changes (12.1, 12.2, 12.3).

`uvContext()` and `prepare()` in `optimizeWiring.ts` are keyed on `controller.getState().buffer` today (`uvCache?.buffer === s.buffer`); both gain the same `shownSource()` substitution, keyed on `shown.buffer` instead of `s.buffer`, so UV facts, texture rows and the estimate used while editing (12.5) describe the Shown_Source, not always the Original. `measureUvTarget`'s `start` parameter already represents "the mapping an earlier Apply already put on this part" (`uvFacts.ts`) — when the Shown_Source is the Copy, `start` for a part with no UV edit *in this session* is the identity (12.4: "UV mapping at identity relative to the shown UVs"), because the Copy's own UVs are now the baseline the UV panel's readouts describe, not a transform relative to the Original. `options.uv` (the per-session map used by `deps.uv.applied()`) is cleared at the point the Copy is attached (see Component 17), so there is nothing left to compose on top of once a run has completed; a session that edits the same part again starts from identity, matching 12.4.

Discard (12.6, 12.7) is unchanged in mechanism — `restorePrevious(prev)` already re-attaches `prev.buffer`/`prev.fileName`/`prev.variant` captured at `enter()` time, which after this change is whichever version was shown before the editor opened, not always the Original. Camera, selection and view mode are untouched by `enter()`/`discard()` today (editDetail.ts never touches them), so 12.7 already holds without new code; the design notes this as an invariant rather than a gap, because `attachOptimized`/`setVariant` do not move the camera or the selection.

12.8 ("Working_Preview cannot be created") is the existing `catch` branch in `enter()` (`deps.toast(...); phase = 'off'; ...`), unchanged.

### 13. Apply produces, verifies and shows the copy; UV + simplify composes (Requirement 13)

**Supersedes:** the UV_WITH_REDUCE refusal (`editDetail.ts`'s `apply()` early-return and `UV_WITH_REDUCE` message, and `compressedGeometry.ts`'s simplified-mode UV exclusion).

**13.1–13.2 — relative changes, not absolute values.** Today `commit()` sends `merged` (ratios) and `mergedUv` as **absolute** values — "the ratio of the whole Copy-relative geometry" and "the full UV matrix from the Original" — because `deps.applied()` and `deps.uv.applied()` read `options.perMesh` / `options.uv`, which are themselves absolute and accumulate indefinitely across runs today. Component 17 changes `options.perMesh`/`options.uv` to be cleared on every successful run (so "applied so far" becomes "applied to the current Copy", which is empty immediately after a run). With that change, `merged` and `mergedUv` computed in `editDetail.ts`'s existing `apply()` are already exactly "this session's changes relative to the Shown_Source": `merged` starts from `deps.applied()` (now: the current Copy's ratios, `{}` for an Original-run), and is overwritten only where *this* session's `edited` map has an entry. No change to the merge arithmetic in `apply()` is needed — only to what `deps.applied()`/`deps.uv.applied()` are allowed to contain (Component 17).

**13.3, 13.10 — remove the refusal.** In `src/ui/editDetail.ts`:

```ts
// removed:
if ([...mergedUv.keys()].some((m) => (merged.get(m) ?? 1) < 1)) { error = UV_WITH_REDUCE; deps.toast(UV_WITH_REDUCE); deps.changed('readout'); return; }
export const UV_WITH_REDUCE = '...';
```

`UV_WITH_REDUCE` is deleted (not just unused) so 13.10 ("no longer recommend ... in any message, help text or document") holds by construction; a grep for the string is part of the test plan.

**13.4, 13.7 — verifying UV-on-simplified.** The transform's run order already is resize → simplify → UV edit → cleanup → placement → compression (`src/optimize/transform/index.ts`, unchanged — this is *not* superseded, only the comparison's refusal around it was). Because UV edit runs after simplify, `applyUvEdit` (`transform/apply.ts`) bakes the matrix into the TEXCOORD data of the **already-simplified** primitive (the one `compactPrimitive` rebuilt), which is exactly what "describe the UV edit in the coordinates of the simplified primitive" (13.7) requires — no change needed there either.

The gap is entirely in the comparison. `compareCompressedPrimitive` (`src/optimize/compressedGeometry.ts`) already accepts a `uvMaps` parameter (`ReadonlyArray<{ uvSet: number; matrix: UvMatrix }>`) and, when given one, maps the kept original vertex's UV through the matrix before computing the per-vertex UV error (see the `TEXCOORD_` branch of the `Spec` loop: `const moved = ro.components === 2 ? applyMatrixToArray(map.matrix, ro.data) : null; ...`). Today `semantics.ts`'s call site only ever fills `uvMaps` for the **compressed** case:

```ts
// semantics.ts, compressedPair(), current:
const uvMaps = !simplified && expected.compression ? (uvByKey.get(...) ?? []).map(...) : [];
```

The fix is to stop excluding `simplified`:

```ts
// semantics.ts, compressedPair(), new:
const uvMaps = (uvByKey.get(`${o.mesh}/${o.k}`) ?? []).map((e) => ({ uvSet: e.uvSet, matrix: e.matrix }));
```

This is the only line that changes in `compareCompressedPrimitive`'s call site; the function itself needs no change, because simplification without compression already routes through `compareCompressedPrimitive` with `listed.kind === 'simplified'` and `bits = EXACT_ATTRIBUTE_BITS` (near-zero tolerance for kept vertices, since meshoptimizer never moves a kept vertex) — the UV tolerance for a simplified-only primitive is therefore the float32-rounding tolerance already computed from `EXACT_ATTRIBUTE_BITS.texCoord` (20 bits, ≈1e-6 of the UV range), not the coarser 12-bit compressed tolerance. `uvTolerance()` in `uvExpected.ts` is unaffected (it sizes `toleranceUv` for the strict, non-compressed `compareUvEdits` path, used when the primitive has **no** geometry change at all — unchanged).

The remaining call site to adjust is `compareUvEdits`'s exclusion test, which must keep excluding this primitive from the *strict* per-vertex UV check (it has no 1:1 vertex correspondence with the original once simplified) while still letting `compareCompressedPrimitive` verify it:

```ts
// semantics.ts, existing line, kept as-is (already correct for this round — no change needed):
const strictUv = uvEdits.filter((e) => !(expected.compression && expected.geometry.get(e.key)?.kind === 'compressed'));
```

This line currently only pulls compressed primitives out of the strict path, leaving **simplified-but-not-compressed** primitives wrongly routed to `compareUvEdits` (which assumes 1:1 vertex correspondence — exactly the bug this requirement is fixing, together with the `uvEditProblem`/`editDetail.ts` refusal that used to make the combination unreachable). The corrected filter:

```ts
const strictUv = uvEdits.filter((e) => !expected.geometry.has(e.key)); // any geometry change (compressed or simplified) routes through compareCompressedPrimitive instead
```

And `compareUvEdits`'s own early-reject for this case:

```ts
// compareUvEdits(), existing:
if (expected.geometry.has(e.key)) problems.push(`${e.key}: a UV edit together with a geometry change on the same part cannot be verified`);
```

is deleted — that line is precisely the "cannot be verified" claim this requirement falsifies. With `strictUv` now excluding every geometrically-changed primitive, `compareUvEdits` never sees one, so the `problems.push` line is dead code once the filter is corrected; it is removed for clarity, not left as unreachable.

**13.5, 13.6 — fail closed, keep tolerances.** No tolerance value changes. `compareCompressedPrimitive`'s existing fail-closed behaviour (any vertex outside tolerance → `kind: 'changed'`, which `semantics.ts` turns into `status: 'changed'` on the `geometry` check) is unchanged; `Export_Gate`'s `canDownload` already blocks on any non-`'preserved'` check (`verify.ts`, unchanged).

**13.8, 13.9 — attach, no Working_Preview left on screen.** `OptimizeSession.execute()` already calls `this.deps.verify(...)` then (non-multi path) `this.settle({ status: 'done', result })`; `verify()` already calls `deps.controller.attachOptimized(...)` on success. `editDetail.ts`'s `apply()` already calls `controller.clearOptimized()` (removing the Working_Preview) *before* `deps.commit(...)` runs the verified run, so by the time verification attaches the new Copy there is no Working_Preview left to conflict with it — this ordering is already correct and unchanged.

**13.11 — the four reproduction flows.** Each is a `session.ts` + `semantics.ts` integration test fixture (not a new code path beyond Components 13 and 17):
  - (a) UV edit starting from the Original: `shownSource()` returns the Original; `commit` → `session.start({ bytes: originalBuffer, uvEdits: [...] })`; unaffected by this round except that it no longer needs `editDetail.ts`'s now-removed refusal to *not* fire (it never did for this flow).
  - (b) create a copy, then a UV edit on one part, then Apply: exercises `shownSource()` returning the Copy's buffer (Component 12) and the Copy_Record skip logic (Component 17.11).
  - (c) UV edit together with the automatic simplification set in Budgets: exercises the corrected `strictUv` filter and `uvMaps` passthrough (this component) when `options.perMesh` is empty but Budgets' triangle target still makes `simplifyPlan.ts` reduce the part.
  - (d) a UV edit applied in one run, then a simplification in a later run: exercises 17.11's "UV mapping edits SHALL be applied only as the change relative to the shown UVs" — the second run's `uvEdits` is empty (the Copy already has the baked UVs; `uvMerged()` in `editDetail.ts` naturally produces an empty transform list because `uvStates` starts empty and `deps.uv.applied()` — now the Copy's own record — contributes nothing to *send* since there is no further edit), and the *simplified* comparison for that primitive has no `uvMaps` entry, so it is the ordinary simplified-geometry comparison, unaffected by any UV logic. Each flow gets a reproduced-failing test (written against the current, un-patched code paths from Component 13's corrections and Component 17.11) and then a passing test once the fix lands (13.11).

**13.12 — cause attribution.** The implementation report (end of round) states explicitly, for each of the owner-named causes, whether it was a cause: (1) the editor's preview being built from `s.buffer` — **yes**, Component 12; (2) the UV transform excluded from the simplified-geometry comparison — **yes**, Component 13 (`uvMaps` line and the `strictUv` filter); (3) the explicit refusal in `semantics.ts`/`editDetail.ts` — **yes**, Component 13 (`compareUvEdits`'s `problems.push` line and `editDetail.ts`'s early return), both now removed.

### 14. Auto-match texture scale (Requirement 14)

**New capability.** Builds on the existing `uvFacts.ts`/`uvEdit.ts` pure functions; adds one new pure module, `src/optimize/texelMatch.ts`.

**Per-axis texel density, not isotropic.** `uvFacts.ts`'s existing `worldPerUvUnit`/`texelDensityFromArea` are **isotropic** (`sqrt(worldArea / uvArea)`): correct for the aggregate "texels per metre" readout, but insufficient for 14.6's directional requirement ("a 2 m × 1 m surface with UV 0–1 in both directions reports repeat 2 m × 1 m", i.e. different per axis). Auto-match needs the per-axis Jacobian of the UV-to-world map, which the aggregate area ratio cannot give (it is a single scalar). New functions, pure, no DOM:

```ts
// src/optimize/texelMatch.ts
/** Per-triangle UV-to-world Jacobian, accumulated by UV-space area (so a triangle with more UV coverage weighs more,
 *  matching how texelDensityFromArea already weights by uvArea / worldArea). */
export interface AxisWorldPerUv { u: number; v: number }

/**
 * For each triangle (a,b,c in world space; ua,va / ub,vb / uc,vc in UV space), the 2x2 Jacobian J maps a UV delta to a
 * world delta in the triangle's own tangent plane: world_delta ≈ J * uv_delta. The columns of J are ∂world/∂u and
 * ∂world/∂v, solved from the two edge equations (world_b - world_a = J*(uv_b-uv_a), world_c - world_a = J*(uv_c-uv_a)).
 * Returns null for a degenerate (zero UV area) triangle.
 */
export function triangleUvJacobian(a: Vec3, b: Vec3, c: Vec3, uva: [number, number], uvb: [number, number], uvc: [number, number]): { du: Vec3; dv: Vec3 } | null;

/**
 * Per-axis metres-per-UV-unit for a part: |∂world/∂u| and |∂world/∂v|, averaged over triangles weighted by UV area (same
 * weighting as the existing isotropic worldPerUvUnit, so the two agree when the mapping is isotropic — e.g. the 2x1 m
 * quad example gives u: 2, v: 1, matching 14.6 exactly, where the isotropic sqrt(worldArea/uvArea) would give sqrt(2) for both axes).
 */
export function axisWorldPerUv(triangles: Iterable<{ a: Vec3; b: Vec3; c: Vec3; uva: [number, number]; uvb: [number, number]; uvc: [number, number] }>): AxisWorldPerUv | null;
```

`axisWorldPerUv` replaces the single-scalar `worldPerUvUnit` call inside `measureUvTarget` (`uvFacts.ts`) for the purposes of Texture_Match's readouts (14.4, 14.6) — `measureUvTarget`'s existing `worldPerUv: { u, v }` field (already a per-axis shape in the `UvTargetFacts` interface!) is today filled with the **same isotropic value in both fields** (`{ u: w / sU, v: w / sV }` where `w` is the single scalar `worldPerUvUnit` result). This round changes that one line to call `axisWorldPerUv` instead of `worldPerUvUnit`, giving genuinely different `u`/`v` values when the mapping is anisotropic — the data model (`UvTargetFacts.worldPerUv`) does not change shape, only what fills it. `repeatSizeOf`/`scaleForRepeatSize`/`texelDensityOf` in `uvEdit.ts` already consume `{ u, v }` per-axis and need no change.

**Reference density and target.** New pure function, one reference per base-colour texture group, computed once from the parts' current (Shown_Source) densities:

```ts
/** The reference density for ONE group of tiled parts sharing a base-colour texture: the median of ALL members'
 *  isotropic densities (sqrt(u*v) of each part's axisWorldPerUv-derived density), including each part itself; an even count
 *  takes the mean of the two middle values. A group with a single part gets DEFAULT_TARGET_DENSITY_PX_M. `sourceIds` names the
 *  member(s) whose density gave the median. */
export const DEFAULT_TARGET_DENSITY_PX_M = 512;
export function groupTargetDensity(parts: readonly { partId: string; densityPxM: number }[]): { density: number; source: 'median' | 'default'; sourceIds: string[] };
```

Every member of the group then gets per-axis scales (`scaleForTargetDensity` once for u and once for v) so that both its u and v densities equal the group reference; after Auto-match all members of a group have the same density on both axes. This replaces an earlier `targetDensityFor(parts, exclude)` that used the median of the OTHER parts: with two parts at 2048 and 4096 px/m each aims at the other's density, so they swap values and never match (14.3 requires each part's density to equal the reference density). `reference.sourceParts` lists the member(s) that gave the median.
**Skip rules (14.8, 14.9, 14.11).** Texture_Match reuses, unchanged, the existing `bakedMappingReason` (Requirement 7.10/7.11) and `checkMaterialSlots`/`checkUvAccessor` refusal chain already computed per part by `measureUvTarget`'s `blockReason`/`baked` fields — a baked/atlas part is skipped with its existing reason string; "Edit anyway" (7.10) is the same per-material override already wired in `uvPanel.ts`'s `onUvEditAnyway`. A part with no base-colour texture or an undecodable size is already distinguishable via `measureUvTarget`'s `size` lookup returning `null` — Texture_Match adds the words "no base-colour texture" / "texture could not be decoded for its size" to the existing skip-reason surface; no new refusal logic.

**UI and wiring (14.1, 14.3, 14.5, 14.10, 14.12).** `uvPanel.ts` gains an "Auto-match texture scale" button above the existing scale/rotation/offset/repeat grid, and wraps that existing grid plus the "Lock proportions" checkbox in a `<details>` labelled "Advanced" (14.10 — the controls themselves, their callbacks and their pure model functions in `editDetailModel.ts` are unchanged, only their DOM container). Pressing the button calls a new `EditModeDeps` method `uvAutoMatch(mesh)` that: (1) computes `axisWorldPerUv` and the reference density for every tiled part sharing a texture with `mesh` (via the existing per-material texture-row grouping already available through `deps.uv.facts`/`textureUsage.ts`'s material grouping); (2) computes `scaleForRepeatSize`-equivalent per-axis scale via a new pure helper `scaleForTargetDensity(axisWorldPerUv, currentDensity, targetDensity)`; (3) calls the existing `uvEdit` dispatch path (`edit.uvEdit((st) => uvSetScale(...))` composed for both axes) so the result flows through the same live-preview (`uvPreview.ts`) and pending-edit tracking as a manual scale change — Apply (14.5) saves it exactly as any other UV edit, through the existing `UvCommit`/`commit()` path (Component 13). Because it reuses `uvEdit`, a later manual edit of Advanced after Auto-match (14.12) is simply the next call to `uvSetScale`/`uvSetOffset` etc. on the already-updated state — no special-casing needed. The readout line (14.4) is a new `uvPanel.ts` paragraph: `"Matched to <part name> (<density> px/m, <source: or 'default'>): repeat <W> × <H> cm"`, patched the same way `uvDensityText`/`uvRepeatText` already are.

**14.7 — test before code.** The test for 14.6 (`axisWorldPerUv` of a 2×1 m quad with UV 0–1 reports `{ u: 2, v: 1 }`) is written and run (and the PBT-unsuitable "2×1 m quad" is an EXAMPLE test per the classification below, not a property) before `uvFacts.ts`'s call site is changed to use it, satisfying the ordering requirement directly (the function is implemented, unit-tested in isolation, then wired in).

### 15. Tangent rewriting on UV edit (Requirement 15)

**New capability.** `src/optimize/transform/apply.ts`'s `applyUvEdit` gains tangent handling; `compressedGeometry.ts` already compares TANGENT (see its existing `specs.push({ kind: k === 'NORMAL' ? 'normal' : 'tangent', ... })` branch) but only for the compressed/simplified path — this round adds a **plain** (uncompressed, unsimplified) TANGENT comparison to `semantics.ts`'s strict path for a primitive with a UV edit.

**Derivation.** A primitive's tangent frame at a vertex is `(T, B, N)` with `B = cross(N, T) * w` (glTF's convention, `w` the handedness in `TANGENT.w`). A UV edit's linear part is the 2×2 `[[a, c], [b, d]]` (`UvMatrix` without the translation). The *new* direction of increasing U on the surface, `T'`, is the old tangent-plane direction that maps to `(1, 0)` under the UV map's inverse — i.e. `T'` (before re-normalizing) is `inverse([[a,c],[b,d]])` applied to `(T, B)` as a basis:

```
[inv.a, -inv.b]  [T]     // inv = invertMatrix({a,b,c,d,tx:0,ty:0})  (uvEdit.ts, already exists)
[ ...       ] * [B]  =  T'   (unnormalized; T' = inv.a * T - inv.b * B, B = w * cross(N, T); glTF's B points toward decreasing V)
```

This is exactly "new tangent = combination of old T and B using the inverse 2×2 of the UV matrix" from the requirement. `T'` is then re-normalized; the handedness `w` flips sign exactly when `det(inv) < 0` (a mirrored UV map), matching 15.1's "including the sign in the w component when the UV mapping is mirrored". A pure UV-space derivation is preferred over a per-triangle derivative recomputation (which `compressedGeometry.ts`'s `linear()`/`worldDirections()` do for the *compression* comparison, operating on node matrices) because the UV edit's matrix is already known exactly and uniform per primitive, so no numerical differentiation is needed.

```ts
// src/optimize/uvEdit.ts — new pure function, alongside invertMatrix:
/** Rotates/mirrors a tangent (T, handedness w) for a UV map whose linear part is m. Null when m is singular (no rotation
 *  can be derived) or when T is not a unit-length-ish vector (degenerate tangent, left unchanged by the caller instead). */
export function transformTangent(m: UvMatrix, tangent: [number, number, number], bitangentSign: 1 | -1, normal: [number, number, number], w: number): { tangent: [number, number, number]; w: number } | null {
  const inv = invertMatrix({ ...m, tx: 0, ty: 0 });
  if (!inv) return null;
  const bitangent = cross(normal, tangent).map((x) => x * bitangentSign) as [number, number, number]; // B = cross(N,T)*w, existing glTF convention
  const tx = inv.a * tangent[0] - inv.b * bitangent[0], ty = inv.a * tangent[1] - inv.b * bitangent[1], tz = inv.a * tangent[2] - inv.b * bitangent[2];
  const len = Math.hypot(tx, ty, tz);
  if (!(len > 1e-12)) return null;
  const det = inv.a * inv.d - inv.b * inv.c;
  return { tangent: [tx / len, ty / len, tz / len], w: det < 0 ? (-w as 1 | -1 extends number ? number : number) : w };
}
```

(`det` here is of the UV map's own linear part, equivalently `inv`'s determinant has the same sign as `m`'s since inversion preserves sign — either is fine to test.)

**15.2 — pure offset/uniform-positive-scale leaves TANGENT untouched.** `transformTangent`'s result is identical (up to float rounding) to the input when `m`'s linear part is a uniform positive scale (any `k·I`, since `inv = (1/k)·I` is a scalar multiple of identity and re-normalizing removes the scalar) — so rather than special-case "is this a pure offset or uniform positive scale", `applyUvEdit` simply **skips the TANGENT rewrite** (byte-identical copy) whenever `isIdentityMatrix` holds for the matrix's linear part after removing translation and when `scaleU === scaleV` and the sign is positive and rotation is 0 — in practice, the existing `isIdentityTransform`/`isIdentity3x3` checks already short-circuit the *whole* UV edit (including TANGENT) when the transform is pure identity; for the pure-offset and pure-uniform-positive-scale cases specifically, the design computes `transformTangent` and compares bit-for-bit against the original (cheap: 3 floats per vertex) and keeps the original `Float32Array` object (no new allocation, no `applied.push` for tangent) when every vertex's result matches within `1e-7` absolute — this guarantees 15.2's "byte-identical" claim is enforced by measurement, not by a potentially-incomplete case analysis of which matrices count as "pure offset or uniform positive scale".

**15.3 — no TANGENT, has normal map.** `applyUvEdit` only ever rewrites an attribute that exists; a primitive with no TANGENT accessor is simply not touched by the new code path (the existing `prim.getAttribute('TANGENT')` lookup returns `undefined`, and the new block is skipped). `src/optimize/uvPreview.ts`'s live preview already relies on three.js's own derivative-based tangent computation for materials without an explicit TANGENT attribute (three.js's `MeshStandardMaterial` uses `#ifdef USE_TANGENT ... #else` shader branches that fall back to screen-space derivatives of the UV-mapped position — this is a property of three.js, not of this codebase, and needs no new code), and the exported GLB with no TANGENT attribute causes any spec-compliant viewer (including three.js when it re-loads the exported file) to do the same derivative-based fallback — so preview and export already agree by construction once UV data in both is identical (15.5). No new preview code is needed for 15.3/15.5; the design records this as the reason no "derive and write tangents when absent" feature is being added (15.3 explicitly forbids adding one).

**15.4 — Expected_Change_Manifest and comparison.** New field on `ExpectedChanges` (`semantics.ts`), parallel to `uv`:

```ts
export interface ExpectedTangentRewrite { key: string /* ${mesh}/${primitive} */; toleranceDeg: number }
export interface ExpectedChanges {
  // ...existing fields...
  tangents: readonly ExpectedTangentRewrite[]; // new; defaults to [] via NO_CHANGES
}
```

Built the same way `withUvEdits` builds `uv`: a new `withTangentRewrites(base, edits, tangentsRewritten)` in `uvExpected.ts`, fed from a new `applyUvEdit` return field `tangentRewritten: Array<{ mesh, primitive }>` (the subset of `done` whose TANGENT was actually rewritten, i.e. excluding the byte-identical-skip case above). `compareSemantics`'s `attributes`/`geometry` checks already special-case a primitive listed in `expected.geometry` (simplified/compressed) to skip strict attribute comparison; a primitive with a tangent rewrite but **no** geometry change needs its own small carve-out in the `attributes`/`geometry` reads: wherever `r.accessor(a[k])` is computed for `k === 'TANGENT'`, substitute "recompute from the original TANGENT via `transformTangent` with the listed UV matrix and compare within `toleranceDeg`" exactly as `compareUvEdits` does for UV — a new function `compareTangentRewrites(A, B, pa, pb, edits)`, structurally identical to `compareUvEdits`, added as its own `check('tangents', ...)` call, parallel to and independent of the `uv` check (a primitive can have a UV edit without a listed tangent rewrite — if the primitive has no TANGENT attribute at all — and the geometry/attributes check's existing `uvSkip` exclusion pattern extends with a `tangentSkip` set built from `expected.tangents` the same way `uvSetsOf` builds `uvSkip`).

**15.6 — preview/export visual match.** This is integration-verified (Testing Strategy), not a property: it needs a real GPU render, listed under "Integration / manual verification" below.

**15.7 — quantized/compressed/sparse TANGENT refusal.** `uvEditRefusal` (`transform/apply.ts`) and `uvAccessorKind`/`checkUvAccessor` (`uvEdit.ts`) already classify and refuse on the **TEXCOORD** accessor's kind (Requirement 7.17). This round adds the identical classification call for the primitive's **TANGENT** accessor (when present) inside `uvEditRefusal`: `uvAccessorKind` is already generic over which accessor it is given (it takes `UvAccessorFact`/`UvPrimitiveFact`, not a TEXCOORD-specific shape), so the fix is one more call site, not a new function: `if (tangentAccessor exists) { const k = uvAccessorKind(tangentFacts, primFacts); if (k !== 'plain-float') return refusal naming TANGENT and the kind; }`.

### Correctness Properties (16–17 coverage) — prework


### 16. Editor as a tab in the inspector (Requirement 16)

**Supersedes:** Component 4 ("Editor_Panel docked next to the viewer") and the dock-related half of Component 10.

`src/ui/inspectorView.ts`'s `Tab` type and `TABS` array (currently `'issues' | 'materials' | 'textures'`, a fixed `TABS` constant) become:

```ts
type Tab = 'issues' | 'materials' | 'textures' | 'edit';
// TABS stays a plain array; 'edit' is appended/removed at runtime rather than listed statically, since it exists
// only while an Edit_Session is open (16.1, choosing the "exists only while editing" option over "always present,
// disabled" because a disabled-but-visible fourth tab would permanently claim space in the tab strip for a control
// most sessions never use, and Requirement 16.6 already requires removing it on end — keeping a disabled tab around
// would mean building and then discarding that removal logic's symmetric "add" half anyway).
```

The inspector view gains `setEditTab(open: boolean, content: () => HTMLElement): void`, called by `optimizeWiring.ts`'s existing `syncDock()`-equivalent (renamed `syncEditTab()`) whenever `edit.isOpen()` changes. Opening: appends an `Edit` tab button (same `el('button', { role: 'tab', ... })` construction `TABS.forEach` already uses, so keyboard behaviour — arrows/Home/End — is inherited for free, satisfying 16.9 without new logic, since the existing `keydown` handler already operates on `TABS.length`, which now includes `edit`) and a panel (`#panel-edit`, `role="tabpanel"`), selects it, and remembers the previously-selected tab (`previousTab: Tab`, a new field on the view's state) for restoration (16.6). Closing: removes both the tab button and panel, reselects `previousTab`, and calls `.focus()` on the DOM node that invoked `enter()` — `editDetail.ts`'s `enter()` is passed an `opener: HTMLElement` (the "Edit detail"/dock-reveal button) through a new `EditModeDeps.opener` accessor returning `document.activeElement` at the moment `enter()` starts (mirrors the existing `pendingFocus`/`focusAfter` pattern in `optimizeStripModel.ts`, reused rather than duplicated).

`#panel-edit`'s content is exactly what `createEditorDock()` (`editDetail.ts`) renders today — the dock's internal DOM (ratio slider, UV panel, pivot panel, Apply/Discard footer) is unchanged; only its **mount point** moves from `#editor-dock` (a sibling of `.viewer-stage` inside `#viewer-pane`) to `#panel-edit` (inside `#inspector`). `createEditorDock()`'s `open()`/`close()`/`patch()` methods operate on a root element handed to them; the only change in `editDetail.ts` is which element that root is appended to, which becomes the caller's (`optimizeWiring.ts`'s) responsibility via the existing `root.append(...)` call now targeting `#panel-edit` instead of `#editor-dock`.

`index.html` drops `#editor-dock` entirely (and its explanatory comment); `#viewer-pane` contains only `.viewer-stage` (16.2). `#inspector`'s markup needs no new static element — `#panel-edit` is created and destroyed by `setEditTab`, matching how the tab button itself is created and destroyed (16.1's "exists only while editing").

**16.3–16.4 — viewer size and page height unchanged.** Because the editor no longer lives inside `#viewer-pane`, `.viewer-stage`'s size is no longer coupled to whether a session is open at all (today's `.viewer-pane[data-dock-open] > .viewer-stage { min-height: 6rem; }` rule, which *shrinks* the viewer while editing, is deleted along with the rest of the dock CSS). `#inspector`'s width and `#optimize-strip`'s presence are already unaffected by which of its own tabs is selected (the existing `.tabpanel` rule scrolls internally — see 16.5 below); adding a fourth tab changes nothing about `#inspector`'s own box size, so the page layout is unaffected by construction once the dock's CSS is removed, rather than needing a new rule to actively "keep it unchanged" (16.3, 16.4 verified by the layout test / fixed-width checks in the Testing Strategy, not by new runtime logic).

**16.5 — internal scroll, sticky footer.** `.tabpanel` already has `overflow: auto` and `min-height: 0` (`src/style.css`); `#panel-edit` is a `.tabpanel` like the other three, so it inherits this. The Apply/Discard footer already uses `position: sticky; bottom: 0;` in `.editor-dock__footer` — that class (renamed `.editor-panel__footer`, which already exists in the CSS as a second, presumably-unused-until-now rule with the identical sticky-footer pattern — `src/style.css` already has both `.editor-dock__footer` and `.editor-panel__footer` defined identically, so this round simply standardises on `.editor-panel__footer` and deletes `.editor-dock__footer` along with `.editor-dock` itself) is applied to the dock's footer element inside `#panel-edit`, giving 16.5 without a new CSS rule.

**16.7–16.8 — narrow layout.** Deciding how the user sees the model and the slider together on mobile (asked for in the correction brief): the Edit tab is simply the fourth entry in `#inspector`'s existing tab list, which in the Narrow_Layout is itself reached through the `mobile-tabs` "Findings" button (`index.html`'s `#mtab-inspector`) — so on mobile, opening the editor automatically switches the mobile tab bar to "Findings" (`data-mobile-tab="inspector"`) *and* selects the Edit tab inside it, exactly mirroring how entering Edit mode today already needs the dock to be visible. This satisfies "the mobile Findings tab shows Edit when editing" directly: no split-view or second mobile tab is added, because the Viewer remains reachable by tapping the adjacent "Viewer" mobile tab (16.8's "Viewer one tab away without losing the session" — switching mobile tabs never touches `edit`'s session state, since `edit.isOpen()`/`working`/`previewer` live in `editDetail.ts`'s closures, untouched by which `#inspector` tab or which mobile tab is selected). Apply/Discard stay visible because `#panel-edit`'s sticky footer (16.5) is inside the panel that **is** the active mobile tab's content once "Findings" is selected. The CSS removal is: delete the `@media (max-width: 1024px) and (max-height: 700px)` dock-specific rules (`.viewer-pane[data-dock-open] ...`) and the `data-dock-open` attribute entirely — it is never set once `#editor-dock` no longer exists. `src/layoutCss.test.ts` is updated to assert the Edit tab's presence/absence and the four-tab list's layout at 390/768/1024/1280 px instead of the dock's rules (16.10).

### 17. One Original, one Copy, and the Copy_Record (Requirement 17)

**Data model.** New type, alongside `OptimizeResult`/`OptimizeState` in `src/optimize/session.ts`:

```ts
/** What the current Optimized_Copy already contains, so the next run — "Optimize" or an editor Apply from the copy — sends
 *  only the change relative to it, never a value the copy already has (17.11). Cleared exactly when the copy is (17.12). */
export interface CopyRecord {
  /** Texture index -> the pixel size it was capped to by this record's run (so a later request for the same or a larger cap is a no-op; the planner's own fitDimensions already refuses to enlarge, so this field exists only to make "already at or below the cap" an explicit, testable fact rather than an emergent one). */
  textureCaps: ReadonlyMap<number, { width: number; height: number }>;
  /** Mesh index -> the triangle ratio relative to the ORIGINAL mesh that this record's run already achieved (ratios are always expressed relative to the Original, per 17.11's "a part already at the triangle target SHALL NOT be simplified again" — simplification ratios are inherently relative to the source mesh, so the record keeps the Original-relative ratio, not a Copy-relative one, to make "already at the target" a direct comparison). */
  meshRatios: ReadonlyMap<number, number>;
  /** Mesh index -> the UV matrix baked into that part by this record's run (identity composed with any earlier run this copy carries forward). Relative-to-Original, for the same reason as meshRatios. */
  uvTransforms: ReadonlyMap<number, UvTransform>;
  /** The placement already baked into this copy (factor/offset relative to the ORIGINAL's bounds), or null. */
  placement: { factor: number; offset: [number, number, number]; anchor: Anchor; move: Vec3 } | null;
  /** The compression already written into this copy, or null. */
  compression: CompressionKind | 'none';
}
export const EMPTY_COPY_RECORD: CopyRecord = { textureCaps: new Map(), meshRatios: new Map(), uvTransforms: new Map(), placement: null, compression: 'none' };
```

This is deliberately the same shape `options: StripOptions` already carries (`perMesh`, `uv`, `placement`, `compression`, plus the new `textureCaps`) — `CopyRecord` is not a new parallel bookkeeping structure so much as a name for "the subset of `StripOptions` that is true of the *attached copy*, as opposed to the subset that is true of *this editing session's unsaved intent*". Concretely: `optimizeWiring.ts`'s `options` variable, which today conflates "what the next run will do" with "what the current copy already has" (both read through the same `deps.applied()`/`deps.uv.applied()` accessors in `editDetail.ts`), is split:

```ts
let options: StripOptions = { ...DEFAULT_STRIP_OPTIONS, floor: ... };  // unchanged: the strip's own choices (cleanup, floor, encode, compression, overrides) — never cleared by a run
let copyRecord: CopyRecord = EMPTY_COPY_RECORD;                          // new: what the attached copy's bytes already contain
```

`deps.applied()` (ratios) and `deps.uv.applied()` (UV) in `editDetail.ts`'s `EditModeDeps` now read `copyRecord.meshRatios` / `copyRecord.uvTransforms` instead of `options.perMesh` / `options.uv`. `options.perMesh`/`options.uv`/`options.placement` keep their current meaning for the **strip's own** "Create/Optimize" button (planned from `options` plus `copyRecord` together — see below) but are no longer the channel through which the editor's Apply reads "what's already there"; that is now always `copyRecord`, which is updated only on a verified run, never accumulated by UI interaction alone.

**17.2–17.3 — "Create optimized copy" (Original shown).** `callbacks.onPreview` already calls `session.start({ bytes: s.buffer, ... })`; this is unchanged — "start from the Original" is already true whenever `variant === 'original'`, because `s.buffer` in that branch is `controller.getState().buffer`, the Original. What changes: the run's input must **not** include any `options.perMesh`/`options.uv`/`options.placement` left over from a prior session once that prior session's result became the Copy — because those are no longer accumulated past a successful run (see "clearing" below), `options` naturally contains only "this session's strip choices" once the clearing rule is in place, making 17.3 ("SHALL NOT include any operation that only the Optimized_Copy contains") a consequence of the clearing rule rather than a new filter at the Create call site.

**17.4.** `#opt-preview-note` (or equivalent, in `optimizeStripModel.ts`'s derived model) renders "Replaces the current optimized copy." whenever `variant === 'original' && session.currentResult() !== null` — a one-line addition to the strip's existing label-selection logic (which already branches on `variant` for `CREATE_LABEL` vs. an "Optimize" label per 17.5).

**17.5–17.6 — "Optimize" (Copy shown).** `CREATE_LABEL` (`optimizeStripModel.ts`) becomes a function of `variant`: `'Create optimized copy'` when `variant === 'original'`, `'Optimize'` when `variant === 'optimized'` (17.5). Pressing it while `variant === 'optimized'` must start from the Copy's bytes, not the Original's: `callbacks.onPreview`'s `session.start({ bytes: s.buffer, ... })` call is changed to `bytes: shownSource().buffer` (the same helper Component 12 introduces), and `originalFileBytes` likewise follows the Shown_Source's size. The run's requested operations are `options` (the strip's current choices) **minus** what `copyRecord` already contains (17.6's "keep the edits already in it" — i.e. do not re-send a texture cap the copy is already at, do not re-send a mesh ratio the copy already achieved, etc.); this subtraction is exactly the four sub-rules of 17.11, detailed below.

**17.7–17.9 — Apply updates the single Copy; replace-on-success.** No change beyond what Components 12–13 already establish: `editDetail.ts`'s `apply()` already calls `deps.commit(...)` which calls `session.start(...)`; `OptimizeSession.execute()` already calls `this.settle({ status: 'done', result })` exactly once per run, and `this.releasePrevious()` (called at `start()`'s acceptance point, before the new run allocates anything) already guarantees at most one `OptimizeResult` exists at a time. The only new wiring: on `status === 'done'`, `optimizeWiring.ts`'s existing `session.subscribe(...)` handler gains one line, `copyRecord = recordFromRun(copyRecord, runInputs, state.result.report)`, building the new `CopyRecord` from (a) the record the run started from (empty, if the run started from the Original) composed with (b) what this run's report says it actually did (`TransformReport.resizedImages`, `.simplified`, `.uvEdited`, `.placement`, `.compression` — all already present on `TransformReport`). This single update point gives 17.9 ("update the new copy, show it, update stats/verdict/download... in the same step") for free: `copyRecord`, `session.currentResult()`, `controller.getOptimized()` and `controller.getVariant()` are all updated inside the same `session.subscribe` callback invocation, before `render()` is called, so every derived read (`verdicts()`, `estimate()`, `stripState()`) sees the new copy consistently.

**17.10 — keep the previous Copy on failure/Discard.** Already true of `OptimizeSession`: a `'refused'`/`'failed'`/`'rejected'`/`'timed-out'`/`'cancelled'` outcome never calls `this.releasePrevious()` again after the run already passed its own acceptance check (release happens once, at `start()`'s acceptance, *before* the new bytes are even fetched — so a run that fails after that point has already given up the *old* copy's object, but — critically — `session.currentResult()` for the `multi` (budget) path explicitly falls back to `kept` on `'refused'`/`'unchanged'`, and for the single-attempt path (editor Apply, which always uses `multi = false`) a failure state (`'failed'`, or a `'done'` whose `verification.gate.allowed` is false) is reported through `OptimizeState`, and `optimizeWiring.ts`'s `session.subscribe` handler's existing guard `if (v.gate.allowed && v.outputValid && v.previewAttached) { controller.setVariant('optimized'); ... }` already does **not** call `setVariant`/does not treat the result as the new shown version when verification failed — so the previously-attached `OptimizeResult`'s `OptimizedPreview` (still held by `controller.getOptimized()`, since `attachOptimized` inside `verify()` running `deps.controller.attachOptimized(plain, ...)` for the **candidate** happens before the gate check, meaning a failed verification *does* temporarily attach the bad candidate for inspection) is swapped back by the **new requirement** that a failed run must restore the previous copy's preview. This is the one real behavior gap: today `verify()`'s `attachOptimized` call attaches whatever was just produced, pass or fail, and only the *strip's* variant-selection UI happens to not switch to it — the model underneath still shows the failed candidate if the user had the copy selected. The fix: `OptimizeSession`'s `execute()` on a non-`accepted` single-run result (`!multi` path's `this.settle({ status: 'done', result })`) is followed, in `optimizeWiring.ts`'s subscribe handler, by re-attaching the previous good copy when `!v.gate.allowed`: `if (!(v.gate.allowed && v.outputValid)) { reattachPreviousCopy(); }`, where `reattachPreviousCopy()` re-runs `controller.attachOptimized(copyRecordBytes, ...)` from the bytes the `CopyRecord` was last built from (kept alongside `copyRecord` as `copyRecordBytes: ArrayBuffer | null`, updated in the same place as `copyRecord`). `copyRecord`/`copyRecordBytes` themselves are untouched by a failed run (they are only ever reassigned on `status === 'done'` with `gate.allowed`), satisfying 17.10's data-level half directly.

**17.11 — the four skip sub-rules**, each a direct comparison against `copyRecord`, computed where `callbacks.onPreview`/`edit.apply()` build the run's input:

1. *Texture already at or below the cap.* Already true structurally: `planCandidate`'s existing `fitDimensions` (`resample.ts`) already refuses to enlarge (`if (!fit.changed) { outcomes.push({ status: 'unchanged', reason: 'Already ... at or below ..., images are never enlarged.' ...}) }`), so a texture the Copy already capped is untouched by a later run **even without reading `copyRecord`** — the owner's framing ("a texture already at or below the cap is untouched by the planner anyway") is confirmed by this existing code, not a new rule; `copyRecord.textureCaps` is recorded for the *report* and the "no double-application" test (17.13), not because the planner needs it to decide.
2. *Part already at the triangle target is not re-simplified.* This one **is** a new rule: `simplifyPlan.ts`'s `makeSimplifyFunction` always treats `settings.perMesh` ratios as relative to the *mesh passed in* — when a run starts from the Copy's bytes, the mesh passed in is **already simplified**, so an unguarded repeat of the same ratio would simplify the already-simplified mesh again (true double simplification, compounding shape error). The fix: `optimizeWiring.ts`'s run-input assembly computes `perMesh` for a Copy-sourced run as "only meshes where `options.perMesh`'s ratio differs from `copyRecord.meshRatios`'s ratio for that mesh, and even then expressed as a ratio relative to the ORIGINAL (since `simplifyPlan.ts` and `compressedGeometry.ts`'s `EXACT_ATTRIBUTE_BITS` tolerance both already assume "relative to the original scene", not "relative to the copy") — which in turn means a genuinely *new, explicit* simplify request on an already-simplified mesh is only possible by the user picking a *different* target ratio in Edit mode (which is exactly "not repeated from stale perMesh, but an explicit user request", matching the requirement's wording verbatim). When the ratio is unchanged from `copyRecord.meshRatios`, that mesh is omitted from the run's `perMesh` map entirely, so `simplifyPlan.ts` never sees it and cannot re-simplify it.
3. *UV mapping sent only as the change relative to the shown UVs.* This is Component 13's `uvMerged()`/`mergedUv` mechanism directly: `uvStates` (per-session) starts empty on `enter()` (Component 12), and `uvMerged()` already only emits an entry for a mesh when `uvStates.get(mesh)` is non-identity — a session that never touches a part contributes nothing for it, so the run's `uvEdits` array (built in `apply()`'s `ops` loop) is empty for that part. The composed matrix sent is the session's own transform (relative to the Shown_Source's current UVs, i.e. relative to the Copy's already-baked UVs when the Copy is shown) — never the Copy's existing matrix composed again, because `uvFacts.ts`'s `measureUvTarget`'s `start` parameter (Component 12) is now always identity when reading from the Copy (the Copy's "applied" UV *is* its baseline).
4. *Placement computed from current world bounds, so an already-placed model moves by 0 m.* `anchorPlacement(bounds, anchor, move, unitFactor)` (`placement.ts`) already takes `bounds` as an argument rather than reading a stored "original bounds" — when a run starts from the Copy, `optimizeWiring.ts`'s `onPreview` callback must pass the **Copy's own measured bounds** (from `copy.measurements` / `CurrentCopy`, already available via `currentCopy()`) instead of always the Original's `analysis.getState()` bounds. With that one substitution, `anchorPlacement`'s existing math (`factor`/`offset` computed from `anchorPoint(bounds, anchor)`) naturally yields `offset ≈ 0` for an anchor the Copy already satisfies (e.g. re-choosing Floor when the Copy is already floor-anchored gives `anchorPoint(copyBounds, floor).y ≈ 0`, so the new offset's Y component is `0 - factor*0 = 0`) — again a consequence of threading the right bounds through an already-correct formula, not new placement arithmetic.

**17.12 — storing and clearing.** `copyRecord`/`copyRecordBytes` are reset to `EMPTY_COPY_RECORD`/`null` in exactly the two places `controller.clearOptimized()` is called from `optimizeWiring.ts`'s own code (not every call site of `clearOptimized` — the editor's internal `teardown()`/`restorePrevious()` calls are about the *Working_Preview*, not the Copy, and must not clear `copyRecord`): (a) `callbacks.onDiscard` (the strip's own Discard, which calls `session.discard()` → `this.deps.release?.()` → `controller.clearOptimized()`), and (b) `controller.subscribe`'s existing `if (s.status === 'loading') { ... }` branch (a new file opening already resets `options`; it now also resets `copyRecord`/`copyRecordBytes`).

**17.13 — the ordering test.** One integration test in `src/optimize/session.lifecycle.test.ts` (or a new `copyRecord.test.ts`) scripted exactly as named: open a fixture, Create (copy A, options O1), enter editor and apply a UV edit (copy A' = A + uv, `copyRecord` now `{uv: ...}`), press "Optimize" (copy A'' = A' with O1 re-applied — asserts O1's operations are not re-applied beyond what `copyRecord` already reflects, i.e. asserts the texture caps and any simplify ratio in O1 appear in the resulting report's `applied` list at most the expected number of times, not accumulated), switch `variant` back to `'original'`, press "Create" again (copy B) — asserts B's `TransformReport` contains none of the UV edit or extra simplify operations that only A'/A'' had (comparing B's digest-equivalent structural content, or simply asserting `expectedFromTransformReport`-equivalent facts, against a copy created directly from the Original with O1 and nothing else, built as a reference in the same test).

### Data Models (round 2 additions)

- `CopyRecord { textureCaps, meshRatios, uvTransforms, placement, compression }` and `EMPTY_COPY_RECORD` — Component 17, `src/optimize/session.ts` (or a new `src/optimize/copyRecord.ts` if `session.ts` is judged large enough already; either location keeps the type pure and import-light).
- `ExpectedTangentRewrite { key, toleranceDeg }`, and `ExpectedChanges.tangents: readonly ExpectedTangentRewrite[]` — Component 15, `src/optimize/semantics.ts`, parallel to the existing `uv` field.
- `AxisWorldPerUv { u, v }` and `groupTargetDensity`'s return `{ density, source, sourceIds }` — Component 14, `src/optimize/texelMatch.ts` (new file).
- `UvTargetFacts.worldPerUv`'s existing shape is unchanged; only the function that fills it (`axisWorldPerUv` instead of the isotropic `worldPerUvUnit`) changes, inside `uvFacts.ts`'s `measureUvTarget`.
- `TransformReport` gains `tangentRewritten: ReadonlyArray<{ mesh: number; primitive: number }>` (Component 15) and `applyUvEdit`'s return type gains the same field, parallel to its existing `{ mesh, primitive, uvSet, split }[]` return.
- `EditModeDeps` gains `shownSource(): { buffer: ArrayBuffer; variant: PreviewVariant }` (Component 12) and `uvAutoMatch(mesh: number): void` (Component 14); `EditMode`'s public interface is otherwise unchanged.
- `Tab` (`src/ui/inspectorView.ts`) gains `'edit'`; the inspector view gains `setEditTab(open, content)` and a `previousTab` field (Component 16).

### Correctness Properties (round 2 additions)

*Numbering continues from Property 49 above.*

### Property 50: The Working_Preview always starts from the Shown_Source

For any `ShownModel` (Original or Optimized_Copy) at the moment the editor opens, the Working_Preview's byte content is identical to the Shown_Source's byte content, and the measured triangle count, UV mapping and world bounds of the freshly-opened Working_Preview equal those of the Shown_Source measured directly (no change is introduced merely by opening the editor).

**Validates: Requirements 12.1, 12.2, 12.3, 12.5**

### Property 51: Editor controls open at the Shown_Source's own identity

For any Shown_Source, every control the editor shows on open (triangle share per part, UV transform per part, pivot anchor, Move offset) reads as the identity relative to that Shown_Source: triangle share 100%, UV transform the identity matrix, anchor "Keep original", Move zero — never a value expressed relative to the Original when the Copy is shown.

**Validates: Requirements 12.4**

### Property 52: Discard restores the version and leaves the Copy untouched

For any Shown_Source at the moment the editor opens, and for any sequence of in-session edits (geometry ratios, UV transforms, pivot/move) made and then discarded without Apply, the version shown after Discard is byte-identical to the version shown before the editor opened, and the Optimized_Copy's bytes (and its Copy_Record) are byte-for-byte identical to their state before the session, regardless of what was edited meanwhile.

**Validates: Requirements 12.6**

### Property 53: Camera, selection and view mode survive an editor session

For any camera position/orientation, selected target and view mode set before the editor opens, and for any sequence of edits followed by Discard, the camera, selection and view mode read back afterward are unchanged.

**Validates: Requirements 12.7**

### Property 54: Apply sends only this session's changes, relative to the Shown_Source

For any prior Copy_Record and any set of in-session edits (geometry ratios, UV transforms, placement), the operations handed to the run equal the prior Copy_Record's operations with exactly this session's deltas applied: a part untouched this session contributes no new operation beyond what the Copy_Record already lists, and the run's declared source bytes are the Shown_Source's bytes.

**Validates: Requirements 13.1, 13.2**

### Property 55: A UV edit and a triangle reduction on the same part always both run

For any part that receives both a UV edit and a triangle share below 100% in the same session, pressing Apply starts a run containing both operations and never shows (or returns as an error state) the removed `UV_WITH_REDUCE` message.

**Validates: Requirements 13.3**

### Property 56: UV-on-simplified verifies by mapping the Run_Baseline UV through the listed matrix

For any primitive simplified in a run and given a listed affine UV matrix for that primitive, a copy whose kept vertices carry `applyMatrixToArray(matrix, originalUv)` within the simplified-geometry UV tolerance compares as preserved by the semantic comparison; a copy whose kept vertices differ from that mapped value by more than the tolerance (on at least one component) compares as changed, regardless of whether the primitive is also compressed.

**Validates: Requirements 13.4**

### Property 57: An unlisted difference always blocks the gate and keeps the previous copy

For any `ExpectedChanges` and any produced copy that differs from what is listed (in geometry, UV, tangents, placement or any other checked aspect) by more than its tolerance, `Export_Gate.allowed` is false and the session's `currentResult()` after that run equals its `currentResult()` from before the run.

**Validates: Requirements 13.5**

### Property 58: A verified run always attaches the copy and clears the Working_Preview

For any successful, verified run started from any Shown_Source, after verification completes the controller's shown variant is `'optimized'`, the attached preview's buffer is the run's output, and the Working_Preview object that existed before the run is no longer the attached preview.

**Validates: Requirements 13.8**

### Property 59: Downloading and reopening a verified copy shows the same mapping

For any verified Optimized_Copy, re-parsing its downloaded bytes yields the same measured UV mapping, triangle count and world position as the attached copy had before the download.

**Validates: Requirements 13.9**

### Property 60: Auto-match sets each part's per-axis density to the reference

For any tiled part's triangle geometry (world and UV coordinates), base-colour texture pixel size, and a chosen reference density, the UV scale Auto-match computes, once applied, makes that part's resulting per-axis texel density equal the reference density within floating-point tolerance; for an axis-aligned planar quad with UV extent `(eu, ev)` and world extent `(wu, wv)`, the computed per-axis metres-per-UV-unit equals `(wu/eu, wv/ev)` exactly (covering the 2 m x 1 m, UV 0-1 case as one instance).

**Validates: Requirements 14.2, 14.3, 14.6**

### Property 61: Auto-match is preview-only until Apply

For any part and any Auto-match result, pressing "Auto-match texture scale" without pressing Apply leaves the Optimized_Copy's bytes and Copy_Record unchanged; pressing Apply afterward saves exactly the UV scale Auto-match computed.

**Validates: Requirements 14.5**

### Property 62: Baked or atlas materials are never changed by Auto-match without an explicit override

For any material classified as baked or atlas-mapped (by the existing `bakedMappingReason` rule) and not marked "Edit anyway", Auto-match leaves its UVs unchanged and lists it among the skipped parts with that reason; a part lacking a usable base-colour texture, or whose texture size cannot be decoded, or blocked by Requirement 7's existing checks, is likewise skipped with a reason naming the cause, never silently.

**Validates: Requirements 14.8, 14.9, 14.11**

### Property 63: A manual Advanced edit after Auto-match always wins

For any part, any Auto-match result, and any subsequent manual change to scale, rotation, offset or repeat size in Advanced, the state held afterward equals the manual change's value (never reverted to Auto-match's value), and every readout (density, repeat size) recomputes from that manual value.

**Validates: Requirements 14.12**

### Property 64: Tangent rewrite matches the inverse-UV-matrix derivation, with handedness flipping under mirroring

For any finite invertible UV affine matrix and any unit tangent, bitangent sign and normal, the TANGENT value `applyUvEdit` writes equals `transformTangent`'s normalized result, and the handedness (`TANGENT.w`) flips sign if and only if the UV matrix's linear part is orientation-reversing (negative determinant).

**Validates: Requirements 15.1**

### Property 65: A pure offset or uniform positive UV scale never changes TANGENT

For any UV matrix that is a pure translation or a uniform positive scale (no rotation, no mirroring, equal positive scaleU/scaleV), and for any primitive with a TANGENT attribute, the written TANGENT values are byte-identical (within float rounding) to the original, and no tangent rewrite is listed in the Expected_Change_Manifest for that primitive.

**Validates: Requirements 15.2**

### Property 66: A primitive without TANGENT never gains one

For any primitive with no TANGENT attribute and any UV edit applied to it, the resulting primitive still has no TANGENT attribute.

**Validates: Requirements 15.3**

### Property 67: The tangent comparison accepts exactly the listed rewrites

For any set of listed tangent rewrites (primitive, matrix, tolerance) and any produced copy, the semantic comparison's tangent check reports preserved when every listed primitive's TANGENT equals the derived value within tolerance and every unlisted primitive's TANGENT is unchanged, and reports changed when any TANGENT difference falls outside what is listed.

**Validates: Requirements 15.4**

### Property 68: A non-plain-float TANGENT accessor always refuses the UV edit, naming its kind

For any TANGENT accessor classified as normalized-integer, sparse, Draco-compressed or Meshopt-compressed, and any UV edit requested on a primitive with that TANGENT, the edit is refused with a reason naming that accessor kind; a plain-float TANGENT accessor is never refused for this reason.

**Validates: Requirements 15.7**

### Property 69: The Edit tab always returns focus and selection to where it started

For any inspector tab selected before the editor opens (Issues, Materials or Textures) and for either way the session ends (Apply or Discard), after the session ends that same tab is reselected and the control that opened the editor receives focus.

**Validates: Requirements 16.6**

### Property 70: Edit-tab keyboard navigation matches the existing tabs

For any sequence of ArrowLeft, ArrowRight, Home and End key presses while the Edit tab is present among the inspector's tabs, the resulting selected tab and each tab's `aria-selected`/`tabindex` state follow the same rule already governing Issues, Materials and Textures, with the Edit tab treated as an ordinary member of that list.

**Validates: Requirements 16.9**

### Property 71: At most one Optimized_Copy ever exists

For any sequence of Create/Optimize/Apply/Discard/new-file-open operations, at every point in the sequence the controller holds zero or exactly one `OptimizedPreview`, never more.

**Validates: Requirements 17.1**

### Property 72: "Create optimized copy" on the Original never carries copy-only operations

For any prior Copy_Record (texture caps, mesh ratios, UV transforms, placement, compression) and any current strip options, pressing "Create optimized copy" while the Original is shown starts a run whose requested operations are a function of the current options and Budgets alone, containing none of the prior Copy_Record's operations.

**Validates: Requirements 17.2, 17.3**

### Property 73: The replace note appears exactly when a copy exists and the Original is shown

For any combination of (an Optimized_Copy exists or not) and (the Original is shown or the Copy is shown), the sentence "Replaces the current optimized copy." is shown if and only if a copy exists and the Original is shown.

**Validates: Requirements 17.4**

### Property 74: "Optimize" starts from the Copy and keeps its existing edits

For any Copy_Record and any additional strip options, pressing "Optimize" while the Copy is shown starts a run whose source bytes are the Copy's bytes, and whose requested operations never re-request an operation already reflected in the Copy_Record at the same or a less aggressive setting.

**Validates: Requirements 17.5, 17.6**

### Property 75: Apply from any Shown_Source updates the single Optimized_Copy

For any Shown_Source and any edit kind (geometry ratio, UV transform, pivot/move, or any combination), after Apply completes successfully there is exactly one Optimized_Copy, and it is the result of this run.

**Validates: Requirements 17.7**

### Property 76: The Working_Preview is never reachable as a version

For any sequence of editor enter/edit/Apply/Discard actions, the set of versions queryable from the controller (Original, Optimized_Copy) never includes a distinct, separately-addressable Working_Preview version once the session has ended.

**Validates: Requirements 17.8**

### Property 77: A successful run atomically replaces the Copy and every derived reading

For any successful, verified run, the Optimized_Copy's bytes, the shown variant, the measurements used for statistics, the Verdict and the download link are all derived from the same new result at every point after the run completes — none of them lags behind reading a stale, pre-run value.

**Validates: Requirements 17.9**

### Property 78: A failed run or Discard never changes the Copy_Record or the shown version

For any run that fails, fails verification, or is discarded, the Copy_Record, its associated bytes, and the shown version are identical before and after that run to what they were immediately before it started.

**Validates: Requirements 17.10**

### Property 79: A run from the Copy never re-simplifies an already-achieved ratio or re-sends an already-baked UV or an already-satisfied placement

For any Copy_Record and any run started from that Copy: (a) a mesh whose Copy_Record ratio equals the requested ratio is omitted from the run's simplify request; (b) a part with no in-session UV edit contributes no UV operation to the run; (c) an anchor the Copy's measured bounds already satisfy yields a placement offset within floating-point tolerance of zero.

**Validates: Requirements 17.11**

### Property 80: The Copy_Record exists exactly when the Copy does, and always describes it exactly

For any sequence of run-success, clear and replace events, the Copy_Record is present if and only if an Optimized_Copy is attached, and its contents equal the operations the most recent successful run actually performed, composed with the Copy_Record the run started from.

**Validates: Requirements 17.12**

## Error Handling (round 2 additions)

| Situation | Where caught | User-visible behavior |
|---|---|---|
| The editor is opened while no analysis has finished for the Shown_Source (a just-attached Copy) | `enter()`'s existing extraction/measurement path, now applied to `shownSource()` | Same as today's "Working_Preview cannot be created" path: the previous version stays shown, the reason is shown in the editor (12.8). |
| A UV edit and a triangle reduction target the same primitive | `applyUvEdit` after `collectSimplifyInput`/`applySimplification` (transform order, unchanged) | Both run; no refusal. If the resulting UVs cannot be verified against the Run_Baseline mapped through the matrix (Property 56), the Export_Gate blocks and the previous copy is kept — the same generic "copy failed verification" path, not a dedicated UV+reduce message. |
| Auto-match finds no other tiled part sharing the texture | `groupTargetDensity` | Falls back to `DEFAULT_TARGET_DENSITY_PX_M`; the readout names "default" as the source instead of a part. |
| Auto-match is pressed on a baked/atlas material without "Edit anyway" | `bakedMappingReason` (unchanged, reused) | That part is skipped and listed with the existing baked/atlas reason text; Auto-match proceeds for the remaining tiled parts. |
| Auto-match is pressed on a part with no base-colour texture or an undecodable texture size | new check in the Auto-match wiring, reusing `measureUvTarget`'s existing `size`-lookup-returns-null case | That part is skipped and listed with a reason naming the missing or undecodable texture. |
| A UV edit targets a primitive whose TANGENT accessor is quantized, sparse, Draco- or Meshopt-compressed | `uvEditRefusal` (extended to check TANGENT the same way it already checks TEXCOORD) | The whole UV edit for that primitive is refused before any preview or Apply; the message names TANGENT and the accessor kind. |
| A UV matrix is singular (non-invertible), so no tangent direction can be derived | `transformTangent` returning null | The UV edit itself is still refused earlier only if the matrix was already rejected by `uvEditProblem`'s finite-matrix check; a singular-but-finite matrix (determinant exactly 0, a degenerate scale) is already refused by the existing non-finite/degenerate transform checks in `uvEdit.ts` before reaching tangent rewriting, so this path is defensive, not user-reachable in the UI (the panel's own scale inputs cannot produce exactly 0 through normal interaction, but the pure function still fails closed rather than writing a garbage tangent). |
| Verification fails for a run started from the Optimized_Copy | `OptimizeSession`'s existing failure states, plus the new re-attach step in `optimizeWiring.ts`'s `session.subscribe` | The previously-shown Copy's preview is re-attached (not left showing the failed candidate); `copyRecord`/`copyRecordBytes` are left untouched. |
| A run from the Copy is requested with a mesh ratio equal to what the Copy_Record already has | the `perMesh` filtering step in `optimizeWiring.ts`'s run-input assembly | That mesh is simply omitted from the run's `simplify.perMesh`; no error, no message — it is treated as nothing to do for that mesh, consistent with the existing "no operation selected" handling for other no-op cases. |
| The user switches away from and back to the inspector's Edit tab while mid-drag on the triangle-share slider (narrow layout) | `edit`'s own session state, untouched by tab/mobile-tab switches | The slider's pending value and the live preview are unaffected; switching `#inspector` tabs or the mobile tab bar never calls `edit.discard()` or `edit.reset()`. |

## Testing Strategy (round 2 additions)

**Targeted tests while the work is in progress** (Requirement 13.15): each component above is implemented and its own unit/property tests run (`vitest --run` scoped to the changed file, e.g. `vitest --run src/optimize/compressedGeometry src/optimize/semantics`) before moving to the next component, rather than running the whole suite after every edit.

**Unit tests** (concrete examples, Requirements 12.8, 13.10, 13.11, 14.1, 14.6, 14.7, 14.10, 15.8, 16.1, 16.2, 16.5, 17.13):
- `enter()` with a forced parse failure on the Shown_Source keeps the previous version and shows the reason (12.8).
- A source-wide search confirms the string `UV_WITH_REDUCE` and the sentence "apply UV first, create the copy, then reduce triangles in a second run" are absent from `src/` and `docs/` (13.10).
- The four reproduction flows (a)-(d) of 13.11, each first as a reproduced-failing test against the pre-fix comparison/refusal, then passing once Components 13 and 17.11 land.
- `axisWorldPerUv` of a 2 m x 1 m axis-aligned quad with UV 0-1 in both directions reports `{ u: 2, v: 1 }` (14.6), written and run before `uvFacts.ts`'s call site is changed to use it (14.7).
- Auto-match's DOM: the button exists in the UV section; the existing scale/rotation/offset/repeat/lock controls are inside a `<details>` labelled "Advanced" (14.1, 14.10).
- A rotated-UV, normal-mapped fixture with TANGENT present and the same fixture with TANGENT absent (15.8).
- Opening the editor renders an "Edit" tab next to Issues/Materials/Textures and selects it; `#editor-dock` does not exist anywhere in the rendered DOM (16.1, 16.2).
- `#panel-edit` has `overflow: auto`, and its Apply/Discard footer has `position: sticky; bottom: 0` (16.5).
- The 17.13 ordering script: Original -> Create (A) -> edit+Apply (A') -> Optimize (A'') -> back to Original -> Create (B); B's operations match a reference copy made directly from the Original with the same strip options and nothing else; A'' is not A' with the simplify/texture-cap operations repeated.

**Property tests** (minimum 100 iterations each, tagged **Feature: editor-ux-fixes, Property N: \<text\>**) implement Properties 50-80, using `fast-check` with generators for: a `ShownModel` choice paired with buffers that differ enough to be measurably distinguishable (so Property 50/51 can detect a wrongly-sourced preview); synthetic `CopyRecord` values and strip-option deltas (Properties 54, 72, 74, 79, 80); affine UV matrices including singular, mirrored, rotated and pure-scale/offset cases, paired with synthetic simplified-primitive vertex sets (Property 56); synthetic tangent/bitangent-sign/normal triples under arbitrary invertible UV matrices (Properties 64, 65, 67); TANGENT accessor-kind fixtures (plain-float, normalized-integer, sparse, Draco, Meshopt) paired with UV edit requests (Property 68); triangle-mesh fixtures with controlled world/UV extents, including the axis-aligned-quad special case, texture sizes and reference densities (Property 60); baked/atlas and texture-less material fixtures (Property 62); key-press sequences over the four-tab inspector (Property 70); and sequences of Create/Optimize/Apply/Discard/open-new-file actions (Property 71, 76, 78).

**Interactive verification** (Requirement 13.13, extending the existing Requirement 10.6-10.9 verification), using the owner's reproduction file `loria-gas.glb` read from its original location (not copied into the repository) at 390 px (mobile) and 1280 px (desktop):
1. Drive every flow of Requirements 12-17: open the editor from the Original and from the Copy; a UV edit combined with simplification (manual and Budgets-automatic); Auto-match texture scale on a multi-part tiled material, including one baked/atlas part skipped and overridden with "Edit anyway"; a UV edit on a normal-mapped, tangent-bearing primitive, comparing the live preview's shading against the downloaded-and-reopened file's shading (Requirement 15.6 — real GPU render, listed as blocked if no GPU is available); the Edit tab opening, scrolling internally, closing and restoring focus/tab selection; the narrow-layout mobile tab flow (editor inside "Findings", Viewer one tap away); the full 17.13 ordering script repeated in the browser (17.14); download and reopen of the resulting copy at each step.
2. Produce the round's report as fixed / verified / blocked, per the existing format (Requirement 10.9), plus 13.12's explicit yes/no on each of the three owner-named causes and 13.14's "what remains unreproduced".

**Full suite and build, once, at the end** (Requirement 13.15): `npm run test -- --run` (or the project's equivalent `vitest --run`), `tsc --noEmit`, and `npm run build`, run once after all components above are implemented and their targeted tests pass, not after every individual change.

**Documentation** (Requirement 13.16): one CHANGELOG entry for 0.6.2 is added to `docs/CHANGELOG.md` at the end of the round, summarizing Requirements 12-17's fixes; it is not rewritten per subtask.
