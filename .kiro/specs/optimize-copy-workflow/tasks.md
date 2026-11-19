# Implementation Plan: Optimize a Copy Workflow

## Overview

Implementation language: TypeScript (the existing project language), with Node `.mjs` scripts for fixtures and browser checks.

The order is deliberate. The Verification Spikes in the design come first because their results can change later tasks (extension allow-list, tolerances, bundling). The parser slot fix (Requirement 1) comes before any optimize work because the optimized-copy preview parse reuses the same slot. After that: limits and budget, the pure Transform_Module, resampling and the resize worker, the transform worker with runner, ResourceScope and OptimizeSession, semantic checks and comparison, the controller preview slot with viewer keep-camera, the Optimize panel and grid layout, browser checks, and documentation.

Honesty note for all documentation tasks: the specification documents (requirements.md, design.md, tasks.md) were produced by Kiro's spec workflow. The implementation (code, tests, scripts) is written by the Kiro agent in this IDE session. Records must state exactly that, must not claim more (for example hooks, steering, MCP or powers that were not used), and must leave the labels of earlier milestones as the owner set them until the owner says otherwise. Nothing in this plan publishes, pushes or submits the project (Requirement 7.9).

## Tasks

- [x] 1. Verification Spikes (throwaway checks that can change later tasks)
  - [x] 1.1 Install pinned packages and confirm the 4.5.1 API names
    - Add `@gltf-transform/core`, `@gltf-transform/extensions` and `@gltf-transform/functions` to `package.json` at the exact version `4.5.1` (no `^` or `~`) and regenerate `package-lock.json`
    - In a scratch script, confirm `WebIO`, `Logger`, `ImageUtils`, `dedup`, `prune`, `PropertyType` exist and that each of the 12 allow-listed extension class names exists in `@gltf-transform/extensions@4.5.1`
    - Record the confirmed names, and remove from the planned allow-list any extension whose class is missing, by updating the "Verification Spikes" outcome notes in `design.md`
    - Delete the scratch script when done
    - _Requirements: 3.1_

  - [x] 1.2 Add the `ndarray-pixels` stub alias and confirm it works in Vite and Vitest
    - Create `src/optimize/transform/stubs/ndarray-pixels.ts` exporting `getPixels` and `savePixels` that throw "not available in this build"
    - Add the alias in `vite.config.ts` (`resolve.alias`) and `vitest.config.ts`
    - Confirm Vitest can import `dedup` and `prune` without loading `sharp`, and that a Vite worker build containing them bundles without `sharp` or `ndarray-pixels-node`
    - _Requirements: 3.1, 3.2_

  - [x] 1.3 Confirm determinism, texture order and the dedup/prune options
    - Confirm two `writeBinary` calls on separately read documents give identical bytes in Node and in a Vite-bundled worker; if the writer embeds variable data, note the normalisation needed in `glbIO.ts`
    - Confirm `listTextures()` order equals `images[]` order for GLBs with unused and shared images
    - Confirm `dedup` with `keepUniqueNames: true` keeps differently named identical materials and meshes separate, and `prune` with `keepLeaves`, `keepAttributes`, `keepSolidTextures`, `keepExtras` removes only unreferenced accessors, meshes, materials and textures
    - If any assumption fails, update the affected section of `design.md` before continuing
    - _Requirements: 3.7, 3.8_

  - [x] 1.4 Measure the `getImageData` round-trip error in headless Chrome
    - Using `scripts/browserHarness.mjs`, measure decode, `getImageData`, `putImageData`, `convertToBlob` error for alpha below 255 (PNG) and for a baseline JPEG
    - Create `src/optimize/resizeTolerances.ts` with the `TOLERANCE` constants set from the measurement, not from the design's starting values
    - _Requirements: 4.6, 4.7_

  - [x] 1.5 Confirm three.js re-upload after `releaseGpuResources` and the Vite dependency pre-bundling
    - In a scratch browser check, call `dispose()` on a model's geometries, materials and textures (including `ImageBitmap`-backed ones) without closing bitmaps, render again, and confirm the model still renders
    - Add the three `@gltf-transform` packages to `optimizeDeps.include` in `vite.config.ts` and confirm the dev server does not reload the page when the packages are first loaded
    - _Requirements: 5.7_

- [x] 2. Checkpoint - Spikes resolved
  - Ensure all tests pass, ask the user if questions arise.

- [x] 3. Fix parser concurrency with a ParserSlot
  - [x] 3.1 Implement `src/parserSlot.ts`
    - `ParserSlot`, `SlotLease`, `ReloadRequiredError`, `RELOAD_MESSAGE`, states `free`, `held`, `abandoned`
    - Lease taken synchronously, slot freed only when the underlying parser settles, own watchdog that moves to `abandoned`, waiters rejected on abandonment, `releaseLate` for late results, injectable `Timers`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_

  - [x]* 3.2 Write property tests for the slot
    - **Property 1: Parser concurrency is bounded**
    - **Property 2: An abandoned parser rejects loads until it settles, then loading resumes**
    - Add to `src/parserSlot.test.ts` using a counting parser and fake timers
    - **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.6**

  - [x] 3.3 Integrate the slot into `InspectorController` and `main.ts`
    - Replace the inline `abandoned` flag and `withDeadline` race in `run()` with `slot.acquire` and `lease.parse`
    - Check `slot.state === 'abandoned'` before reading a file and go to the error state with the Reload_Message
    - Add a slot notification (`subscribeSlot`), a "Reload page" button in the error overlay, and a toast when the earlier model finishes
    - Keep "newest request wins" behaviour
    - _Requirements: 1.2, 1.3, 1.4, 1.5_

  - [x] 3.4 Write the max-active-parsers regression test
    - Add a counting parser to `src/controller.concurrency.test.ts` that records the maximum number of simultaneously active parsers
    - Three named scenarios assert `max === 1`: sequential loads, rapidly repeated loads, and deadline-expired loads (the stuck parse blocks further starts until it settles)
    - Kept as a required (non-optional) sub-task because Requirement 1.7 mandates this regression test
    - _Requirements: 1.7_

  - [x]* 3.5 Write a model-based property test on the controller
    - **Property 1: Parser concurrency is bounded**
    - **Property 2: An abandoned parser rejects loads until it settles, then loading resumes**
    - Random sequences of `open`, `settle(i)`, `fireTimers`, `tick`; check the invariants after every step and that a late scene is released exactly once and never shown
    - **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7**

- [x] 4. Add hard limits and the aggregate memory budget
  - [x] 4.1 Add the new limits to `src/safety/limits.ts`
    - Append `maxOptimizeMemoryBytes`, `maxConcurrentResizes`, `maxResizeImagePixels`, `maxOptimizeTextures`, `resizeTaskDeadlineMs`, `optimizeDeadlineMs`, `maxAbandonedParsers` to `LIMIT_NAMES` and `HARD_LIMITS` with the design values
    - Make `ParserSlot` read its cap from `maxAbandonedParsers`
    - Add one row per new limit to `docs/SAFETY.md` with the formatted value so the existing `docs.test.ts` rule keeps passing
    - _Requirements: 6.1, 6.9, 1.6_

  - [x] 4.2 Implement `src/optimize/budget.ts`
    - Pure `estimateOptimizeMemory` with the parts from the design and refusal when inputs are indeterminate
    - `BudgetMeter` tracking live bytes by category and throwing the existing `LimitExceededError` with `maxOptimizeMemoryBytes`
    - Refusal message states both the estimate and the budget using `formatLimit`
    - _Requirements: 6.1, 6.2, 6.3_

  - [x]* 4.3 Write tests for the budget
    - **Property 19: Memory estimation is monotone and enforced**
    - Unit tests for `BudgetMeter` over-limit behaviour and the refusal message wording
    - **Validates: Requirements 6.1, 6.2, 6.3**

- [x] 5. Checkpoint - Parser fix and limits in place
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Build the pure Transform_Module with the refusal scan
  - [x] 6.1 Add deterministic fixtures to `scripts/fixtures.mjs`
    - `buildOptimizeFixtureGlb()` with identical meshes and materials, same-content materials with different names, unused material, texture and mesh, two textures sharing one image, named node tree with TRS and `matrix` nodes, extras, second UV set, tangents, `KHR_materials_variants`, one animation, `KHR_texture_transform`
    - One generator per refused kind: Draco extension declared, nested unknown extension key, WebP image, external URI, unknown required extension
    - _Requirements: 7.1, 7.5_

  - [x] 6.2 Implement types, GLB reader, allow-list and `scanGlb` in `src/optimize/transform/`
    - `types.ts`, `glbIO.ts` (own small GLB header and JSON reader), `supported.ts` (allow-list confirmed in task 1.1), `scan.ts`
    - Scan reads only the container and JSON chunk, never instantiates `WebIO`, and names each unsupported item with its JSON pointer
    - Invalid GLB bytes return `invalid-glb` with no output property
    - _Requirements: 3.5, 3.6_

  - [x] 6.3 Implement `apply.ts`, `report.ts` and `optimizeGlb` in `src/optimize/transform/index.ts`
    - Fixed order resize-apply, dedup, prune with the conservative options from the design; `no-operations` error when nothing is selected
    - Byte-length guard before replacing an image; work on `input.slice()`; silent `Logger`; sorted application of resized images
    - Return `{ ok: false }` for every expected failure and never partial bytes
    - _Requirements: 3.2, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9_

  - [x]* 6.4 Write property tests for the Transform_Module
    - **Property 3: Only allow-listed transforms run, in a fixed order**
    - **Property 4: Transform output is deterministic and leaves the input unmodified**
    - **Property 5: Unsupported content is refused before anything is rewritten**
    - **Property 6: Invalid GLB bytes never produce output**
    - File `src/optimize/transform/transform.props.test.ts`
    - **Validates: Requirements 3.2, 3.5, 3.6, 3.7, 3.8, 3.9**

  - [x] 6.5 Write unit and smoke tests for the Transform_Module
    - Each transform alone and combined on the fixture; refusal of each Unsupported_Content fixture; byte-identical output on a repeat run; every allow-listed extension round-trips; Khronos validator on every output shows no new errors
    - Kept as a required (non-optional) sub-task because Requirement 7.1 mandates these tests
    - Import boundary scan (no DOM identifiers, no imports outside `@gltf-transform/*` and the folder), exact pinned version check for the three packages, run under the Node environment
    - File `src/optimize/transform/transform.test.ts`
    - _Requirements: 3.1, 3.3, 7.1_

- [x] 7. Add resampling, the resize core and the resize worker
  - [x] 7.1 Implement `src/optimize/resample.ts`
    - `fitDimensions` and `resampleRgba` (box filter, Float64 accumulators, `color` mode alpha-weighted, `data` mode independent channels, no colour-space conversion)
    - _Requirements: 4.2, 4.3, 4.4, 4.6, 4.7_

  - [x]* 7.2 Write property tests for resampling
    - **Property 8: Dimension fitting**
    - **Property 9: Resampling is a bounded, channel-faithful downscale**
    - **Validates: Requirements 4.2, 4.3, 4.4, 4.6, 4.7**

  - [x] 7.3 Implement `src/optimize/resizeCore.ts`
    - `resizeImage(codec, request)` with an injected codec, alpha scan, data-map-with-alpha skip, round-trip verification against `TOLERANCE`, "not smaller" and pixel-cap skips, each returned as `unchanged` with a reason
    - _Requirements: 4.3, 4.5, 4.6, 4.7_

  - [x]* 7.4 Write tests for the resize core
    - **Property 10: Hazardous images are never written damaged**
    - Fake lossless, fake premultiplying and fake lossy codecs; skip reasons; tolerance boundaries
    - **Validates: Requirements 4.6, 4.7**

  - [x] 7.5 Implement `src/optimize/textureUsage.ts`
    - Texture rows, colour/data role classification from material JSON, shared-image detection, `effectiveMaxDimensions`
    - _Requirements: 4.1, 4.2, 4.8_

  - [x]* 7.6 Write tests for texture usage
    - **Property 11: Shared images take the smallest requested size**
    - Role classification cases, including an image used by both a colour and a data slot
    - **Validates: Requirements 4.2, 4.8**

  - [x] 7.7 Implement `src/optimize/protocol.ts`, `resizeWorker.ts` and the capability check
    - Message types; worker imports `lockdownWorker` first, decodes with `premultiplyAlpha: 'none'` and `colorSpaceConversion: 'none'`, closes `ImageBitmap` in `finally`, sends `decoded` before resampling, no state between tasks
    - Synchronous capability check and the one-time worker self-test with injectable environment
    - _Requirements: 4.5, 4.9, 6.4, 6.10_

- [x] 8. Add the transform worker, runner, ResourceScope and OptimizeSession
  - [x] 8.1 Implement `src/optimize/resources.ts`
    - `ResourceScope` with `track`, idempotent `releaseAll` in reverse creation order, `liveCount`
    - _Requirements: 6.10_

  - [x] 8.2 Implement `src/optimize/transformWorker.ts`
    - Worker entry importing `lockdownWorker` first; handles `scan` and `transform` messages with transferred buffers and returns `scan-ok`, `scan-refused`, result or error
    - _Requirements: 6.4, 3.5_

  - [x] 8.3 Implement `src/optimize/runner.ts`
    - Real worker factory for module workers, mirroring `analysis/workerRunner.ts`, plus `startAnalysis` from the existing runner
    - _Requirements: 6.4_

  - [x] 8.4 Implement `src/optimize/fileName.ts`
    - `optimizedFileName` with `-optimized.glb` suffix, path and control character stripping, `model-optimized.glb` for an empty base
    - _Requirements: 5.8_

  - [x] 8.5 Implement `src/optimize/session.ts`
    - `OptimizeSession` with states, token for late replies, injected runner and `Timers`, rejection of a second start, step-based progress, worker pool bounded by `maxConcurrentResizes`, whole-run and per-task deadlines, cancel, discard, `BudgetMeter` integration, `ResourceScope` release on every ending
    - Download object URL tracking with revoke on discard, new run and dispose
    - _Requirements: 4.10, 5.8, 5.9, 6.2, 6.3, 6.5, 6.7, 6.8, 6.9, 6.10, 6.11_

  - [x] 8.6 Write session tests for progress and concurrency
    - **Property 21: Progress is monotone and truthful**
    - **Property 22: Concurrent resizes never exceed the limit**
    - FakeWorker runner and fake timers in `src/optimize/session.progress.test.ts`
    - **Validates: Requirements 4.10, 6.5, 6.9**

  - [x] 8.7 Write session tests for lifecycle and release
    - **Property 18: The original is never modified**
    - **Property 20: Actual usage above the budget stops the run**
    - **Property 23: Every ending releases every resource**
    - **Property 24: A second start is rejected while one is running**
    - Cancel and deadline at every step, per-task deadline, `ResourceScope` unit tests, in `src/optimize/session.lifecycle.test.ts`
    - **Validates: Requirements 5.9, 6.3, 6.7, 6.8, 6.10, 6.11, 7.2**
    - Kept as required (non-optional) together with 8.6 because Requirement 7.2 mandates tests for cancellation, deadline expiry, concurrency bounds and Resource_Handle release

  - [x]* 8.8 Write tests for the download name and object URL revocation
    - **Property 17: The download name always differs from the original**
    - `src/optimize/fileName.test.ts` for `optimizedFileName`; session test that every created object URL is revoked on discard, new run, new model and dispose
    - **Validates: Requirements 5.8**

- [x] 9. Checkpoint - Workers and session working
  - Ensure all tests pass, ask the user if questions arise.

- [x] 10. Add semantic preservation checks and the comparison
  - [x] 10.1 Implement `src/optimize/semantics.ts`
    - Independent checks over the two GLB JSON documents: names and hierarchy, transforms (1e-6), material names and assignments, variants, extras, extensions, attribute sets, geometry digests, animation, plus informational removed-unreferenced items
    - Each returns `preserved`, `changed` with details, or `not-checked` with a reason
    - _Requirements: 3.2, 3.7, 5.5_

  - [x]* 10.2 Write tests for semantic checks and cleanup preservation
    - **Property 7: Cleanup preserves content and never adds data**
    - Hand-mutated outputs for each kind of change (rename, move, swap material, drop UV1, drop extras, change an animation value) and identical content accepted
    - File `src/optimize/semantics.test.ts`
    - **Validates: Requirements 3.2, 3.7**

  - [x] 10.3 Implement `src/optimize/compare.ts`
    - Pure `Comparison` builder from measured values only, `null` shown as "not measured", honest `reduction` / `unchanged` / `larger` labels, and `canDownload`
    - _Requirements: 5.2, 5.3, 5.4, 5.5, 5.10_

  - [x]* 10.4 Write property tests for the comparison
    - **Property 13: The comparison shows exactly the measured values**
    - **Property 14: Honest size labelling**
    - **Property 15: Download is allowed only for a valid, faithful copy**
    - **Validates: Requirements 5.2, 5.3, 5.4, 5.5, 5.10**

- [x] 11. Add the controller preview slot and viewer keep-camera
  - [x] 11.1 Add `releaseGpuResources(root)` to `src/dispose.ts`
    - Dispose unique geometries, materials, textures and skeletons without closing `ImageBitmap`s; `disposeObject3D` unchanged
    - _Requirements: 5.7_

  - [x] 11.2 Extend `src/viewer.ts`
    - `show(model, { keepCamera })` that skips `frameBox`, read-only `__viewerDebug.modelCount()`, `#variant-label` element added to `index.html` inside the viewport and to the reserved elements list
    - _Requirements: 5.6, 5.7_

  - [x] 11.3 Add the optimized slot to `InspectorController` and `modelBinding.ts`
    - `attachOptimized` through `ParserSlot`, `getOptimized`, `clearOptimized`, `setVariant`, `getVariant`, `displayedScene`, `subscribePreview`
    - `open()` clears the optimized copy first, `dispose()` releases both, hidden model gets `releaseGpuResources`, `disposeObject3D` stays in the controller only
    - `bindModelDisplay` passes `keepCamera: true` for variant switches and `false` for new loads; selection cleared and "Frame selection" disabled while Optimized is shown
    - _Requirements: 5.6, 5.7, 5.9, 6.12_

  - [x]* 11.4 Write model lifetime tests
    - **Property 16: One rendered model, owned by the controller**
    - Additions to `src/modelLifetime.test.ts` with spies on `disposeObject3D` and `releaseGpuResources`, and a source scan that only `controller.ts` imports `disposeObject3D`
    - **Validates: Requirements 5.6, 5.7**

  - [x] 11.5 Wire the verify step and controller binding into the session
    - Size check, `analyzeGlb` and `preflightContainer` on the output, preview parse via `attachOptimized`, existing worker analysis of the output, semantic checks, comparison and `canDownload`
    - `bind(controller)` cancels and discards on any transition to `loading`
    - Optimize stays unavailable until the original's analysis is `done`
    - _Requirements: 5.1, 5.2, 5.5, 5.9, 6.12_

  - [x]* 11.6 Write tests for the verify step wiring
    - Output rejected by preflight or parse gives `failed` with no preview; new-model cancel releases the copy; download blocked on new validator errors or semantic change
    - Implemented in `src/optimize/verify.test.ts` (the verify step with fakes for the controller and the analysis, and the real analysis for the happy path)
    - _Requirements: 5.1, 5.5, 6.12, 7.2_

- [x] 12. Checkpoint - Core workflow complete without UI
  - Ensure all tests pass, ask the user if questions arise.

- [x] 13. Build the Optimize panel UI and grid layout
  - [x] 13.1 Add the panel markup and grid rows
    - `index.html`: `section#optimize` with the disclosure button, `aria-expanded="false"`, `aria-controls`, hidden body
    - `src/style.css`: fifth grid area `"optimize"` and `auto` row, `.optimize` rules, fixed open body height with scroll, mobile rule under 900 px
    - _Requirements: 2.1, 2.2, 2.3_

  - [x]* 13.2 Update layout CSS tests
    - Additions to `src/layoutCss.test.ts` for the `optimize` area, fifth `auto` row, `min-width: 0`, fixed (non-`max-height`) body height on desktop
    - _Requirements: 2.1_

  - [x] 13.3 Implement `src/ui/optimizePanel.ts`
    - Pure render of an `OptimizePanelModel` with `el`/`clear`: status line, dedup and prune checkboxes, texture table with Max_Dimension inputs and shared-image notes, results empty until each texture's resize completes, Optimize and Cancel buttons, `<progress>`, comparison, semantic list, Preview_Toggle radiogroup, download and discard, out-of-scope text note
    - Disabled with a message when no model is loaded or analysis is not done; resize disabled with the reason when capabilities are missing; field errors with `aria-invalid`; focus management
    - No simplification, UV repair or topology repair controls
    - _Requirements: 2.3, 2.4, 2.5, 2.6, 4.1, 4.8, 4.9, 4.10, 5.2, 5.3, 5.4, 5.5, 5.7, 6.5, 6.6_

  - [x] 13.4 Wire the panel in `src/main.ts`
    - Create the session and runner, bind to the controller, render on state changes, Preview_Toggle calls `setVariant`, download via Blob and `<a download>` with 10 s revoke, toast stating the copy was created in this browser and not uploaded
    - _Requirements: 2.3, 5.7, 5.8, 6.6, 6.7_

  - [x]* 13.5 Write panel tests
    - **Property 12: No reduction value before a texture's resize completes**
    - **Property 25: Actions are disabled without a ready model**
    - jsdom tests in `src/ui/optimizePanel.test.ts`: collapsed at start, `aria-expanded` toggling, native tab order, no out-of-scope controls, invalid input error
    - **Validates: Requirements 2.2, 2.3, 2.4, 2.5, 2.6, 4.10**

- [x] 14. Add browser checks
  - [x] 14.1 Generate the optimize sample and closed-form fixtures
    - `scripts/generate-samples.mjs` writes `public/samples/optimize-demo.glb` (about 200 KB, 1024 x 1024 compressible PNG, duplicate materials)
    - Add closed-form textures to `scripts/fixtures.mjs` (alpha ramp 256 x 128, normal-like, packed channels, 64 x 64 data map with alpha below 255, small baseline JPEG)
    - _Requirements: 7.3, 7.5_

  - [x] 14.2 Add the Samples menu entry and the read-only `__optimizeDebug` hook
    - Menu entry for the optimize sample in `src/main.ts` and `index.html`
    - `__optimizeDebug` exposing live worker count, live object URL count and state name under the same condition as `__viewerDebug`
    - _Requirements: 7.3_

  - [x] 14.3 Extend `scripts/check-dist.mjs` and `package.json` scripts
    - Fail if `dist/` contains `@img/sharp` or `ndarray-pixels-node`
    - Add a `verify:optimize` script entry
    - _Requirements: 3.1, 7.6_

  - [x] 14.4 Write `scripts/verify-optimize.mjs`
    - Uses `browserHarness.mjs`, offline with the canary server; reports each check as passed or failed with none skipped silently
    - Checks: initial collapsed state; keyboard expand and collapse with camera unchanged and viewer height at least 240 px at 600 px window height; run on the sample with progress and Cancel; Original/Optimized toggles with model count 1, camera and view mode unchanged, canvas not blank; download name and SHA-256 and URL revoke; tolerances against closed-form expectations; cancel leaves 0 live workers; opening another model cancels the run; unsupported-content refusal; no simplification, UV or topology controls; zero network requests; accordions never change viewer rect or camera
    - _Requirements: 7.3, 7.4, 7.5, 7.6_

- [x] 15. Checkpoint - Browser checks pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 16. Update documentation and notices
  - [x] 16.1 Update `docs/SAFETY.md`
    - Describe the Optimize workflow, its limits (the rows added in 4.1), the refusal of unsupported content, and out-of-scope items (geometry simplification, UV repair, topology repair)
    - _Requirements: 7.7_

  - [x] 16.2 Update `README.md`
    - Describe the Optimize workflow, per-texture resize, measured comparison, Original/Optimized preview, limits and out-of-scope items; note the pinned `@gltf-transform` versions and the recorded deviations
    - _Requirements: 7.7_

  - [x] 16.3 Update `docs/KIRO_CONTRIBUTIONS.md`
    - Record only what Kiro actually did for this feature: its spec workflow wrote the requirements, design and task documents, and the Kiro agent in the IDE session implemented the code, tests and scripts
    - List Kiro features not used (hooks, steering, MCP, powers, spec-task-execution if not used) and keep earlier milestones' labels unchanged
    - _Requirements: 7.8_

  - [x] 16.4 Regenerate third-party notices and the lockfile
    - Run `npm run notices` to refresh `THIRD_PARTY_NOTICES.md` for the three new packages and confirm `package-lock.json` is consistent
    - Do not publish, push or submit
    - _Requirements: 3.1, 7.9_

  - [x]* 16.5 Extend documentation tests
    - Additions to `src/docs.test.ts`: README and `SAFETY.md` mention the workflow, its limits and out-of-scope items; `KIRO_CONTRIBUTIONS.md` does not claim Kiro wrote code
    - _Requirements: 7.7, 7.8_

- [x] 17. Final checkpoint - Everything verified locally
  - Ensure all tests pass, ask the user if questions arise. Do not publish, push or submit.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP.
- Tasks 3.4, 6.5, 8.6, 8.7 and 14.4 are test-related but intentionally not optional, because Requirements 1.7, 7.1, 7.2, 7.3 and 7.4 require them.
- Each task references specific requirements for traceability; property sub-tasks name the property from the design.
- Spike results (tasks 1.1 to 1.5) may change the extension allow-list, tolerances and bundling tasks; update `design.md` first if they do.
- Documentation must attribute work accurately: specs from Kiro's spec workflow, implementation by the Kiro agent in this session, and no claim about Kiro features that were not used.
- Nothing in this plan publishes, pushes or submits the project.

## Implementation notes

- 1.5: re-upload after freeing GPU memory is verified by the browser checks (both models render after repeated toggles); no separate scratch script was written.
- 14.1: the closed-form textures (alpha ramp, packed channels, normal map with transparency, JPEG) are generated inside `scripts/verify-optimize.mjs` next to the expectations that use them; `scripts/fixtures.mjs` holds `buildOptimizeDemoGlb` and `buildTextureProbeGlb`.
- 6.2/8.3/13.4 include small additions not in the plan: `src/optimizeWiring.ts` holds the panel wiring so `main.ts` stays small.
- The semantic and download gate refuses a copy when any check is `changed` or `not-checked`, as design deviation D4 states.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.4"] },
    { "id": 2, "tasks": ["1.3", "1.5"] },
    { "id": 3, "tasks": ["3.1"] },
    { "id": 4, "tasks": ["3.2", "3.3"] },
    { "id": 5, "tasks": ["3.4"] },
    { "id": 6, "tasks": ["3.5", "4.1"] },
    { "id": 7, "tasks": ["4.2", "6.1"] },
    { "id": 8, "tasks": ["4.3", "6.2", "7.1", "7.5", "8.4"] },
    { "id": 9, "tasks": ["6.3", "7.2", "7.3", "7.6", "8.1", "10.1", "10.3", "11.1", "11.2"] },
    { "id": 10, "tasks": ["6.4", "6.5", "7.4", "7.7", "10.4", "11.3"] },
    { "id": 11, "tasks": ["8.2", "10.2", "11.4"] },
    { "id": 12, "tasks": ["8.3", "13.1"] },
    { "id": 13, "tasks": ["8.5", "13.2"] },
    { "id": 14, "tasks": ["8.6", "8.7", "8.8", "11.5", "13.3"] },
    { "id": 15, "tasks": ["11.6", "13.4", "13.5", "14.1"] },
    { "id": 16, "tasks": ["14.2", "14.3"] },
    { "id": 17, "tasks": ["14.4", "16.1", "16.2", "16.3", "16.4"] },
    { "id": 18, "tasks": ["16.5"] }
  ]
}
```
