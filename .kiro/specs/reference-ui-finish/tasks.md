# Implementation Plan: reference-ui-finish

## Overview

The work is delivered in five sequential steps, matching the design: (1) settings seam, (2) optimize strip, (3) issue cards, (4) viewer overlays and camera, (5) visual pass, suites, docs and release. The implementation language is TypeScript (Vite, Three.js, Vitest, fast-check), as in the existing project. Each step ends with a checkpoint task that runs the full gate and then takes a snapshot.

The project folder is not a git repository. Checkpoints are therefore `robocopy` snapshots, not commits or tags. This replaces the commit/tag assumption in the design. Every checkpoint runs these commands from `d:\work\rendervis\GLB-Inspector`, in this order, and stops at the first failure:

1. `npx tsc --noEmit`
2. `npx vitest --run`
3. `npm run build`
4. `node scripts/verify-browser.mjs preview`, `node scripts/verify-browser.mjs preview nocsp`, `node scripts/verify-browser.mjs dev`
5. `node scripts/verify-optimize.mjs preview`, `node scripts/verify-optimize.mjs preview nocsp`, `node scripts/verify-optimize.mjs dev`
6. `node scripts/verify-e2e.mjs preview`, `node scripts/verify-e2e.mjs preview nocsp`, `node scripts/verify-e2e.mjs dev`
7. Snapshot: `robocopy "d:\work\rendervis\GLB-Inspector" "D:\work\rendervis\GLB-Inspector-checkpoints\<name>" /E /XD node_modules dist verify-output`. Robocopy exit codes 0 to 7 mean success; 8 or higher is a failure.

## Tasks

- [x] 1. Step 1: Settings storage seam
  - [x] 1.1 Create `src/settingsRepository.ts`
    - Define `MaybePromise<T>` and the `SettingsRepository` interface (`read`, `write`), with no browser globals.
    - Implement `InMemorySettingsRepository` backed by a `Map`, with an optional initial record.
    - _Requirements: 1.1, 1.3, 1.9_

  - [x] 1.2 Create `src/localStorageSettings.ts`
    - Implement `LocalStorageSettingsRepository` with an injectable storage accessor, defaulting to a guarded `localStorage` lookup. This is the only file that names `localStorage`.
    - `read` returns `null` and `write` returns `false` when storage is absent, blocked or throws. Neither method throws.
    - _Requirements: 1.2, 1.7, 1.8_

  - [x] 1.3 Refactor `src/settings.ts` to `createSettings(repo?)`
    - Keep `parseThreshold`, `parseBudget`, `DEFAULT_BUDGETS`, `Budgets` and the four storage keys unchanged.
    - Replace the storage-parameter functions with `createSettings(repo = new LocalStorageSettingsRepository())`, returning `loadBudgets()` and `saveBudget(key, value)`.
    - Wrap every `await repo.read/write` in `try/catch`. A rejected, missing or unparseable value falls back to the default for that key only.
    - Remove `loadThreshold` and `saveThreshold`. Leave no `localStorage` token in this file.
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 1.8, 1.9_

  - [x] 1.4 Inject the repository in `src/main.ts` and update the existing settings test
    - Build `createSettings(new LocalStorageSettingsRepository())` at the composition root.
    - Start with `DEFAULT_BUDGETS` and apply the loaded budgets in one `.then` that updates `budgets`, the Budgets dialog fields, and calls `refresh()`. Route `onChange` to `void settings.saveBudget(key, value)`.
    - Rewrite `src/sizeCheck.test.ts` against `createSettings(new InMemorySettingsRepository())` and a fake-storage adapter.
    - _Requirements: 1.4, 1.6, 9.1, 9.5_

  - [ ]* 1.5 Write property test for the settings round trip
    - **Property 1: Settings round trip across repositories**
    - Cover the in-memory repository, a fake `Storage`, and an async wrapper that resolves on a later tick. Add the tag comment `Feature: reference-ui-finish, Property 1`. Put it in `src/settings.test.ts`.
    - **Validates: Requirements 1.1, 1.4, 1.9**

  - [ ]* 1.6 Write property test for degraded storage
    - **Property 2: Degraded storage yields defaults without errors**
    - Put it in `src/localStorageSettings.test.ts`, using absent and throwing storage accessors.
    - **Validates: Requirements 1.7**

  - [ ]* 1.7 Write property test for unparseable stored values
    - **Property 3: Unparseable stored values fall back per key**
    - Put it in `src/settings.test.ts`.
    - **Validates: Requirements 1.8**

  - [ ]* 1.8 Write unit tests for the seam
    - In `src/localStorageSettings.test.ts`: the source of `settings.ts` contains no `localStorage` token, and the default repository is the local adapter when none is injected (stubbed global).
    - `InMemorySettingsRepository` works while `localStorage` is replaced by a throwing getter.
    - _Requirements: 1.3, 1.5, 1.6_

  - [x] 1.9 Checkpoint: `v6.1-settings-seam`
    - Run `npx tsc --noEmit`, `npx vitest --run` and `npm run build`.
    - Run `node scripts/verify-browser.mjs preview|preview nocsp|dev`, `node scripts/verify-optimize.mjs preview|preview nocsp|dev` and `node scripts/verify-e2e.mjs preview|preview nocsp|dev` (the three modes of each suite). The budget persistence checks in `verify-browser.mjs` must pass unchanged.
    - Then snapshot: `robocopy "d:\work\rendervis\GLB-Inspector" "D:\work\rendervis\GLB-Inspector-checkpoints\v6.1-settings-seam" /E /XD node_modules dist verify-output`.
    - Ensure all tests pass, ask the user if questions arise.
    - _Requirements: 9.5, 9.6, 10.2_

- [x] 2. Step 2: Automatic optimize strip
  - [x] 2.1 Create `src/optimize/stripOptions.ts`
    - Define `CleanupPreset`, `ResizePreset`, `StripOptions`, `cleanupPreset`, `applyCleanupPreset`, `perTextureMax` and `optionsKey`.
    - Move `parseMax` and `describePlan` here unchanged from `src/ui/optimizePanel.ts`.
    - Default state on open is `prune` with `resize: 'keep'`.
    - _Requirements: 2.1, 2.8, 2.9, 3.11, 4.2_

  - [x] 2.2 Create `src/optimize/estimate.ts`
    - Define `EstimateInput`, `EstimateTexture`, `EstimateRow`, `EstimateResult` and the pure `estimateOptimized(input, options)`.
    - Implement the rules: triangles unchanged, prune of unused textures, dedup of byte-identical images, resize through `fitDimensions` (never enlarging), file size clamped to `[0, fileBytes]`, and unknown inputs contributing no change.
    - Offer no geometry simplification.
    - _Requirements: 2.3, 2.5, 2.8, 2.9, 2.10_

  - [x] 2.3 Create `src/optimize/noChange.ts` and use it in `OptimizeSession`
    - Implement `isNoChange(report)`.
    - In `OptimizeSession.execute`, end in the existing `unchanged` state straight after the transform reply when `isNoChange(report)`. Release workers, keep no copy, and add the "Nothing unused or duplicated was found" reason when cleanup was selected.
    - Change nothing else in `OptimizeSession`, `verify.ts` or `compare.ts`.
    - _Requirements: 3.6, 9.1_

  - [x] 2.4 Create `src/ui/optimizeStripModel.ts`
    - Implement `changeText`, `deriveStripModel`, `stripActions`, `focusAfter`, `StripModel`, `StripActions`, `StripState` and the single status-text function.
    - `download.enabled` requires a Verified_Copy that is not stale with `gate.allowed`, `outputValid` and no running session.
    - Read measured values from `VerifyResult.comparison.rows` (`triangles`, `textures`, `textureBytes`, `bytes`).
    - _Requirements: 2.4, 2.6, 2.7, 3.3, 3.4, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 3.12, 9.1, 9.4_

  - [x] 2.5 Create `src/ui/optimizeStrip.ts` and the strip markup and CSS
    - Implement `renderOptimizeStrip(root, model, callbacks)` using native controls only: two `<select>` elements, info buttons with `aria-describedby` and a `role="tooltip"` element dismissed with Escape, the four-row comparison table, the Original/Optimized segmented radio group, Preview, Cancel, Download, and the Advanced disclosure button with `aria-expanded` and `aria-controls`.
    - Import no session, controller or analysis modules. Preserve focus across re-renders by element id.
    - Add the strip grid row in `index.html` and `src/style.css` (`--strip-max: calc(2.75rem + clamp(8rem, 28dvh, 18rem))`, body `overflow: auto; min-height: 0`, stack below 900 px). Keep `.viewer-pane { min-height: 15rem }`.
    - _Requirements: 2.1, 2.2, 3.1, 3.9, 4.1, 4.2, 4.4, 5.1, 5.2, 5.3, 9.3_

  - [x] 2.6 Rework `src/optimizeWiring.ts` and `src/main.ts` for the strip
    - Add `estimateInputFrom(...)` from `prepare()` rows, the triangle measurement, the `texture-usage` unused-materials evidence and `digestBytes`. Add the controller that builds `StripState`, calls `deriveStripModel` and forwards events to `OptimizeSession`.
    - On `done` with `gate.allowed && outputValid && previewAttached`, call `controller.setVariant('optimized')`.
    - `onDownload` re-checks staleness and the gate before `session.createDownload()`. Wire Discard to `session.discard()` and apply `focusAfter` after start, finish, cancel and discard.
    - Delete `src/ui/optimizePanel.ts` and `src/ui/optimizePanel.test.ts`, porting their still-valid cases into the new test files in tasks 2.7 to 2.18.
    - _Requirements: 2.3, 2.8, 3.2, 3.3, 3.4, 3.5, 3.10, 3.11, 3.12, 3.13, 4.3, 9.1, 9.2, 9.4_

  - [ ]* 2.7 Write property test for the cleanup preset lens
    - **Property 8: Cleanup preset lens round trip**
    - Put it in `src/optimize/stripOptions.test.ts`.
    - **Validates: Requirements 2.1, 4.2**

  - [ ]* 2.8 Write property test for staleness keys
    - **Property 11: Changing options makes a copy stale**
    - Put it in `src/optimize/stripOptions.test.ts`.
    - **Validates: Requirements 3.11**

  - [ ]* 2.9 Write property test for estimate totality and dominance
    - **Property 4: Estimate is total, deterministic and never worse than the original**
    - Put it in `src/optimize/estimate.test.ts`.
    - **Validates: Requirements 2.3, 2.5, 2.8, 2.10**

  - [ ]* 2.10 Write property test for estimate neutrality
    - **Property 5: Estimate is neutral when nothing is selected**
    - Put it in `src/optimize/estimate.test.ts`.
    - **Validates: Requirements 2.7, 2.9**

  - [ ]* 2.11 Write property test for estimate monotonicity
    - **Property 6: Estimate is monotonic in the chosen operations**
    - Put it in `src/optimize/estimate.test.ts`.
    - **Validates: Requirements 2.8**

  - [ ]* 2.12 Write property test for no-change detection
    - **Property 12: No-change detection**
    - Put it in `src/optimize/noChange.test.ts`.
    - **Validates: Requirements 3.6**

  - [ ]* 2.13 Add a no-change case to `session.lifecycle.test.ts`
    - A transform with no change ends in `unchanged`, keeps no copy, runs no verification and releases workers.
    - _Requirements: 3.6, 9.1_

  - [ ]* 2.14 Write property test for change text
    - **Property 7: Change text is signed, exact on equality, and rounded to one decimal**
    - Put it in `src/ui/optimizeStripModel.test.ts`.
    - **Validates: Requirements 2.6, 2.7**

  - [ ]* 2.15 Write property test for column source
    - **Property 9: Column source follows verification**
    - Put it in `src/ui/optimizeStripModel.test.ts`.
    - **Validates: Requirements 2.4, 3.3**

  - [ ]* 2.16 Write property test for action gating
    - **Property 10: Download and toggle availability are gated**
    - Put it in `src/ui/optimizeStripModel.test.ts`.
    - **Validates: Requirements 3.7, 3.8, 3.9, 3.12, 9.1**

  - [ ]* 2.17 Write property test for focus targets
    - **Property 20: Focus always lands on a usable control**
    - Put it in `src/ui/optimizeStripModel.test.ts`.
    - **Validates: Requirements 9.4**

  - [ ]* 2.18 Write unit tests for the strip view
    - In `src/ui/optimizeStrip.test.ts`: title, the two dropdowns with their five and three option labels, tooltips, Advanced collapsed by default with `aria-expanded`, keyboard toggle with Enter and Space, and no simplification control text.
    - _Requirements: 2.1, 2.2, 2.9, 2.10, 4.1, 4.4, 9.3_

  - [x] 2.19 Update `scripts/verify-optimize.mjs` for the strip
    - Apply the design's change table: strip visible without opening; estimates shown with no click; "(preview)" label then measured label; strip rows equal `VerifyResult.comparison.rows`; Resize `Max 512` changes the size estimate; `None` + `Keep original` shows `(no change)`; a no-op run shows `No changes made` with reasons.
    - Update selectors for Preview, Cancel, Download and the segmented toggle. Move texture table checks into Advanced. Assert `Download started`, and stale Download after a dropdown change. Keep the scope check and the network and console checks.
    - Assert viewer height >= 240 at 1024x600 and that opening Advanced leaves the viewer rect and camera unchanged.
    - _Requirements: 2.3, 2.4, 2.6, 2.7, 2.8, 3.2, 3.3, 3.6, 3.10, 3.11, 4.1, 5.1, 9.2, 10.1_

  - [x] 2.20 Update `scripts/verify-browser.mjs` for the strip layout and accessibility
    - Add `scrollWidth <= clientWidth` at 1440x900, 1024x600 and 390x844. At 1024x600 assert `viewer-pane` height >= 240 and strip height <= `--strip-max`.
    - Extend the accessibility-name checks to the new selects, info buttons and disclosure.
    - _Requirements: 2.2, 4.4, 5.1, 5.2, 5.3, 9.3, 10.1_

  - [x] 2.21 Update `scripts/verify-e2e.mjs` for the strip
    - Update selectors, add the Preview then Download copy path, and assert `Download started`, the "Original preserved" badge, and that the downloaded file name and bytes match the existing expectations.
    - _Requirements: 3.2, 3.9, 3.10, 10.1_

  - [x] 2.22 Checkpoint: `v6.2-optimize-strip`
    - Run `npx tsc --noEmit`, `npx vitest --run` and `npm run build`.
    - Run `node scripts/verify-browser.mjs preview|preview nocsp|dev`, `node scripts/verify-optimize.mjs preview|preview nocsp|dev` and `node scripts/verify-e2e.mjs preview|preview nocsp|dev` (the three modes of each suite).
    - Then snapshot: `robocopy "d:\work\rendervis\GLB-Inspector" "D:\work\rendervis\GLB-Inspector-checkpoints\v6.2-optimize-strip" /E /XD node_modules dist verify-output`.
    - Ensure all tests pass, ask the user if questions arise.
    - _Requirements: 9.5, 9.6, 10.2_

- [x] 3. Step 3: Compact issue cards
  - [x] 3.1 Create `src/ui/issueActions.ts`
    - Implement `IssueAction`, `TEXTURE_BUDGET_CHECKS`, `NORMAL_CHECKS`, `issueActions(f)`, `CardModel` and `buildCardModel(f, check)` (row label `Explanation` for inspector findings, `Details` for validator findings; evidence through `humanKey` and `formatEvidence`).
    - Confirm the normal check ids against `src/analysis/surfaces.ts`.
    - _Requirements: 6.1, 6.2, 6.3, 6.6, 6.8, 6.10_

  - [x] 3.2 Rework the cards in `src/inspectorView.ts` and `src/style.css`
    - Render the header (severity badge and title, not a button), Object chips, a two-line clamped Details or Explanation row, an action row, and a "Details" toggle with `aria-expanded` and `aria-controls` that reveals evidence, recommended action and source.
    - No card is expanded by default, including errors. Keep the `expanded` set across progress updates.
    - Add `onRevealResize` and `onInspectNormals` callbacks. Keep the "Passed checks (N)" fold.
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.8, 6.10, 6.12, 9.3_

  - [x] 3.3 Wire the card actions in `src/main.ts` and `src/optimizeWiring.ts`
    - Add `optimize.revealResize()`: scroll the strip into view, open Advanced only when the preset dropdown is unavailable, and focus the Resize dropdown through `focusAfter('resize-options', ...)`.
    - Make `select()` return a boolean (false when it refuses because the optimized variant is shown). `onInspectNormals` calls `setMode('normals')` only when it returns true.
    - _Requirements: 6.7, 6.9, 6.11, 9.4_

  - [x] 3.4 Update existing tests that assert card structure
    - Edit `src/ui/ui.test.ts` (and any other test that asserts the old card layout) so it matches the new card structure. Change nothing else.
    - _Requirements: 9.5_

  - [ ]* 3.5 Write property test for the locate action
    - **Property 13: Locate action iff a locatable target exists**
    - Put it in `src/ui/issueActions.test.ts`.
    - **Validates: Requirements 6.6**

  - [ ]* 3.6 Write property test for the resize options action
    - **Property 14: Resize options action iff texture budget**
    - Put it in `src/ui/issueActions.test.ts`.
    - **Validates: Requirements 6.8**

  - [ ]* 3.7 Write property test for the inspect normals action
    - **Property 15: Inspect normals action iff normal finding with a target**
    - Put it in `src/ui/issueActions.test.ts`.
    - **Validates: Requirements 6.10, 6.11**

  - [ ]* 3.8 Write property test for the card model
    - **Property 16: Card model reflects the finding**
    - Put it in `src/ui/issueActions.test.ts`.
    - **Validates: Requirements 6.1, 6.2, 6.3**

  - [ ]* 3.9 Write property test for the passed-checks title
    - **Property 17: Passed-checks title counts passed checks**
    - Put it in `src/ui/issueCards.test.ts`.
    - **Validates: Requirements 6.12**

  - [ ]* 3.10 Write unit tests for the card view
    - In `src/ui/issueCards.test.ts` (jsdom): evidence hidden until Details is activated, `aria-expanded` toggles, Resize options focuses the Resize dropdown, and Inspect normals does nothing when `select()` refuses.
    - _Requirements: 6.4, 6.5, 6.9, 6.11_

  - [x] 3.11 Update `scripts/verify-browser.mjs` for the cards
    - Defect sample: no card expanded and no evidence visible initially. Activating Details on the UV card sets `aria-expanded="true"` and shows evidence.
    - The texture-budget card shows `Resize options`, and activating it makes `document.activeElement.id` the Resize dropdown id.
    - Update the Locate and material chip selectors. Keep the mobile "Locate object switches to the viewport" check unchanged.
    - _Requirements: 6.4, 6.5, 6.7, 6.8, 6.9, 10.1_

  - [x] 3.12 Update `scripts/verify-e2e.mjs` for the Details toggle
    - Update selectors for the Details toggle, and confirm at 390x844 that the Findings tab still shows the card actions.
    - _Requirements: 6.4, 6.6, 6.7, 10.1_

  - [x] 3.13 Checkpoint: `v6.3-issue-cards`
    - Run `npx tsc --noEmit`, `npx vitest --run` and `npm run build`.
    - Run `node scripts/verify-browser.mjs preview|preview nocsp|dev`, `node scripts/verify-optimize.mjs preview|preview nocsp|dev` and `node scripts/verify-e2e.mjs preview|preview nocsp|dev` (the three modes of each suite).
    - Then snapshot: `robocopy "d:\work\rendervis\GLB-Inspector" "D:\work\rendervis\GLB-Inspector-checkpoints\v6.3-issue-cards" /E /XD node_modules dist verify-output`.
    - Ensure all tests pass, ask the user if questions arise.
    - _Requirements: 9.5, 9.6, 10.2_

- [x] 4. Step 4: Viewer overlays and camera
  - [x] 4.1 Add height-first dimension modes
    - Add `DimensionMode` and `visibleAxes(mode)` to `src/viewport/dimensions.ts`. Filter the plan in `DimensionOverlay.render`; leave `planDimensions` untouched.
    - Replace `Viewer.setBoundsVisible(boolean)` with `setDimensionMode(mode)`. Keep the Height_Label and bounding box together whenever a model is displayed.
    - `#bounds-toggle` defaults to unchecked and switches between `height` and `all`, and stays disabled without bounds. Update `main.ts`.
    - _Requirements: 7.3, 7.4_

  - [x] 4.2 Create `src/viewport/gizmo.ts`
    - Implement `GizmoAxis` and the pure `gizmoAxes(quaternion)`, rotating the unit axes into camera space with y up and depth recorded.
    - _Requirements: 7.5_

  - [x] 4.3 Create the `AxisGizmo` SVG and integrate it into the viewer
    - Add `AxisGizmo` (about 64x64 px, `aria-hidden`) at the bottom-left of the viewer pane, drawn from `gizmoAxes` with the nearer axis last. Update it from the render loop only when the quaternion changes.
    - Add its element to the `reserved` list passed to `Viewer.tryCreate`. Add the CSS.
    - _Requirements: 7.5, 9.3_

  - [x] 4.4 Change the selection outline colour
    - Set the colour constant in `src/viewport/selectionOverlay.ts` to the reference purple. Keep the outline drawn on top in wireframe mode.
    - _Requirements: 7.2_

  - [ ]* 4.5 Write property test for dimension axes
    - **Property 18: Dimension axes are nested by mode**
    - Put it in `src/viewport/dimensions.test.ts`.
    - **Validates: Requirements 7.3, 7.4**

  - [ ]* 4.6 Write property test for gizmo axes
    - **Property 19: Gizmo axes are a rotation of the unit frame**
    - Put it in `src/viewport/gizmo.test.ts`.
    - **Validates: Requirements 7.5**

  - [x] 4.7 Update the existing dimension overlay test
    - Edit `src/viewport/dimensionOverlay.test.ts` for the new default mode: only the height label under `height`, all three labels under `all`.
    - _Requirements: 7.3, 7.4, 9.5_

  - [ ]* 4.8 Write unit tests for the gizmo view
    - In `src/viewport/gizmo.test.ts`: identity quaternion gives right, up and toward-viewer axes; the element is `aria-hidden` and sits in the bottom-left corner.
    - _Requirements: 7.5_

  - [x] 4.9 Update `scripts/verify-browser.mjs` for the viewer
    - Clean sample shows only `H 0.740 m`. Enabling `#bounds-toggle` adds `W 0.600 m` and `D 0.600 m`.
    - Add: five `[data-stat]` chips with a model open, the gizmo inside the bottom-left quadrant of `#viewer-pane`, purple outline pixels after selection, and the "Frame model" control present. Keep the wireframe outline check.
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.8, 10.1_

  - [x] 4.10 Update `scripts/verify-optimize.mjs` for the camera
    - Compare `camera.zoom` and fov through `__viewerDebug.camera()` in addition to position and target across variant switches. Assert the first optimized display uses the original camera.
    - _Requirements: 7.6, 7.7, 10.1_

  - [x] 4.11 Checkpoint: `v6.4-viewer-overlays`
    - Run `npx tsc --noEmit`, `npx vitest --run` and `npm run build`.
    - Run `node scripts/verify-browser.mjs preview|preview nocsp|dev`, `node scripts/verify-optimize.mjs preview|preview nocsp|dev` and `node scripts/verify-e2e.mjs preview|preview nocsp|dev` (the three modes of each suite).
    - Then snapshot: `robocopy "d:\work\rendervis\GLB-Inspector" "D:\work\rendervis\GLB-Inspector-checkpoints\v6.4-viewer-overlays" /E /XD node_modules dist verify-output`.
    - Ensure all tests pass, ask the user if questions arise.
    - _Requirements: 9.5, 9.6, 10.2_

- [x] 5. Step 5: Visual pass, suites, docs and release
  - [x] 5.1 Apply the visual pass in `src/style.css`
    - Dark header strip, card panels with larger radius and border, an `--amber` custom property used by `.btn--primary` (Export report and Download copy), segmented toggle styling, and strip layout rules.
    - Keep "Samples" and "Budgets" in `.topbar__actions`. Keep a visible focus ring on every interactive element, including selects, info buttons and the disclosure.
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 9.3_

  - [x] 5.2 Update `src/layoutCss.test.ts`
    - Add assertions for `--strip-max`, `min-height: 15rem` on the viewer, and the amber primary token. Keep the existing assertions.
    - _Requirements: 5.1, 5.2, 8.3, 9.5_

  - [x] 5.3 Finish `scripts/verify-browser.mjs`
    - Check the dark header, card panel borders and radius, the amber Export report background, and that Samples and Budgets are present.
    - Run the layout checks at 1440x900, 1024x600 and 390x844.
    - _Requirements: 5.3, 8.1, 8.2, 8.3, 8.4, 8.5, 10.1, 10.2_

  - [x] 5.4 Finish `scripts/verify-optimize.mjs`
    - Confirm the amber Download copy button and the strip footprint at 1440x900, 1024x600 and 390x844, with no horizontal overflow.
    - _Requirements: 5.1, 5.2, 5.3, 8.3, 8.5, 10.1, 10.2_

  - [x] 5.5 Finish `scripts/verify-e2e.mjs`
    - Add the 390x844 pass: the strip is reachable and the Findings tab shows the card actions.
    - _Requirements: 5.3, 8.5, 10.1, 10.2_

  - [x] 5.6 Update `README.md`
    - Describe Requirements 1 to 8, and add a short "Estimates versus measured values" note.
    - _Requirements: 10.3_

  - [x] 5.7 Update `docs/CHANGELOG.md`
    - Add a 0.4.0 entry covering Requirements 1 to 8.
    - _Requirements: 10.3, 10.4_

  - [x] 5.8 Update `docs/KIRO_CONTRIBUTIONS.md`
    - Describe the changes, with claims only in the sections that `docs.test.ts` allows.
    - _Requirements: 10.3_

  - [x] 5.9 Update `src/docs.test.ts`
    - Assert that the docs name the changes from Requirements 1 to 8, and keep the existing structure constraints.
    - _Requirements: 9.5, 10.3_

  - [x] 5.10 Bump the version from 0.3.0 to 0.4.0
    - Edit `package.json` and `src/version.ts`. Update the matching version fields in `package-lock.json`. Do not publish.
    - _Requirements: 10.4_

  - [ ]* 5.11 Write a version consistency test
    - Create `src/version.test.ts`: the `package.json` version equals `src/version.ts` and is greater than 0.3.0.
    - _Requirements: 10.4_

  - [x] 5.12 Final checkpoint: `v6.5-release`
    - Run `npx tsc --noEmit`, `npx vitest --run` and `npm run build`.
    - Run `node scripts/verify-browser.mjs preview|preview nocsp|dev`, `node scripts/verify-optimize.mjs preview|preview nocsp|dev` and `node scripts/verify-e2e.mjs preview|preview nocsp|dev` (the three modes of each suite). All suites must complete without failures.
    - Then snapshot: `robocopy "d:\work\rendervis\GLB-Inspector" "D:\work\rendervis\GLB-Inspector-checkpoints\v6.5-release" /E /XD node_modules dist verify-output`.
    - Ensure all tests pass, ask the user if questions arise.
    - _Requirements: 9.5, 9.6, 10.2, 10.5_

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP. Updates to existing tests that assert changed UI are not optional, because every checkpoint requires the full test run to pass.
- Checkpoints are `robocopy` snapshots because the folder is not a git repository. Names are `v6.<step>-<name>` under `D:\work\rendervis\GLB-Inspector-checkpoints`, excluding `node_modules`, `dist` and `verify-output`.
- Each task references specific requirements for traceability.
- Property tests carry the tag comment `Feature: reference-ui-finish, Property N: <title>` and run at least 100 iterations.
- Checkpoint tasks are not listed in the dependency graph.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2"] },
    { "id": 1, "tasks": ["1.3"] },
    { "id": 2, "tasks": ["1.4", "1.5", "1.6"] },
    { "id": 3, "tasks": ["1.7", "1.8"] },
    { "id": 4, "tasks": ["2.1", "2.2", "2.3"] },
    { "id": 5, "tasks": ["2.4", "2.7", "2.9", "2.12", "2.13"] },
    { "id": 6, "tasks": ["2.5", "2.8", "2.10", "2.14"] },
    { "id": 7, "tasks": ["2.6", "2.11", "2.15", "2.18"] },
    { "id": 8, "tasks": ["2.16", "2.19", "2.20", "2.21"] },
    { "id": 9, "tasks": ["2.17"] },
    { "id": 10, "tasks": ["3.1"] },
    { "id": 11, "tasks": ["3.2", "3.5"] },
    { "id": 12, "tasks": ["3.3", "3.4", "3.6"] },
    { "id": 13, "tasks": ["3.7", "3.9", "3.11", "3.12"] },
    { "id": 14, "tasks": ["3.8", "3.10"] },
    { "id": 15, "tasks": ["4.1", "4.2", "4.4"] },
    { "id": 16, "tasks": ["4.3", "4.5", "4.6", "4.7"] },
    { "id": 17, "tasks": ["4.8", "4.9", "4.10"] },
    { "id": 18, "tasks": ["5.1", "5.6", "5.7", "5.8", "5.10"] },
    { "id": 19, "tasks": ["5.2", "5.3", "5.4", "5.5", "5.9", "5.11"] }
  ]
}
```
