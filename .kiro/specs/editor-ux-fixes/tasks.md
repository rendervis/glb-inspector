# Implementation Plan: Editor UX Fixes (0.6.1)

## Overview

This plan implements the ten owner items in the owner's order (menus, texture resolution, verdict, visible editor, contextual editing, selection and preview, UV, pivot, consistent data, responsive and verification). Shared foundations come first because later items depend on them:

- The tagged, throttled previewer (`previewTag.ts`, `simplifyPreview.ts`) comes before contextual editing and selection-driven targets.
- The pure UV module (`uvEdit.ts`), the anchor additions in `placement.ts` (`anchorPoint`, `anchorPlacement`) with the generalised `checkPlacement` in `verify.ts`, and the `ExpectedChanges` UV addition with its comparison semantics (`semantics.ts`) come before the UV and anchor wiring steps.

Language: TypeScript (existing codebase, vitest and fast-check). Existing safety, preservation and export gates (`canDownload`, semantic comparison, CSP, network-locked workers, hard limits) stay as they are.

Each group ends with a checkpoint that runs all unit tests, `tsc --noEmit` and `npm run build`, and runs the browser scripts updated in that group. Browser scripts (`scripts/verify-*.mjs`) are updated per item. The last task starts the app and runs every browser suite in every mode, then does an interactive check with screenshots, updates the docs and version, and makes the checkpoint copy. Nothing is pushed or deployed.

Shared hot spots (never edited by two tasks in the same wave): `src/main.ts`, `src/optimizeWiring.ts`, `src/ui/optimizeStrip.ts`, `src/ui/optimizeStripModel.ts`, `src/style.css`, `index.html`, `src/optimize/semantics.ts`, `src/optimize/transform/*`, `src/optimize/session.ts`, `src/ui/editDetail.ts`, `src/ui/editDetailModel.ts`, `src/ui/inspectorView.ts`, and the `scripts/verify-*.mjs` files.

## Tasks

- [x] 1. Pre-work checkpoint copy and dev version
  - Copy the workspace to `D:\work\rendervis\GLB-Inspector-checkpoints\v8.2b-pre-editor-ux` with `robocopy` excluding `node_modules`, `dist` and `verify-output` (for example `robocopy D:\work\rendervis\GLB-Inspector D:\work\rendervis\GLB-Inspector-checkpoints\v8.2b-pre-editor-ux /E /XD node_modules dist verify-output .git`). Robocopy exit codes 0 to 7 mean success.
  - Set the version to `0.6.1-dev` in `package.json` and `package-lock.json` (both the root `version` and `packages[""].version`).
  - Run `npm test` once to record the baseline.
  - Files: `package.json`, `package-lock.json`.
  - _Requirements: 10.10, 11.6_

- [x] 2. Shared foundations (previewer, UV math, anchor math, expected changes)
  - [x] 2.1 Tagged, throttled previewer
    - Create `src/optimize/previewTag.ts` with `PreviewTag { sessionId, targetKey, generation }`, a tag-match function and a shared leading+trailing throttle helper (`PREVIEW_THROTTLE_MS = 250`) that takes an injectable clock.
    - Rework `src/optimize/simplifyPreview.ts` (`createPreviewer`) to use the throttle instead of the 150 ms trailing debounce, send the tag with every request, echo and compare it on reply, discard mismatched replies, and on worker error keep the last good preview and call `onError`.
    - Keep the simplification itself in the worker; the main thread only applies the returned index buffer.
    - Files: `src/optimize/previewTag.ts` (new), `src/optimize/simplifyPreview.ts`, the preview worker protocol file it uses (`src/optimize/protocol.ts`, only if the tag must be added to the message type).
    - _Requirements: 6.5, 6.6, 6.7, 6.8, 6.9_

  - [ ]* 2.2 Write property test for the throttle
    - **Property 15: The preview throttle never goes silent for more than 250 ms and always fires once at rest**
    - Use a fake clock and generated slider-move timestamp sequences.
    - File: `src/optimize/previewTag.property.test.ts` (new).
    - **Validates: Requirements 6.5**

  - [ ]* 2.3 Write property tests for tagging and error handling
    - **Property 16: Every preview request is tagged, and stale replies never change anything**
    - **Property 17: A worker error never erases the last good preview**
    - File: `src/optimize/simplifyPreview.property.test.ts` (new).
    - **Validates: Requirements 6.7, 6.8, 6.9**

  - [x] 2.4 Pure UV module
    - Create `src/optimize/uvEdit.ts`: `UvTransform`, `IDENTITY_UV`, `applyUv` (scale, rotate about 0.5/0.5, offset), `isFiniteTransform`, `scaleForRepeatSize`, `texelDensityOf`, `lockedScale`, `bakedMappingReason`, and `checkMaterialSlots` (blocks on a different UV set per slot and on an existing `KHR_texture_transform`, naming the slots, sets and extension).
    - Reuse the overlap result from `src/analysis/surfaces.ts` and slot UV sets from `src/analysis/accessors.ts`; do not re-implement them.
    - File: `src/optimize/uvEdit.ts` (new).
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.6, 7.7, 7.9, 7.10, 7.11, 7.15_

  - [ ]* 2.5 Write property tests for UV math
    - **Property 18: Lock proportions preserves the scale ratio**
    - **Property 19: Repeat size and texel density round-trip through the UV scale**
    - File: `src/optimize/uvEdit.property.test.ts` (new).
    - **Validates: Requirements 7.2, 7.3, 7.4**

  - [ ]* 2.6 Write property tests for UV rules
    - **Property 21: All slots of an edited material stay aligned to the edited UV set, or the edit is blocked**
    - **Property 22: An existing KHR_texture_transform on an affected slot always blocks the edit**
    - **Property 24: The baked/atlas heuristic is decided correctly from UV shape, with out-of-range UVs always winning**
    - File: `src/optimize/uvRules.property.test.ts` (new).
    - **Validates: Requirements 7.6, 7.7, 7.9, 7.10, 7.11**

  - [x] 2.7 Anchor and placement foundation
    - In `src/optimize/placement.ts` add `Anchor` (`keep`, `floor`, `wall`, `ceiling`, `custom` with `[x, y, z]` relative to the bounds minimum corner), `anchorPoint(bounds, anchor)` (bottom centre, back-face centre, top centre, custom point; null for Keep or a non-finite Custom), `anchorPlacement(bounds, anchor, move, unitFactor)` returning the existing `{ factor, offset }` shape with `offset = move - factor * anchorPoint(bounds, anchor)` (for Keep: `unitOffset + move`; null when nothing is chosen, bounds are missing or approximate, or a value is not finite), and the pure `floorSuggestion(verdict, anchor)` (true only when the destination verdict has a failing `resting-on-floor` or `origin-at-base` rule and the anchor is neither Wall nor Ceiling).
    - Reuse `placeRoot`, `placedMatrix` and `applyPlacement` unchanged for the transform, and `ExpectedChanges.placement` for the manifest; add no pivot-specific transform and no counter-offset. Keep the legacy `placementFor` and `PlacementChoice` in place until group 14 migrates the callers, so `tsc` stays clean.
    - In `src/optimize/verify.ts` generalise `checkPlacement` to every anchor: for Floor, Wall, Ceiling and Custom, measure the copy's world bounds, compute `anchorPoint` on them and require it to equal the Move offset within `PLACEMENT_TOLERANCE_M` (1 cm); for Keep with Fix units and/or Move keep comparing the copy's bounds with the original bounds transformed by `{ factor, offset }`. Missing or approximate bounds block, as today.
    - Files: `src/optimize/placement.ts`, `src/optimize/verify.ts`.
    - _Requirements: 8.2, 8.3, 8.4, 8.5, 8.6, 8.8, 8.11, 8.12, 8.13, 8.14, 8.15, 8.19_

  - [ ]* 2.8 Write property tests for anchor math
    - **Property 29: Floor, Wall and Ceiling are the correct bounding-box point**
    - **Property 30: Custom anchor values are used when finite and refused when not**
    - **Property 32: Set pivot and Move object contribute independently to the offset**
    - **Property 33: The preview matches what Apply actually produces**
    - **Property 36: Fix units, then anchor, then Move, computed from the post-unit-fix bounds**
    - File: `src/optimize/anchor.property.test.ts` (new).
    - **Validates: Requirements 8.2, 8.3, 8.4, 8.5, 8.6, 8.8, 8.9, 8.14**

  - [ ]* 2.9 Write property tests for anchor rules
    - **Property 35: Floor is never preselected, and the floor suggestion appears only when the active destination requires it and no incompatible anchor is chosen**
    - **Property 38: Animation or skin conflicts, and approximate bounds, disable the anchoring controls together**
    - File: `src/optimize/anchorRules.property.test.ts` (new).
    - **Validates: Requirements 8.11, 8.12, 8.13, 8.16, 8.17**

  - [x] 2.10 ExpectedChanges UV addition and comparison semantics
    - In `src/optimize/semantics.ts` add `ExpectedUvEdit`, the `uv` field, and update `NO_CHANGES`. Do not add a pivot type: anchoring and Move are described by the existing `placement` entry.
    - Add a UV pass to `compareSemantics`: each listed primitive must equal `applyUv(matrix, original)` within `toleranceUv`; every other primitive that referenced the original accessor must be exactly unchanged; any unlisted UV change fails closed. The existing placement comparison already accepts exactly `expected.placement`.
    - Keep `canDownload` in `src/optimize/compare.ts` blocking on any failed check, including the new UV check and the generalised placement check from 2.7.
    - Files: `src/optimize/semantics.ts`, `src/optimize/compare.ts`.
    - _Requirements: 7.13, 8.18, 11.2, 11.3_

  - [ ]* 2.11 Write property tests for the expected-change comparison and export gate
    - **Property 47: The Export_Gate blocks exactly when a check fails, including the new UV and anchoring checks**
    - **Property 48: The semantic comparison accepts exactly the listed UV and placement changes, and nothing else**
    - Reuse the mutation style of the existing `compareSemantics` fixtures.
    - File: `src/optimize/semantics.uvPivot.property.test.ts` (new).
    - **Validates: Requirements 11.2, 11.3**

- [x] 3. Checkpoint - foundations
  - Run `npm test`, `npx tsc --noEmit` and `npm run build`. Ensure all tests pass, ask the user if questions arise.

- [x] 4. Menus (owner item 1)
  - [x] 4.1 Menu placement helper
    - Create `src/ui/menuPosition.ts` with `placeMenu(trigger, panel, viewport, margin)` returning `{ left, top, maxHeight }`.
    - File: `src/ui/menuPosition.ts` (new).
    - _Requirements: 1.4, 1.5_

  - [x] 4.2 Menu colours and states
    - In `src/style.css` give `.menu__item`, its description line, hover, focus-visible and `[aria-current="true"]` explicit text/background pairs with at least 4.5:1 contrast; make `.menu__panel` `position: fixed` with `overflow-y: auto` and `max-height` driven by inline values.
    - File: `src/style.css`.
    - _Requirements: 1.1, 1.2, 1.3, 1.5_

  - [x] 4.3 Menu wiring
    - In `src/main.ts` compute the placement with `placeMenu` on open and on resize, set `aria-current="true"` on the currently open sample, and make sure Escape and click-outside close the open menu. Adjust menu markup in `index.html` only if needed.
    - Files: `src/main.ts`, `index.html`.
    - _Requirements: 1.3, 1.4, 1.6_

  - [ ]* 4.4 Write property test for menu placement
    - **Property 1: Menu panel stays inside the viewport**
    - File: `src/ui/menuPosition.property.test.ts` (new).
    - **Validates: Requirements 1.4, 1.5**

  - [ ]* 4.5 Write property test for the current-item mark
    - **Property 2: The current sample is always marked current**
    - File: `src/ui/menu.property.test.ts` (new).
    - **Validates: Requirements 1.3**

  - [ ]* 4.6 Write unit tests for menu contrast and closing
    - Compute contrast ratios for the normal, hover, focus and selected pairs from the real CSS variables; test Escape and click-outside for both menus.
    - File: `src/ui/menuA11y.test.ts` (new).
    - _Requirements: 1.1, 1.2, 1.6_

  - [x] 4.7 Update browser script for menus
    - In `scripts/verify-browser.mjs` open Samples and Export at 320x480, 390x700 and 1920x1080, assert the panel rect lies inside the viewport, the current sample has `aria-current`, and Escape and outside click close it.
    - File: `scripts/verify-browser.mjs`.
    - _Requirements: 1.4, 1.6, 10.6_

- [x] 5. Checkpoint - menus
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-browser.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 6. Texture resolution in Advanced (owner item 2)
  - [x] 6.1 Floor options, clamp and planner guard
    - Add `floorOptions(largestSide)` and `clampFloor(stored, largestSide)` to `src/optimize/stripOptions.ts`.
    - Add a defensive clamp of `floor` to the Budgets largest side in `src/optimize/runPlan.ts` (`planRun`) without changing behaviour for valid input; per-texture overrides still apply first.
    - Files: `src/optimize/stripOptions.ts`, `src/optimize/runPlan.ts`.
    - _Requirements: 2.4, 2.5, 2.6, 2.7_

  - [x] 6.2 Strip model and strip UI
    - Show the Budgets texture limit and destination as a read-only line with the existing Edit budgets button in the main column. Move `#opt-budget-floor` (same id) into Advanced with the explanatory sentence, offer only `floorOptions`, show the one-sentence "changed from X to Y" note, and disable it while a run is in progress.
    - Files: `src/ui/optimizeStripModel.ts`, `src/ui/optimizeStrip.ts`.
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.8_

  - [x] 6.3 Wiring
    - In `src/optimizeWiring.ts` call `clampFloor` whenever Budgets or the stored value changes and before building `RunInputs.floor`, and persist the clamped value.
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 2.5, 2.6_

  - [ ]* 6.4 Write property tests for floor options and clamp
    - **Property 3: Floor options never exceed the Budgets limit**
    - **Property 4: A stored floor above the limit is always corrected downward, visibly**
    - File: `src/optimize/stripOptions.property.test.ts` (new).
    - **Validates: Requirements 2.4, 2.5, 2.6**

  - [ ]* 6.5 Write property tests for the planner
    - **Property 5: The contradictory pair never reaches the planner**
    - **Property 6: Per-texture overrides still win over the floor**
    - File: `src/optimize/runPlan.property.test.ts` (new).
    - **Validates: Requirements 2.6, 2.7**

  - [ ]* 6.6 Write unit tests for the strip
    - Budgets line is read-only, `#opt-budget-floor` is inside Advanced with its sentence, and it is disabled while a run is in progress.
    - File: `src/ui/optimizeStrip.floor.test.ts` (new).
    - _Requirements: 2.1, 2.2, 2.3, 2.8_

  - [x] 6.7 Update browser script for texture resolution
    - In `scripts/verify-optimize.mjs` lower the Budgets limit below a stored floor, assert the note and the offered options, and assert the control is disabled during a run.
    - File: `scripts/verify-optimize.mjs`.
    - _Requirements: 2.2, 2.4, 2.5, 2.8, 10.6_

- [x] 7. Checkpoint - texture resolution
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-optimize.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 8. Destination result with reasons (owner item 3)
  - [x] 8.1 Result module
    - Create `src/profiles/verdictResult.ts` (`ResultLabel`, `VerdictReason`, `DestinationResult`, `resultLabelFor`, `reasonsFor`). The result takes a `shownVersion` label as input. Replace `verdictNote` in `src/profiles/verdictFor.ts` with a one-sentence `scopeNote` that keeps the source link and date and drops the "platform makes the final decision" text. Keep the stable `VerdictStatus` identifiers.
    - Files: `src/profiles/verdictResult.ts` (new), `src/profiles/verdictFor.ts`.
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.7, 3.10_

  - [x] 8.2 Reports
    - Make `src/report.ts` and `src/reportHtml.ts` render the label, reasons and scope note from `DestinationResult`; the JSON report keeps the existing status identifier next to the new label.
    - Files: `src/report.ts`, `src/reportHtml.ts`.
    - _Requirements: 3.7, 3.9_

  - [x] 8.3 Issues panel
    - In `src/ui/inspectorView.ts` render the destination result line, the reasons (each reason that has a target is a control that selects and frames it through `src/ui/issueActions.ts`), the shown-version label and the scope note. Add minimal verdict styles to `src/style.css`.
    - Files: `src/ui/inspectorView.ts`, `src/style.css`.
    - _Requirements: 3.1, 3.5, 3.6, 3.7, 3.8_

  - [ ]* 8.4 Write property tests for the result
    - **Property 7: The result label is a total, consistent function of rule outcomes**
    - **Property 8: Reasons match the label exactly**
    - File: `src/profiles/verdictResult.property.test.ts` (new).
    - **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.10**

  - [ ]* 8.5 Write property test for report parity
    - **Property 9: All three report surfaces agree**
    - File: `src/reportParity.property.test.ts` (new).
    - **Validates: Requirements 3.9**

  - [ ]* 8.6 Write unit tests for the result UI
    - The old disclaimer is absent from the panel and both reports; the source link and date are present; reason controls select and frame.
    - File: `src/ui/verdictUi.test.ts` (new).
    - _Requirements: 3.6, 3.7_

  - [x] 8.7 Update browser script for the three states
    - In `scripts/verify-e2e.mjs` load fixtures that produce each of the three labels (use `public/samples/defects-demo.glb` and the clean samples; add a fixture to `scripts/fixtures.mjs` if one state has none) and assert label, reasons and absence of the old disclaimer.
    - File: `scripts/verify-e2e.mjs`, `scripts/fixtures.mjs`.
    - _Requirements: 3.1, 3.5, 3.7, 10.6_

- [x] 9. Checkpoint - destination result
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-e2e.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 10. Visible editor, contextual editing, selection-driven target (owner items 4, 5, 6)
  - [x] 10.1 Editor session model
    - In `src/ui/editDetailModel.ts` add `EditorSection`, `editorSectionFor(mode)`, `PendingEdits`, `EditSession` (`byTarget` map; `PendingEdits.uv` is typed with a minimal `UvEditState` stub that task 12.6 completes), `pendingCount`, target resolution from the selection (editable part, whole model when nothing is selected, keep previous target with a reason when not editable, whole model only on confirm), and the button label constants ("Reduce triangles", "Adjust UV mapping", "Set pivot", "Move object", "Apply", "Discard"). Keep `EDIT_PREVIEW_LABEL`, `EDIT_DOWNLOAD_WHY`, `EDIT_NEEDS_3D`.
    - File: `src/ui/editDetailModel.ts`.
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 6.1, 6.2, 6.3, 6.4_

  - [ ]* 10.2 Write property tests for sections and pending edits
    - **Property 10: The editor's offered controls are a total function of the view mode**
    - **Property 11: Switching view mode never drops unapplied changes**
    - File: `src/ui/editDetailModel.property.test.ts` (new).
    - **Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.6**

  - [ ]* 10.3 Write property tests for target selection
    - **Property 13: Selection sets the target without an extra click, except when it can't**
    - **Property 14: Selection changes never discard other targets' pending edits**
    - File: `src/ui/editTarget.property.test.ts` (new).
    - **Validates: Requirements 6.1, 6.3, 6.4**

  - [x] 10.4 Dock container and styles
    - Add `#editor-panel` as a sibling of `#viewer-pane` inside a `.viewer-with-editor` grid wrapper in `index.html`, with the panel as an explicit grid column (viewer at least 480 px wide at 1280x720) and Apply/Discard in a non-scrolling footer. Add the matching rules to `src/style.css`.
    - Files: `index.html`, `src/style.css`.
    - _Requirements: 4.1, 4.2, 4.3, 4.5_

  - [x] 10.5 Editor panel rendering
    - In `src/ui/editDetail.ts` render into `#editor-panel` the section given by `editorSectionFor(viewMode)`: slider ("Reduce triangles"), the UV placeholder section label, the Material-mode "Adjust UV mapping" button that switches to the UV view and keeps the session open, and the Normals sentence "No normal repair exists in this version." with no buttons. Show the target name, "whole model" text when nothing is selected, the pending count, the reason for a non-editable selection with a confirm button, and any preview error. Keep the native range input, radio targets, buttons and polite live region.
    - File: `src/ui/editDetail.ts`.
    - _Requirements: 4.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 6.2, 6.3, 6.9_

  - [x] 10.6 Strip cleanup
    - Remove the embedded edit panel from `#optimize-strip` and rename the generic "Edit detail" button to a start-Edit button that does not use that label.
    - Files: `src/ui/optimizeStripModel.ts`, `src/ui/optimizeStrip.ts`.
    - _Requirements: 4.1, 5.5_

  - [x] 10.7 Selection, preview and Apply wiring
    - In `src/optimizeWiring.ts` make `selectedPart()` drive the target reactively (the "Selected part" radio only reflects it), create an `EditSession` id per session, tag every preview request, discard stale replies, keep the last good preview on error, fold `EditSession.byTarget` into one `TransformOptions` and one verified run on Apply (geometry now; UV and pivot extend it later), keep Download disabled with `EDIT_DOWNLOAD_WHY` during a session, and keep every existing limit (triangle limit, deadlines, memory budget).
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 4.7, 5.6, 5.7, 6.1, 6.4, 6.5, 6.7, 6.8, 6.9, 11.5_

  - [x] 10.8 View-mode and focus wiring
    - In `src/main.ts` re-render the editor on `setMode()`, keep the "Edit preview, not verified" label on the viewer during a session, store the opener and return focus to it on Apply and Discard, and keep the "Inspect normals" issue action as a view switch only.
    - File: `src/main.ts`.
    - _Requirements: 4.4, 4.5, 5.4, 5.6, 5.8_

  - [ ]* 10.9 Write unit tests for the editor panel
    - `#editor-panel` is a sibling of `#viewer-pane` and not inside `#optimize-strip`; focus returns on Apply and Discard; Download disabled with `EDIT_DOWNLOAD_WHY`; the string "Edit detail" never appears; no edit control in Normals; no selection means whole model with text; UV checker shows the checker through the edited `TEXCOORD_0`.
    - File: `src/ui/editorPanel.test.ts` (new).
    - _Requirements: 4.1, 4.3, 4.4, 4.7, 5.4, 5.5, 5.8, 6.2_

  - [ ]* 10.10 Write property test for original preservation
    - **Property 46: The original bytes are never mutated by any edit**
    - File: `src/optimize/originalPreserved.property.test.ts` (new).
    - **Validates: Requirements 11.1**

  - [x] 10.11 Update browser script for the editor
    - In `scripts/verify-e2e.mjs` start Edit mode at 1280x720 and assert the viewer canvas is at least 480x320, and that the slider, Apply and Discard are inside the window without scrolling; select an object and assert the target changes without a radio click; switch all four view modes and assert the controls and the kept pending count; drag the slider continuously and assert that previews arrive at least every 250 ms.
    - File: `scripts/verify-e2e.mjs`.
    - _Requirements: 4.1, 4.2, 4.3, 5.1, 5.2, 5.3, 5.4, 6.1, 6.5, 10.6_

- [x] 11. Checkpoint - editor
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-e2e.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 12. UV mapping (owner item 7)
  - [x] 12.1 UV accessor-kind check
    - In `src/optimize/uvEdit.ts` add `UvAccessorKind` (`'plain-float' | 'normalized-integer' | 'sparse' | 'draco' | 'meshopt'`) and `uvAccessorKind(accessor, primitive)`, a read-only classification of the Edit_Target's `TEXCOORD_n` accessor (normalized-integer component type = quantized, sparse accessor, or a primitive fed by Draco or Meshopt).
    - Add a check, called alongside `checkMaterialSlots` before any preview or Apply, that refuses the UV_Edit with a reason naming the kind ("quantized", "sparse", "Draco-compressed" or "Meshopt-compressed") whenever the kind is not `'plain-float'`.
    - This is classification only. A Draco or Meshopt input file is already decoded to plain accessors on open by `src/decompress/*`, so it is not refused for that reason once open.
    - File: `src/optimize/uvEdit.ts`.
    - _Requirements: 7.17, 7.18_

  - [x] 12.2 UV transform step
    - In `src/optimize/transform/types.ts` add `UvEditOp` and `uvEdits` to the transform options. In `src/optimize/transform/apply.ts` add `splitSharedUvAccessor` (copy-on-write; other primitives stay bit-identical) and `applyUvEdit` (writes baked `TEXCOORD_n` data, never adds `KHR_texture_transform`, refuses non-finite values, and refuses any accessor that `uvAccessorKind` does not classify as `'plain-float'`, leaving the document unchanged).
    - In `src/optimize/transform/index.ts` insert the UV step in this order: resize/encode textures, simplify, UV edit, cleanup, placement/anchor, compression. The UV edit always runs on uncompressed `TEXCOORD` data and before the compression step encodes it.
    - Files: `src/optimize/transform/types.ts`, `src/optimize/transform/apply.ts`, `src/optimize/transform/index.ts`.
    - _Requirements: 7.5, 7.6, 7.8, 7.15, 7.17, 7.18_

  - [x] 12.3 Expected UV manifest
    - Create `src/optimize/uvExpected.ts` (modelled on `compressionExpected.ts`) that builds `ExpectedUvEdit` entries (original indices, set, matrix, tolerance, `splitAccessor`) from the transform report, and merge it in `src/optimize/session.ts` so the verification receives it.
    - Files: `src/optimize/uvExpected.ts` (new), `src/optimize/session.ts`.
    - _Requirements: 7.13, 11.3_

  - [ ]* 12.4 Write property tests for the UV transform step
    - **Property 20: The UV bake changes exactly the targeted UVs, exactly as the transform specifies**
    - **Property 23: Splitting a shared UV accessor never changes any other primitive's UVs**
    - File: `src/optimize/transform/uv.property.test.ts` (new).
    - **Validates: Requirements 7.5, 7.8**

  - [x] 12.5 UV preview
    - Create `src/optimize/uvPreview.ts` that reuses `previewTag.ts` and the throttle, runs the UV math in the existing preview worker, and touches only the three.js-side buffer of the working preview (never the exported document). Extend the worker message handling in `src/optimize/simplifyWorker.ts` if needed.
    - Files: `src/optimize/uvPreview.ts` (new), `src/optimize/simplifyWorker.ts`.
    - _Requirements: 5.8, 6.5, 6.7, 6.8, 7.12_

  - [x] 12.6 UV session state
    - In `src/ui/editDetailModel.ts` add `UvEditState` (current transform, session-start snapshot, lock proportions on by default, repeat size fields, "Edit anyway" flag, block reason including the accessor-kind refusal), the refusal of non-finite input that keeps the previous value, and reset to the session-start snapshot.
    - File: `src/ui/editDetailModel.ts`.
    - _Requirements: 7.1, 7.2, 7.10, 7.12, 7.15, 7.16, 7.17_

  - [x] 12.7 UV panel
    - In `src/ui/editDetail.ts` render "Adjust UV mapping": scale U and V, rotation, offset U and V, Lock proportions, Repeat_Size in metres, current Texel_Density and Repeat_Size (updated while values change), baked/atlas flag with "Edit anyway", block reasons (slots and sets, existing `KHR_texture_transform`, quantized, sparse, Draco-compressed or Meshopt-compressed accessor), the shared-accessor message, and Reset.
    - File: `src/ui/editDetail.ts`.
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.7, 7.8, 7.9, 7.10, 7.11, 7.16, 7.17_

  - [x] 12.8 UV wiring
    - In `src/optimizeWiring.ts` read texel density and slot facts from the shown version, run `checkMaterialSlots` and the accessor-kind check before any preview or Apply, drive `uvPreview` with the session tag, fold `UvEditState` into `uvEdits` of the single Apply run, and never modify the document before Apply.
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 5.7, 7.3, 7.5, 7.6, 7.7, 7.9, 7.12, 7.13, 7.17, 11.5_

  - [ ]* 12.9 Write property tests for UV session behaviour
    - **Property 25: No UV change happens without Apply**
    - **Property 27: Non-finite UV input is always refused, never applied**
    - **Property 28: Reset always returns to the session-start mapping**
    - File: `src/ui/uvSession.property.test.ts` (new).
    - **Validates: Requirements 7.12, 7.15, 7.16**

  - [ ]* 12.10 Write property test for the export round trip
    - **Property 26: Exported UVs match the applied transform, and reopening shows it**
    - Run the real pipeline on a tiled fixture, check `TEXCOORD` within tolerance, and re-inspect the output for the new texel density.
    - File: `src/optimize/uvRoundTrip.test.ts` (new).
    - **Validates: Requirements 7.13, 7.14**

  - [x] 12.11 Update browser script for UV
    - In `scripts/verify-optimize.mjs` enter UV checker, change scale, rotation and offset, check that the checker pattern changes, Apply, download the copy, reopen it in the app, and assert the edited mapping and new Texel_Density; assert a baked fixture disables the controls until "Edit anyway", that a shared-accessor fixture shows the split message, and that a quantized-UV fixture is refused with a reason naming "quantized".
    - File: `scripts/verify-optimize.mjs`, `scripts/fixtures.mjs`.
    - _Requirements: 5.8, 7.8, 7.10, 7.13, 7.14, 7.17, 10.6_

  - [ ]* 12.12 Write property test for the accessor-kind refusal
    - **Property 40: Quantized, sparse or compressed TEXCOORD accessors always refuse UV_Edit, naming the kind**
    - Generate accessors of every `UvAccessorKind`; for `'normalized-integer'`, `'sparse'`, `'draco'` and `'meshopt'` assert the refusal names that kind and `applyUvEdit` leaves the document unchanged; for `'plain-float'` assert no refusal for this reason.
    - File: `src/optimize/uvAccessorKind.property.test.ts` (new).
    - **Validates: Requirements 7.17**

- [x] 13. Checkpoint - UV
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-optimize.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 14. Anchor-based pivot and position (owner item 8)
  - [x] 14.1 Anchor choice in the plan and options
    - No new apply step: the anchor result `{ factor, offset }` from `anchorPlacement` goes to the existing `applyPlacement` in `src/optimize/transform/index.ts`, which already runs after cleanup and before compression (order: resize/encode, simplify, UV, cleanup, placement/anchor, compression). Keep `placementProblem` running first.
    - In `src/optimize/placement.ts` replace `PlacementChoice` with `{ anchor: Anchor; move: [number, number, number]; unitFactor: number | null }` and remove `placementFor`, `floorAndCentre` and `PLACEMENT_FLOOR_TEXT`. In `src/optimize/runPlan.ts` change the `placement` input to the same shape and set `steps.placement` only when `anchorPlacement` would return a result (anchor other than keep, non-zero move, or a unit factor).
    - Default stays `{ anchor: { kind: 'keep' }, move: [0, 0, 0], unitFactor: null }` for every destination, so no run moves a root unless the user chose something.
    - Known intermediate state: removing `placementFor` and changing `PlacementChoice` and the `runPlan.ts` placement input breaks `tsc` in `src/optimizeWiring.ts`, `src/ui/optimizeStrip*.ts`, `src/optimize/placementRun.test.ts` and `src/ui/placementStrip.test.ts` (tsconfig includes tests) until tasks 14.7, 14.8 and 14.9 are done. This is allowed only up to checkpoint 15; do not run `tsc` as a gate in between.
    - Files: `src/optimize/placement.ts`, `src/optimize/runPlan.ts`, `src/optimize/transform/index.ts` (only if the step condition needs it).
    - _Requirements: 8.7, 8.10, 8.11, 8.14, 8.15_

  - [x] 14.2 Placement manifest from the anchor
    - In `src/optimize/session.ts` compute the placement from the ORIGINAL's measured bounds with `anchorPlacement` (Fix units, then anchor, then Move as one call) and fill `ExpectedChanges.placement` (`{ factor, offset, roots }`) exactly as for the old floor/units path. Pass the chosen `Anchor` and Move values in the run record so the generalised `checkPlacement` in `src/optimize/verify.ts` can check every anchor. Do not add a separate pivot manifest type.
    - File: `src/optimize/session.ts`.
    - _Requirements: 8.14, 8.18, 8.19, 11.3_

  - [ ]* 14.3 Write property tests for the anchor step
    - **Property 34: Anchoring and position never change outside an explicit run**
    - **Property 37: Anchoring and Move touch only the default scene's root node transforms**
    - **Property 39: Applied anchoring is verifiable from world-space bounds, for every anchor**
    - Run the real pipeline for Keep (with Fix units and/or Move), Floor, Wall, Ceiling and Custom; check the anchor point of the copy's measured bounds equals the Move offset within 1 cm, that `ExpectedChanges.placement` records the exact `{ factor, offset }`, and that the Export_Gate blocks a tampered copy.
    - File: `src/optimize/transform/anchor.property.test.ts` (new).
    - **Validates: Requirements 8.10, 8.15, 8.18, 8.19**

  - [x] 14.4 Pivot session state
    - In `src/ui/editDetailModel.ts` add anchor and move state (anchor, Custom X/Y/Z, Move X/Y/Z, refusal of non-finite Custom or Move input that keeps the previous value, default Keep original, the position change in metres to show before Apply: `offset` for Keep, `move - anchorPoint` for an anchor).
    - File: `src/ui/editDetailModel.ts`.
    - _Requirements: 8.1, 8.5, 8.6, 8.7, 8.8, 8.9, 8.11_

  - [x] 14.5 Pivot panel
    - In `src/ui/editDetail.ts` render "Set pivot" (Keep original default, Floor, Wall, Ceiling, Custom X/Y/Z relative to the bounds minimum corner) with the one-sentence pivot explanation, and a separate "Move object" control with its own X, Y and Z fields in metres. Show the position change in metres before Apply. Disable both controls with the `placementRefusal` reason, and disable every anchor and Move with a reason when bounds are approximate or missing. Changes take effect only through Apply, then Create optimized copy.
    - File: `src/ui/editDetail.ts`.
    - _Requirements: 8.1, 8.5, 8.6, 8.8, 8.9, 8.16, 8.17_

  - [x] 14.6 Anchor preview with origin marker
    - Create `src/optimize/anchorPreview.ts` that applies the same `{ factor, offset }` to the working preview's root objects by the `placeRoot` arithmetic on their local matrices (no reload, no re-parse), using the shared `PreviewTag` throttle, and restores the roots to the transforms they had at session start on Discard. Create `src/viewport/originMarker.ts` that draws origin axes next to the existing grid while an anchor or Move is pending.
    - Files: `src/optimize/anchorPreview.ts` (new), `src/viewport/originMarker.ts` (new).
    - _Requirements: 8.9, 6.7, 6.8_

  - [x] 14.7 Strip: remove the floor checkbox, neutral floor suggestion
    - In `src/ui/optimizeStripModel.ts` and `src/ui/optimizeStrip.ts` remove `#opt-place-floor` ("Place on floor and centre"), `floorAndCentre` and the `placement-floor` focus target. Keep the "Fix units" control (`#opt-place-units`) unchanged. Use `floorSuggestion(verdict, anchor)` from `src/optimize/placement.ts` (task 2.7): it is true only when the destination has a failing `resting-on-floor` or `origin-at-base` rule for the Shown_Version and the chosen anchor is neither Wall nor Ceiling. Then show one neutral hint ("The model's lowest point is not at Y = 0. The Floor anchor puts its bottom centre at the origin.") that only offers Floor and never applies it. Remove the Advanced line "This model is not on the floor" for every other case.
    - Files: `src/ui/optimizeStripModel.ts`, `src/ui/optimizeStrip.ts`.
    - _Requirements: 8.11, 8.12, 8.13, 8.14_

  - [x] 14.8 Pivot wiring
    - In `src/optimizeWiring.ts` replace `withPlacement` and the `placementFor` use with the new `PlacementChoice`; fold anchor, Move and Fix units into the single Apply run in the order Fix units, anchor, Move; gate both controls on `placementRefusal` and exact bounds; drive `anchorPreview` and the origin marker with the session tag and restore on Discard; show the floor suggestion only through `floorSuggestion`; keep refusals and every existing limit. `npx tsc --noEmit` is clean again once this task and tasks 14.7 and 14.9 are done (checkpoint 15 is the first place it is checked).
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 5.7, 8.7, 8.9, 8.10, 8.12, 8.13, 8.14, 8.16, 8.17, 8.18, 11.5_

  - [x] 14.9 Migrate the existing placement unit tests to the Floor anchor
    - In `src/optimize/placementRun.test.ts` replace every `{ floorAndCentre: true, unitFactor }` input with `{ anchor: { kind: 'floor' }, move: [0, 0, 0], unitFactor }` (and `floorAndCentre: false` with `{ kind: 'keep' }`) and keep each assertion (bottom centre within 1 cm of the origin, preservation, gate result).
    - In `src/ui/placementStrip.test.ts` replace the `#opt-place-floor` checkbox cases: assert it no longer exists, assert the Fix units select still sends the new choice shape, and assert `options.placement` changes the options key.
    - Files: `src/optimize/placementRun.test.ts`, `src/ui/placementStrip.test.ts`.
    - _Requirements: 8.14_

  - [ ]* 14.10 Write property test for no anchoring without Apply
    - **Property 31: Anchoring changes only take effect for a non-"keep" anchor after Apply**
    - File: `src/ui/pivotSession.property.test.ts` (new).
    - **Validates: Requirements 8.7**

  - [ ]* 14.11 Write property test for Apply folding
    - **Property 12: Apply commits exactly the session's pending edits, once**
    - Cover geometry, UV and anchor/move edits together.
    - File: `src/optimizeWiring.apply.property.test.ts` (new).
    - **Validates: Requirements 5.7**

  - [ ]* 14.12 Write property test for hard limits
    - **Property 49: Existing hard limits apply unchanged to UV and anchoring operations**
    - File: `src/optimize/limits.uvPivot.property.test.ts` (new).
    - **Validates: Requirements 11.5**

  - [ ]* 14.13 Write unit tests for the transform step order
    - Assert the run order resize/encode, simplify, UV edit, cleanup, placement/anchor, compression; with a UV edit and compression both chosen, the UV data is written before encoding; with an anchor and compression both chosen, the compressed copy stores the already placed root transforms.
    - File: `src/optimize/transform/order.test.ts` (new).
    - _Requirements: 7.18, 8.14_

  - [x] 14.14 Update browser script for the pivot
    - In `scripts/verify-optimize.mjs` exercise Set pivot (Floor, Wall, Ceiling, Custom) and Move object separately and together, check the shown position change and the origin marker before Apply, Discard restores, Apply then Create optimized copy, download, reopen and measure that the anchor point is at the origin plus the Move offset within 1 cm, and check the disabled states on an animated fixture and on approximate bounds. Assert Keep original is the default and `#opt-place-floor` is absent.
    - File: `scripts/verify-optimize.mjs`, `scripts/fixtures.mjs`.
    - _Requirements: 8.1, 8.8, 8.9, 8.11, 8.14, 8.16, 8.17, 8.19, 10.6_

  - [x] 14.15 Migrate the browser placement checks (verify-e2e section 5f)
    - In `scripts/verify-e2e.mjs` section 5f ("placement fixes (floor, centre, units)") replace every click on `#opt-place-floor` with choosing the Floor anchor in "Set pivot" and applying it, keep the "Fix units" checks and the same outcome assertions (bottom centre within 1 cm of the origin, dimensions in metres), and assert the old checkbox is gone.
    - File: `scripts/verify-e2e.mjs`.
    - _Requirements: 8.14, 10.6_

- [x] 15. Checkpoint - pivot
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-optimize.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 16. Data that matches the shown version and the selection (owner item 9)
  - [x] 16.1 Shown-version context
    - In `src/inspectionContext.ts` add `'preview'` to `ShownModel`, `SHOWN_VERSION_LABEL`, and a branch that sources the context from the open session's working-preview measurement; when it cannot be measured return the "not measured for the preview" state and never fall back to another version.
    - File: `src/inspectionContext.ts`.
    - _Requirements: 9.1, 9.2, 9.7_

  - [x] 16.2 Object info selector
    - Create `src/objectInfo.ts` with `objectInfoFor(model, measurements, target)` using the indices in `src/sceneIndex.ts`: triangles, materials, textures, UV sets, dimensions and issues that target the object, or `{ notInVersion: true }`.
    - File: `src/objectInfo.ts` (new).
    - _Requirements: 9.4, 9.8_

  - [x] 16.3 Inspector view
    - In `src/ui/inspectorView.ts` show the version label, a "Selected object" section next to a separately labelled "Whole file" section, the "not measured for the preview" text, "This object is not in this version.", and the destination result computed for the shown version with its label (Requirement 3.8). Selection cleared removes only the object section.
    - File: `src/ui/inspectorView.ts`.
    - _Requirements: 3.8, 9.1, 9.2, 9.4, 9.5, 9.6, 9.7, 9.8_

  - [x] 16.4 Preview measurement wiring
    - In `src/optimizeWiring.ts` measure the working preview with the existing analysis worker (debounced, tagged, stale results discarded), publish it to the inspector context, and re-publish on Apply and Discard.
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 9.2, 9.3, 9.7, 9.8_

  - [x] 16.5 Main wiring
    - In `src/main.ts` extend `shownContext()` with the preview measurement, and re-render the inspector on selection change and on every version change.
    - File: `src/main.ts`.
    - _Requirements: 9.2, 9.3, 9.4, 9.6, 9.8_

  - [ ]* 16.6 Write property tests for the shown version
    - **Property 41: Displayed numbers always come from the Shown_Version, never another version**
    - **Property 44: An unmeasurable preview never borrows another version's numbers**
    - File: `src/shownVersion.property.test.ts` (new).
    - **Validates: Requirements 9.2, 9.3, 9.7**

  - [ ]* 16.7 Write property tests for object info
    - **Property 42: Object_Info always restricts to the selected object's subtree**
    - **Property 43: Whole_File_Totals never depends on the selection**
    - **Property 45: Object_Info follows the Shown_Version or says the object is absent**
    - File: `src/objectInfo.property.test.ts` (new).
    - **Validates: Requirements 9.4, 9.5, 9.6, 9.8**

  - [ ]* 16.8 Write unit tests for labels and timing
    - `SHOWN_VERSION_LABEL` renders the three exact strings; a ~200,000-triangle fixture updates the inspector data within 1 s on a version switch.
    - File: `src/inspectionContext.test.ts` (new or extend the existing file).
    - _Requirements: 9.1, 9.3_

  - [x] 16.9 Update browser script for consistent data
    - In `scripts/verify-browser.mjs` enter Edit mode, move the slider and assert the inspector label reads "Work-in-progress preview" with preview numbers; select an object and assert Object_Info next to Whole file; clear the selection; Apply and Discard and assert the label and numbers follow.
    - File: `scripts/verify-browser.mjs`.
    - _Requirements: 9.1, 9.2, 9.4, 9.5, 9.6, 9.8, 10.6_

- [x] 17. Checkpoint - consistent data
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-browser.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 18. Responsive layout (owner item 10)
  - [x] 18.1 Breakpoint and grid areas
    - In `src/style.css` replace the 1180 px and 899 px tiers with one Narrow_Layout breakpoint (`max-width: 1024px`): tabs at 1024 px and narrower, three columns wider than 1024 px with the viewer at least 480 px wide, and the editor panel placed under the viewer inside the Viewer tab. Make the Reduce file size actions reachable from a tab. Check that menus, viewport actions, axis gizmo and selection label do not overlap at 390, 768, 1024 and 1280 px.
    - File: `src/style.css`.
    - _Requirements: 10.1, 10.2, 10.3, 10.4_

  - [x] 18.2 Tab structure
    - In `index.html` add the tab panels and `data-mtab` entries needed so the Viewer tab holds the viewer, the editor panel and the Edit/Reduce actions.
    - File: `index.html`.
    - _Requirements: 10.1, 10.2_

  - [x] 18.3 Tab logic
    - In `src/main.ts` switch to the Viewer tab when Edit mode starts and keep Apply and Discard reachable within that tab.
    - File: `src/main.ts`.
    - _Requirements: 10.1, 10.2_

  - [x] 18.4 Layout tests
    - Update `src/layoutCss.test.ts` to the single 1024 px breakpoint and the new grid areas, and add fixed-width assertions (390, 768, 1024, 1280) for the controls named in Requirement 10.4.
    - File: `src/layoutCss.test.ts`.
    - _Requirements: 10.3, 10.4, 10.5_

  - [x] 18.5 Update browser scripts for widths
    - In `scripts/verify-browser.mjs` and `scripts/browserHarness.mjs` run the flow at 390, 768, 1024 and 1280 px, assert no three-column layout at 1024 px or below, a viewer of at least 480 px above it, no overlapping bounding boxes for the listed controls, and Edit mode controls reachable within one tab without page scroll.
    - Files: `scripts/verify-browser.mjs`, `scripts/browserHarness.mjs`.
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.6_

- [x] 19. Checkpoint - responsive layout
  - Run `npm test`, `npx tsc --noEmit`, `npm run build`, and the updated `scripts/verify-browser.mjs`. Ensure all tests pass, ask the user if questions arise.

- [x] 20. Final verification, documentation, checkpoint copy and report
  - [x] 20.1 Run all browser suites in every mode
    - Build once (`npm run build`). Start the servers as background processes (`npm run preview` for the built app and `npm run dev` for the dev server; do not run them in the foreground). Check each script's header for its mode arguments, then run `scripts/verify-browser.mjs`, `scripts/verify-e2e.mjs` and `scripts/verify-optimize.mjs` in these modes: `preview`, `preview nocsp`, `dev`. Run `scripts/verify-real-model.mjs` with `GLB_REAL_MODEL=D:\work\rendervis\real-models\SheenChair.glb` in the same modes it supports.
    - Record pass/fail per script and mode. Stop the servers afterwards.
    - Files: none edited unless a script needs a fix (`scripts/verify-*.mjs`).
    - _Requirements: 10.6, 10.7, 10.8_

  - [x] 20.2 Interactive check with screenshots
    - Start `npm run preview` as a background process, and drive the running app in a real browser (a GPU-accelerated one if available; headless or software WebGL is allowed only if recorded as such) separately from the 20.1 scripts, at 390, 768, 1024 and 1280 px (plus 1440 x 900 and 1024 x 600 for editor visibility). Capture screenshots into `verify-output`, then open and review every screenshot. Cover: both menus (readable, inside the viewport, at a short narrow viewport); Edit mode with the model and the slider visible together; continuous slider dragging with live preview and a selection change mid-drag; Apply and Discard; a UV edit persisted after download and reopen; the pivot options (Keep, Floor, Wall, Ceiling, Custom, and Move object) with a pivot/position change persisted after download and reopen; selection-driven inspector data (target change, Object_Info next to Whole file, version label); the lowest-resolution control in Advanced with a Budgets change; the three result states.
    - Profile the preview path while dragging (long-task observer or performance panel) to confirm no main-thread task over 50 ms (Requirement 6.6), and time a version switch on a model of about 200,000 triangles against the 1 s budget (Requirement 9.3). Stop the server afterwards.
    - Note per check whether it was confirmed by screenshot or interaction in the running app, or by automated test only. A check confirmed only by an automated test or script MUST NOT be reported as visually verified. Anything that cannot be done (for example real GPU rendering if only software WebGL is available) is listed as blocked with the reason.
    - _Requirements: 10.4, 10.6, 10.7, 10.8_

  - [x] 20.3 Fix defects found and re-run
    - For each defect from 20.1 and 20.2, fix it in the owning module with a regression test, then re-run the affected scripts and screenshots until they pass or the item is recorded as blocked.
    - _Requirements: 10.6, 11.6_

  - [x] 20.4 Version and documentation
    - Set the version to `0.6.1` in `package.json` and `package-lock.json`. Add a 0.6.1 entry to `docs/CHANGELOG.md` listing the ten fixes. Update the README "What was verified" section with the results of 20.1 and 20.2, using only the true method for each check (no visual claim from automated tests). Run `src/docs.test.ts` to confirm docs and version agree.
    - Files: `package.json`, `package-lock.json`, `docs/CHANGELOG.md`, `README.md`.
    - _Requirements: 10.7, 10.8_

  - [x] 20.5 Final gates and checkpoint copy
    - Run `npm test`, `npx tsc --noEmit` and `npm run build`; all must pass. Then copy the workspace to `D:\work\rendervis\GLB-Inspector-checkpoints\v8.3-editor-ux-fixes` with `robocopy` excluding `node_modules`, `dist` and `verify-output`. Do not push and do not deploy.
    - _Requirements: 10.10, 11.6_

  - [x] 20.6 Final report
    - Write a concise report with three parts: fixed (the ten items), verified (how each check was done: screenshot or interaction in the running app, or automated test only), and blocked (what could not be verified and why).
    - _Requirements: 10.7, 10.8, 10.9_

### Correction round 2 (0.6.2): Requirements 12 to 17

Tasks 21 to 30 continue the numbering. Tasks 1 to 20 are done and unchanged. Order: reproduce first (21), version model and edit source (22, 23), UV with simplify (24), tangents (25), Auto-match (26), Edit tab layout (27), strip labels and replace note (28), browser scripts (29), and one final task (30). While working, run only targeted tests (`npx vitest run <file>`). The full unit suite, `tsc --noEmit` and `npm run build` run once, on the final code, in task 30. No documentation is edited before task 30.4.

- [x] 21. Reproduce first (failing tests before any fix)
  - [x] 21.1 Reproduction tests for the four UV flows (a) to (d)
    - Write one test per flow against the current, unpatched code: (a) UV edit starting from the Original; (b) create an optimized copy, then a UV edit on one part, then Apply; (c) UV edit together with the automatic simplification set in Budgets; (d) a UV edit applied in one run, then a simplification in a later run. Each test drives the real session, transform and semantic comparison on a small tiled fixture (build it with `scripts/glbBuilder.mjs` helpers or the existing test fixtures) and asserts: the run starts from the Shown_Source, the run is verified, and the output keeps both the UV matrix and the simplified geometry.
    - Run the file now and record which flows fail and why. The record states, for each owner-named cause (preview built from `s.buffer`; UV transform left out of the simplified-geometry comparison; explicit refusal in `semantics.ts` and `editDetail.ts`), whether it was a cause (Requirement 13.12). Failing tests are expected here; they must pass after tasks 23.3, 24.1 and 24.2.
    - This test is required, not optional.
    - File: `src/optimize/uvFlows.repro.test.ts` (new).
    - _Requirements: 13.11, 13.12_

  - [x] 21.2 Reproduction test for the version-rule sequence
    - Script the order of 17.13: Original, create copy (options O1), edit and Apply a UV edit, "Optimize", back to the Original, create the copy again. Assert that the second "Create" contains none of the edits of the first copy (compare with a reference copy made directly from the Original with O1 only), that "Optimize" starts from the copy's bytes, and that no operation is applied twice (texture caps, simplify ratio, UV matrix, placement offset 0 m).
    - Run it now and record the failures. It must pass after task 23.3. This test is required, not optional.
    - File: `src/optimize/copyRecord.sequence.test.ts` (new).
    - _Requirements: 17.3, 17.6, 17.11, 17.13_

- [x] 22. Version model and copy record (R17 data, R12 source)
  - [x] 22.1 Copy_Record module and Shown_Source helper
    - Create `src/optimize/copyRecord.ts` (pure, import-light): `CopyRecord`, `EMPTY_COPY_RECORD`, `recordFromRun(previous, runInputs, report)` (composes the record the run started from with what the `TransformReport` says the run did), and `runRequestFrom(options, record)` that removes what the copy already contains: a mesh whose ratio equals the record's ratio is omitted from `perMesh`, a part without an in-session UV edit contributes no UV operation, placement is computed from the copy's bounds.
    - In `src/controller.ts` add a `shownSource()` helper: the Optimized_Copy's buffer when the copy is shown, otherwise `state.buffer`. It adds no new byte-holding slot.
    - Files: `src/optimize/copyRecord.ts` (new), `src/controller.ts`.
    - _Requirements: 12.1, 12.2, 17.1, 17.11, 17.12_

  - [ ]* 22.2 Write property tests for the copy record
    - **Property 72: "Create optimized copy" on the Original never carries copy-only operations**
    - **Property 74: "Optimize" starts from the Copy and keeps its existing edits**
    - **Property 79: A run from the Copy never re-simplifies an already-achieved ratio or re-sends an already-baked UV or an already-satisfied placement**
    - **Property 80: The Copy_Record exists exactly when the Copy does, and always describes it exactly**
    - File: `src/optimize/copyRecord.property.test.ts` (new).
    - **Validates: Requirements 17.2, 17.3, 17.5, 17.6, 17.11, 17.12**

- [x] 23. Editor starts from the shown version; wiring of the single copy (R12, R17 wiring)
  - [x] 23.1 Editor reads the Shown_Source
    - In `src/ui/editDetail.ts` add `EditModeDeps.shownSource(): { buffer: ArrayBuffer; variant: PreviewVariant }`. `enter()` extracts and attaches the Working_Preview from `shown.buffer` instead of `s.buffer`. All controls open at identity relative to the Shown_Source (share 100 %, UV identity, pivot Keep original, move 0). Discard restores the version that was shown before (`restorePrevious`) and leaves the copy byte-identical; failure to create the preview keeps the previous version and shows the reason in the editor. Camera, selection and view mode stay untouched.
    - In `src/ui/editDetailModel.ts` make `start` for a part with no in-session UV edit the identity when the copy is shown.
    - Files: `src/ui/editDetail.ts`, `src/ui/editDetailModel.ts`.
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.6, 12.7, 12.8_

  - [ ]* 23.2 Write property tests for the editor source
    - **Property 50: The Working_Preview always starts from the Shown_Source**
    - **Property 51: Editor controls open at the Shown_Source's own identity**
    - **Property 52: Discard restores the version and leaves the Copy untouched**
    - **Property 53: Camera, selection and view mode survive an editor session**
    - File: `src/ui/editSource.property.test.ts` (new).
    - **Validates: Requirements 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7**

  - [x] 23.3 Wiring: Shown_Source for runs, UV facts and the copy record
    - In `src/optimizeWiring.ts` supply `shownSource` to the editor; key `uvContext()`, `prepare()` and `uvCache` on the Shown_Source buffer so UV facts, texture rows, Texel_Density, estimate and world bounds describe it (12.5). Split `options` (the strip's choices) from a new `copyRecord`/`copyRecordBytes` (what the attached copy contains); `deps.applied()` and `deps.uv.applied()` read `copyRecord`.
    - "Create optimized copy" starts from the Original; "Optimize" and the editor's Apply start from the Shown_Source and use it as Run_Baseline, sending only the changes relative to it through `runRequestFrom`. On a verified run set `copyRecord` with `recordFromRun` in the same `session.subscribe` step that attaches the copy and sets the variant; on a failed or blocked run re-attach the previous good copy and leave `copyRecord` unchanged. Reset `copyRecord` in `onDiscard` and when a new file starts loading, not in the editor's own teardown. Pass the copy's measured bounds to `anchorPlacement` when a run starts from the copy. Keep every existing limit.
    - Run `src/optimize/copyRecord.sequence.test.ts` and flows (a) and (b) of `src/optimize/uvFlows.repro.test.ts`; (a), (b) and the sequence test must now pass.
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 12.5, 13.1, 13.2, 13.8, 17.3, 17.6, 17.7, 17.9, 17.10, 17.11, 17.12, 17.15_

  - [ ]* 23.4 Write property tests for the version rules
    - **Property 54: Apply sends only this session's changes, relative to the Shown_Source**
    - **Property 71: At most one Optimized_Copy ever exists**
    - **Property 75: Apply from any Shown_Source updates the single Optimized_Copy**
    - **Property 76: The Working_Preview is never reachable as a version**
    - **Property 77: A successful run atomically replaces the Copy and every derived reading**
    - **Property 78: A failed run or Discard never changes the Copy_Record or the shown version**
    - File: `src/optimize/versionRules.property.test.ts` (new).
    - **Validates: Requirements 13.1, 13.2, 17.1, 17.7, 17.8, 17.9, 17.10**

- [x] 24. UV and simplify compose (R13)
  - [x] 24.1 Verify a UV edit on a simplified primitive
    - In `src/optimize/semantics.ts` route UV edits on any geometry-changed primitive (simplified or compressed) through `compareCompressedPrimitive` with the listed matrix as `uvMaps` (no `!simplified` exclusion); set `strictUv` to the UV edits whose key is not in `expected.geometry`; delete the "cannot be verified" `problems.push` line in `compareUvEdits`. Keep every tolerance and every check as it is.
    - In `src/optimize/uvExpected.ts` make the manifest entry describe the UV edit in the coordinates of the simplified primitive. Touch `src/optimize/transform/*` only if a repro test still fails after the comparison fix.
    - Files: `src/optimize/semantics.ts`, `src/optimize/uvExpected.ts`.
    - _Requirements: 13.4, 13.5, 13.6, 13.7_

  - [x] 24.2 Remove the UV_WITH_REDUCE refusal and turn the repro tests green
    - In `src/ui/editDetail.ts` delete the early return in `apply()` and the exported `UV_WITH_REDUCE`; remove the string from every UI message and test in `src/`. Run `src/optimize/uvFlows.repro.test.ts`: all four flows (a) to (d) must pass. Update any existing test that expected the refusal.
    - File: `src/ui/editDetail.ts`.
    - _Requirements: 13.3, 13.10, 13.11_

  - [ ]* 24.3 Write property tests for the comparison
    - **Property 56: UV-on-simplified verifies by mapping the Run_Baseline UV through the listed matrix**
    - **Property 57: An unlisted difference always blocks the gate and keeps the previous copy**
    - File: `src/optimize/semantics.uvSimplify.property.test.ts` (new).
    - **Validates: Requirements 13.4, 13.5**

  - [ ]* 24.4 Write property tests for Apply and the round trip
    - **Property 55: A UV edit and a triangle reduction on the same part always both run**
    - **Property 58: A verified run always attaches the copy and clears the Working_Preview**
    - **Property 59: Downloading and reopening a verified copy shows the same mapping**
    - File: `src/optimize/applyRoundTrip.property.test.ts` (new).
    - **Validates: Requirements 13.3, 13.8, 13.9**

- [x] 25. Tangents on UV edit (R15)
  - [x] 25.1 Tangent math and TANGENT accessor refusal
    - In `src/optimize/uvEdit.ts` add `transformTangent(m, tangent, bitangentSign, normal, w)` using `invertMatrix` (new tangent from the inverse linear part, normalised, `w` flips when the determinant is negative). Reuse `uvAccessorKind` for the TANGENT accessor.
    - File: `src/optimize/uvEdit.ts`.
    - _Requirements: 15.1, 15.7_

  - [x] 25.2 Rewrite TANGENT in the transform
    - In `src/optimize/transform/apply.ts` make `applyUvEdit` rewrite an existing TANGENT with `transformTangent`, keep the original array byte-identical when every result is within 1e-7 of the input (pure offset, uniform positive scale), never add a TANGENT when absent, and return `tangentRewritten`. In `uvEditRefusal` refuse a quantized, sparse, Draco or Meshopt TANGENT accessor with a reason naming TANGENT and the kind. Add `tangentRewritten` to `TransformReport` in `src/optimize/transform/types.ts`.
    - Files: `src/optimize/transform/apply.ts`, `src/optimize/transform/types.ts`.
    - _Requirements: 15.1, 15.2, 15.3, 15.7_

  - [x] 25.3 Same TANGENT rule in the Working_Preview
    - In `src/optimize/uvPreview.ts` apply `transformTangent` to the three.js-side TANGENT buffer exactly as the exported file does, and leave a primitive without TANGENT to the viewer's derivative frame. Extend `src/optimize/simplifyWorker.ts` messages only if needed.
    - Files: `src/optimize/uvPreview.ts`, `src/optimize/simplifyWorker.ts`.
    - _Requirements: 15.3, 15.5_

  - [x] 25.4 Tangent manifest and comparison
    - In `src/optimize/semantics.ts` add `ExpectedTangentRewrite`, `ExpectedChanges.tangents` (default `[]` in `NO_CHANGES`), `compareTangentRewrites` as its own `tangents` check, and a `tangentSkip` carve-out in the attribute comparison. In `src/optimize/uvExpected.ts` add `withTangentRewrites`. In `src/optimize/session.ts` merge the tangent manifest next to the UV manifest. Any unlisted TANGENT change blocks the copy.
    - Files: `src/optimize/semantics.ts`, `src/optimize/uvExpected.ts`, `src/optimize/session.ts`.
    - _Requirements: 15.4_

  - [x] 25.5 Rotated-UV tests with a normal map
    - Add tests with a rotated UV set and a normal-mapped material for both cases, "TANGENT present" (values rewritten, listed in the manifest, comparison passes) and "TANGENT absent" (still absent, comparison passes), plus a mirrored map flipping `w` and a pure offset leaving TANGENT byte-identical. Required, not optional.
    - File: `src/optimize/uvTangent.test.ts` (new).
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.8_

  - [ ]* 25.6 Write property tests for tangents
    - **Property 64: Tangent rewrite matches the inverse-UV-matrix derivation, with handedness flipping under mirroring**
    - **Property 65: A pure offset or uniform positive UV scale never changes TANGENT**
    - **Property 66: A primitive without TANGENT never gains one**
    - **Property 67: The tangent comparison accepts exactly the listed rewrites**
    - **Property 68: A non-plain-float TANGENT accessor always refuses the UV edit, naming its kind**
    - File: `src/optimize/tangent.property.test.ts` (new).
    - **Validates: Requirements 15.1, 15.2, 15.3, 15.4, 15.7**

- [x] 26. Auto-match texture scale (R14)
  - [x] 26.1 Test the 2 x 1 m check first
    - Write the test for 14.6 before any Texture_Match code: a quad of 2 m by 1 m with UVs 0 to 1 in both directions has `axisWorldPerUv` of `{ u: 2, v: 1 }` and a Repeat_Size of 2 m by 1 m (the isotropic value would be sqrt(2) on both axes). Add an anisotropic and a rotated-quad case. The test fails until 26.2 exists. Required, not optional.
    - File: `src/optimize/texelMatch.test.ts` (new).
    - _Requirements: 14.6, 14.7_

  - [x] 26.2 Pure per-axis density and match functions
    - Create `src/optimize/texelMatch.ts`: `triangleUvJacobian`, `axisWorldPerUv`, `DEFAULT_TARGET_DENSITY_PX_M`, `targetDensityFor` (median of the other tiled parts that share the texture, otherwise the default, with the source part named), and `scaleForTargetDensity`. Run `src/optimize/texelMatch.test.ts` until it passes. Nothing else calls these yet.
    - File: `src/optimize/texelMatch.ts` (new).
    - _Requirements: 14.2, 14.3, 14.6_

  - [x] 26.3 Use per-axis density in the UV facts
    - In `src/optimize/uvFacts.ts` fill `UvTargetFacts.worldPerUv` from `axisWorldPerUv` (the field keeps its shape), include node scales, and report skip reasons: baked mapping (Edit anyway excepted), no base-colour texture, texture size not decodable, material blocked by Requirement 7.
    - File: `src/optimize/uvFacts.ts`.
    - _Requirements: 14.2, 14.8, 14.9, 14.11_

  - [ ]* 26.4 Write property tests for Auto-match math and skips
    - **Property 60: Auto-match sets each part's per-axis density to the reference**
    - **Property 62: Baked or atlas materials are never changed by Auto-match without an explicit override**
    - File: `src/optimize/texelMatch.property.test.ts` (new).
    - **Validates: Requirements 14.2, 14.3, 14.6, 14.8, 14.9, 14.11**

  - [x] 26.5 UV panel: button, Advanced fold and readouts
    - In `src/ui/uvPanel.ts` add the "Auto-match texture scale" button above the manual grid, wrap the scale, rotation, offset, Lock proportions and Repeat_Size controls in an "Advanced" `<details>`, and show the reference density, source part, target Repeat_Size, resulting scale per changed part and the skipped list with reasons. In `src/ui/editDetailModel.ts` hold the match result as pending state only and keep a manual Advanced change over the matched value.
    - Files: `src/ui/uvPanel.ts`, `src/ui/editDetailModel.ts`.
    - _Requirements: 14.1, 14.4, 14.8, 14.10, 14.12_

  - [x] 26.6 Editor action
    - In `src/ui/editDetail.ts` add `EditModeDeps.uvAutoMatch(mesh)` handling: one click computes the scales, sends them through the existing `uvEdit` dispatch so the Working_Preview shows the result at once, and saves into the copy only on Apply.
    - File: `src/ui/editDetail.ts`.
    - _Requirements: 14.1, 14.3, 14.5, 14.12_

  - [x] 26.7 Auto-match wiring
    - In `src/optimizeWiring.ts` implement `uvAutoMatch`: group the tiled parts that share a texture through the existing texture usage, call `axisWorldPerUv`, `targetDensityFor` and `scaleForTargetDensity` on the Shown_Source facts, and return the changed and skipped parts.
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 14.2, 14.3, 14.4, 14.5, 14.11_

  - [ ]* 26.8 Write property tests for Auto-match behaviour
    - **Property 61: Auto-match is preview-only until Apply**
    - **Property 63: A manual Advanced edit after Auto-match always wins**
    - File: `src/ui/autoMatch.property.test.ts` (new).
    - **Validates: Requirements 14.5, 14.12**

- [x] 27. Edit tab in the inspector (R16)
  - [x] 27.1 Inspector Edit tab
    - In `src/ui/inspectorView.ts` extend `Tab` with `'edit'` and add `setEditTab(open, content)` and `previousTab`. Opening appends the "Edit" tab and `#panel-edit` (`role="tab"`, `role="tabpanel"`, `aria-selected`) and selects it; closing removes both, reselects `previousTab` and returns focus to the opener. Keyboard behaviour (arrows, Home, End) comes from the shared tab list.
    - File: `src/ui/inspectorView.ts`.
    - _Requirements: 16.1, 16.6, 16.9_

  - [x] 27.2 Remove the dock from markup, styles and layout test
    - Remove `#editor-dock` from `index.html`. In `src/style.css` delete the dock rules, `data-dock-open`, the 1405 px four-column rule and the short-window dock rules; keep `.editor-panel__footer` as the sticky footer and make `#panel-edit` scroll inside the tab panel. Update `src/layoutCss.test.ts` to assert no dock, the Edit tab, and the layout at 390, 768, 1024 and 1280 px.
    - Files: `index.html`, `src/style.css`, `src/layoutCss.test.ts`.
    - _Requirements: 16.2, 16.3, 16.4, 16.5, 16.7, 16.10_

  - [x] 27.3 Editor panel mounts in the Edit tab
    - In `src/ui/editDetail.ts` render the editor dock content into the root handed over by the caller (`#panel-edit`), expose the opener through `EditModeDeps.opener`, keep Apply and Discard in the sticky footer, and leave the session state independent of which inspector or mobile tab is selected.
    - File: `src/ui/editDetail.ts`.
    - _Requirements: 16.1, 16.5, 16.6, 16.8_

  - [x] 27.4 Edit tab wiring and mobile tab
    - In `src/optimizeWiring.ts` replace `syncDock()` with `syncEditTab()` that calls `setEditTab` when `edit.isOpen()` changes. In `src/main.ts` switch the mobile tab bar to Findings (`data-mobile-tab="inspector"`) when the editor opens and keep the Viewer one tab away without touching the session.
    - Files: `src/optimizeWiring.ts`, `src/main.ts`.
    - _Requirements: 16.1, 16.3, 16.6, 16.7, 16.8_

  - [ ]* 27.5 Write property tests for the Edit tab
    - **Property 69: The Edit tab always returns focus and selection to where it started**
    - **Property 70: Edit-tab keyboard navigation matches the existing tabs**
    - File: `src/ui/editTab.property.test.ts` (new).
    - **Validates: Requirements 16.6, 16.9**

- [x] 28. Strip labels and replace note (R17 UI)
  - [x] 28.1 Button label and replace note in the strip
    - In `src/ui/optimizeStripModel.ts` make the optimization button label a function of the shown variant: "Create optimized copy" while the Original is shown, "Optimize" while the copy is shown. Add the sentence "Replaces the current optimized copy." when the Original is shown and a copy exists. Render both in `src/ui/optimizeStrip.ts`. Update existing tests that use `CREATE_LABEL`.
    - Files: `src/ui/optimizeStripModel.ts`, `src/ui/optimizeStrip.ts`.
    - _Requirements: 17.2, 17.4, 17.5_

  - [x] 28.2 Pass the variant and copy state to the strip
    - In `src/optimizeWiring.ts` give the strip model the shown variant and whether a copy exists, and refresh it in the same step as a verified run, Discard and the variant toggle.
    - File: `src/optimizeWiring.ts`.
    - _Requirements: 17.2, 17.4, 17.5, 17.9_

  - [ ]* 28.3 Write tests for labels and the note
    - **Property 73: The replace note appears exactly when a copy exists and the Original is shown**
    - Add a unit test for both button labels.
    - File: `src/ui/optimizeStrip.version.test.ts` (new).
    - **Validates: Requirements 17.2, 17.4, 17.5**

- [x] 29. Browser scripts for round 2
  - [x] 29.1 Edit tab instead of the dock
    - In `scripts/verify-e2e.mjs` replace the dock assertions with Edit tab assertions at 1280x720: the tab appears and is selected, the viewer canvas size and the page height are the same with the editor open and closed, Apply and Discard stay visible while the controls scroll, Apply and Discard remove the tab, restore the earlier tab and return focus. In `scripts/verify-browser.mjs` check at 390 px that opening the editor selects Findings and the Edit tab, and the Viewer is one tab away with the session kept. Remove every `#editor-dock` reference.
    - Files: `scripts/verify-e2e.mjs`, `scripts/verify-browser.mjs`.
    - _Requirements: 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.8_

  - [x] 29.2 UV flows (a) to (d) with download and reopen
    - In `scripts/verify-optimize.mjs` drive the four UV flows in the browser; each downloads the copy and reopens it in the app, asserting the same UV mapping, triangle count and position. Add a fixture with a tiled quad and a simplifiable part to `scripts/fixtures.mjs`. Add Auto-match: one click changes the Working_Preview, the copy changes only after Apply.
    - Files: `scripts/verify-optimize.mjs`, `scripts/fixtures.mjs`.
    - _Requirements: 13.8, 13.9, 13.11, 14.5_

  - [x] 29.3 Version-rule sequence and normal-map render
    - In `scripts/verify-optimize.mjs` repeat the order of 17.13 in the browser (create, Apply a UV edit, "Optimize", back to the Original, create again), reading the button label and the replace note at each step. Add a rotated-UV normal-mapped fixture to `scripts/fixtures.mjs` and compare the Working_Preview with the reopened download at the same camera, light and size (mean difference at most 2 out of 255 per channel).
    - Files: `scripts/verify-optimize.mjs`, `scripts/fixtures.mjs`.
    - _Requirements: 15.6, 17.2, 17.4, 17.5, 17.13_

- [x] 30. Final verification, gates, documentation, checkpoint copy and report
  - [x] 30.1 Interactive verification with screenshots
    - Start `npm run preview` as a background process and drive the running app in a real browser at 1280 px (desktop) and 390 px (mobile). Read `C:\Users\rendervis\Downloads\loria-gas-catalog-import (5)\loria-gas-assets\import\models\loria-gas.glb` in place (check size 9,809,072 bytes and SHA-256 starting 51F6961C410F); never copy it into the repository, and write only screenshots and downloaded copies under `verify-output`. Cover every flow of Requirements 12 to 17 including download and reopen: the editor opening from the Original and from the copy, Discard, Apply with UV and simplify together, the four UV flows (a) to (d), Auto-match, a rotated UV on a normal-mapped model, the Edit tab (viewer size, page height, sticky Apply and Discard, mobile Findings tab), and the version-rule sequence of 17.13 (report for 17.14). Capture screenshots, open and review each one, and note per check whether it was confirmed by interaction in the running app or by automated test only. List anything that could not be done, with the reason (for example software WebGL only). Stop the server afterwards.
    - _Requirements: 13.13, 17.14_

  - [x] 30.2 Fix defects found and re-run
    - For each defect from 30.1, fix it in the owning module with a regression test and run only the targeted tests and the affected screenshot step. Record each defect as fixed, or as blocked with the reason.
    - _Requirements: 13.14, 13.15_

  - [x] 30.3 Full gates once, on the final code
    - Run `npm test`, `npx tsc --noEmit` and `npm run build` once. Then start `npm run preview` and `npm run dev` as background processes and run `scripts/verify-browser.mjs`, `scripts/verify-e2e.mjs` and `scripts/verify-optimize.mjs` in the modes `preview`, `preview nocsp` and `dev` (check each script header for its arguments), and `scripts/verify-real-model.mjs` in the modes it supports with `GLB_REAL_MODEL` set to the `loria-gas.glb` path above. Each suite runs once per mode; record pass or fail per script and mode. Stop the servers afterwards. Fixes found here go back through 30.2 before the gates are repeated.
    - _Requirements: 13.13, 13.15_

  - [x] 30.4 Version, documentation and checkpoint copy
    - Set the version to `0.6.2` in `package.json` and `package-lock.json` (root `version` and `packages[""].version`). Add one 0.6.2 entry to `docs/CHANGELOG.md`. Update the README "What was verified" section with the results of 30.1 and 30.3, using the true method for each check. Remove any remaining advice to "apply UV first, create the copy, then reduce in a second run" from README and `docs/`. Run `src/docs.test.ts` to confirm docs and version agree. Then copy the workspace to `D:\work\rendervis\GLB-Inspector-checkpoints\v8.4-editor-round2` with `robocopy` excluding `node_modules`, `dist`, `verify-output` and `.git`. Do not push and do not deploy.
    - Files: `package.json`, `package-lock.json`, `docs/CHANGELOG.md`, `README.md`.
    - _Requirements: 13.10, 13.16, 17.15_

  - [x] 30.5 Final report
    - Write a concise report with three parts: defects fixed (with the cause attribution of 13.12), what was actually tested and how (browser interaction, or automated test only), and what was not reproduced or is blocked.
    - _Requirements: 13.12, 13.14, 17.14_

## Notes

- Tasks marked with `*` are optional (tests) and can be skipped for a faster MVP. Core implementation tasks are never optional.
- Property tests use `fast-check` with at least 100 iterations and the tag "Feature: editor-ux-fixes, Property N: <text>".
- Foundations are first: the tagged previewer (2.1) before selection and contextual editing (10), and the UV and pivot math plus the `ExpectedChanges` additions (2.4, 2.7, 2.10) before the UV and anchor wiring (12.2, 14.1).
- Design decisions applied: split shared UV accessors, block on an existing `KHR_texture_transform`, anchor-based pivot written as one scale factor and one offset on the default scene's root nodes by the existing placement step (no counter-offset, no pivot-specific manifest), and refusal of quantized, sparse or compressed `TEXCOORD` accessors.
- The transform order in a run is resize/encode textures, simplify, UV edit, cleanup, placement/anchor, compression.
- Existing safety, preservation and export gates stay unchanged; Properties 46, 47, 48 and 49 guard them.
- Waves keep tasks that touch the same hot-spot file apart, so only tasks on different files share a wave.
- Browser scripts are updated in the group that changes the behaviour; they are run at each checkpoint and again in full in task 20.
- Requirement 10.10 applies to every task: no push, no deploy.
- Round 2 (tasks 21 to 30): the reproduction tests 21.1, 21.2, 25.5 and 26.1 are required, not optional. Property tests for Properties 50 to 80 are optional sub-tasks next to their code. Only targeted tests run during the work; the full suite, `tsc` and build run once in 30.3, and documentation changes only in 30.4.
- Round 2 waves: groups run in the order 21 to 30. Within a group, no hot-spot file (`src/main.ts`, `src/optimizeWiring.ts`, `src/ui/editDetail.ts`, `src/optimize/session.ts`, `src/optimize/semantics.ts`, `src/optimize/transform/*`, `src/ui/optimizeStrip*.ts`, `src/ui/inspectorView.ts`, `src/style.css`, `index.html`, `scripts/verify-*.mjs`) appears twice in one wave.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1", "2.4", "2.7"] },
    { "id": 2, "tasks": ["2.2", "2.3", "2.5", "2.6", "2.8", "2.9", "2.10"] },
    { "id": 3, "tasks": ["2.11"] },
    { "id": 4, "tasks": ["3"] },
    { "id": 5, "tasks": ["4.1"] },
    { "id": 6, "tasks": ["4.2", "4.3", "4.4"] },
    { "id": 7, "tasks": ["4.5", "4.6", "4.7"] },
    { "id": 8, "tasks": ["5"] },
    { "id": 9, "tasks": ["6.1"] },
    { "id": 10, "tasks": ["6.2", "6.4", "6.5"] },
    { "id": 11, "tasks": ["6.3", "6.6"] },
    { "id": 12, "tasks": ["6.7"] },
    { "id": 13, "tasks": ["7"] },
    { "id": 14, "tasks": ["8.1"] },
    { "id": 15, "tasks": ["8.2", "8.3", "8.4"] },
    { "id": 16, "tasks": ["8.5", "8.6", "8.7"] },
    { "id": 17, "tasks": ["9"] },
    { "id": 18, "tasks": ["10.1"] },
    { "id": 19, "tasks": ["10.2", "10.3", "10.4", "10.5", "10.6"] },
    { "id": 20, "tasks": ["10.7"] },
    { "id": 21, "tasks": ["10.8"] },
    { "id": 22, "tasks": ["10.9", "10.10", "10.11"] },
    { "id": 23, "tasks": ["11"] },
    { "id": 24, "tasks": ["12.1", "12.5", "12.6"] },
    { "id": 25, "tasks": ["12.2", "12.7", "12.12"] },
    { "id": 26, "tasks": ["12.3", "12.4"] },
    { "id": 27, "tasks": ["12.8"] },
    { "id": 28, "tasks": ["12.9", "12.10", "12.11"] },
    { "id": 29, "tasks": ["13"] },
    { "id": 30, "tasks": ["14.1", "14.4"] },
    { "id": 31, "tasks": ["14.2", "14.5", "14.6", "14.7"] },
    { "id": 32, "tasks": ["14.3", "14.8", "14.9"] },
    { "id": 33, "tasks": ["14.10", "14.11", "14.12", "14.13", "14.14", "14.15"] },
    { "id": 34, "tasks": ["15"] },
    { "id": 35, "tasks": ["16.1", "16.2"] },
    { "id": 36, "tasks": ["16.3", "16.4"] },
    { "id": 37, "tasks": ["16.5"] },
    { "id": 38, "tasks": ["16.6", "16.7", "16.8", "16.9"] },
    { "id": 39, "tasks": ["17"] },
    { "id": 40, "tasks": ["18.1", "18.2"] },
    { "id": 41, "tasks": ["18.3", "18.4"] },
    { "id": 42, "tasks": ["18.5"] },
    { "id": 43, "tasks": ["19"] },
    { "id": 44, "tasks": ["20.1"] },
    { "id": 45, "tasks": ["20.2"] },
    { "id": 46, "tasks": ["20.3"] },
    { "id": 47, "tasks": ["20.4"] },
    { "id": 48, "tasks": ["20.5"] },
    { "id": 49, "tasks": ["20.6"] },
    { "id": 50, "tasks": ["21.1", "21.2"] },
    { "id": 51, "tasks": ["22.1"] },
    { "id": 52, "tasks": ["22.2", "23.1"] },
    { "id": 53, "tasks": ["23.2", "23.3"] },
    { "id": 54, "tasks": ["23.4", "24.1"] },
    { "id": 55, "tasks": ["24.2", "24.3"] },
    { "id": 56, "tasks": ["24.4", "25.1"] },
    { "id": 57, "tasks": ["25.2", "25.3"] },
    { "id": 58, "tasks": ["25.4"] },
    { "id": 59, "tasks": ["25.5", "25.6"] },
    { "id": 60, "tasks": ["26.1"] },
    { "id": 61, "tasks": ["26.2"] },
    { "id": 62, "tasks": ["26.3", "26.4"] },
    { "id": 63, "tasks": ["26.5"] },
    { "id": 64, "tasks": ["26.6"] },
    { "id": 65, "tasks": ["26.7"] },
    { "id": 66, "tasks": ["26.8"] },
    { "id": 67, "tasks": ["27.1", "27.2"] },
    { "id": 68, "tasks": ["27.3"] },
    { "id": 69, "tasks": ["27.4"] },
    { "id": 70, "tasks": ["27.5"] },
    { "id": 71, "tasks": ["28.1"] },
    { "id": 72, "tasks": ["28.2"] },
    { "id": 73, "tasks": ["28.3"] },
    { "id": 74, "tasks": ["29.1", "29.2"] },
    { "id": 75, "tasks": ["29.3"] },
    { "id": 76, "tasks": ["30.1"] },
    { "id": 77, "tasks": ["30.2"] },
    { "id": 78, "tasks": ["30.3"] },
    { "id": 79, "tasks": ["30.4"] },
    { "id": 80, "tasks": ["30.5"] }
  ]
}
```
