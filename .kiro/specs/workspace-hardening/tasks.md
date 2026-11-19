# Implementation Plan: workspace-hardening

## Overview

Implementation language: TypeScript (existing project; Vitest, fast-check and jsdom are already installed). Scripts under `scripts/` stay `.mjs`.

Order of work: layout fix first (pure CSS, unblocks all browser checks), then the resource-safety modules with their tests alongside (limits, container gate, preflight, bounded loading, deadlines, disposal, reporting, context loss). After that come the dimension-line redesign, the header art, the browser verification extensions and the contest-readiness documents.

Nothing in this plan publishes, pushes, deploys or submits anything. Checkpoint tasks and the final summary stay local.

## Tasks

- [x] 1. Fix the desktop workspace layout
  - [x] 1.1 Rewrite the `.app` grid in `src/style.css` with named areas
    - Add `grid-template-areas: "top" "summary" "tabs" "work"`, `grid-area` on `.topbar`, `.summary`, `.mobile-tabs`, `.workspace`
    - Add `min-height: 0` and `min-width: 0` along the chain: `.app`, `.workspace`, `.panel`, `.tree`, `.tabpanel`, `.viewer-pane`
    - Make `.tree` and `.tabpanel` the only scroll containers (`overflow: auto`, `scrollbar-gutter: stable`, `overscroll-behavior: contain`); keep `.panel--inspector > .tabs` and `> .analysis` at `flex: none`
    - Set `.app { height: 100dvh; min-height: 600px }` and `.viewer-pane { min-height: 15rem }`; keep the mobile block (`height: auto`, 26 rem / 72 dvh Viewer, `display: block` workspace)
    - Confirm toolbar text contrast is at least 4.5:1 against its background
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.10, 1.11, 1.12_

  - [x]* 1.2 Write CSS structure test in `src/layoutCss.test.ts`
    - Read `src/style.css` as text; assert the four grid areas, the `grid-area` assignments and `min-height: 0` on each element of the sizing chain
    - _Requirements: 1.1, 1.3_

- [x] 2. Add hard limits, violations and abortable helpers
  - [x] 2.1 Create `src/safety/limits.ts` and `src/safety/violation.ts`
    - Define `HARD_LIMITS` (deeply frozen) with name, value, unit and rationale for all 13 limits, plus `limitValue` and `formatLimit`
    - Define `Violation`, `LimitExceededError`, `formatViolation` (names limit, value, max and "separate from the Budgets") and `rejectionReason`
    - Add one sentence to the Budgets dialog note in `src/ui/budgetsDialog.ts`: safety limits are fixed and separate; do not import `limits.ts` from `src/settings.ts`
    - _Requirements: 4.1, 4.2, 4.6, 5.5_

  - [x]* 2.2 Write property tests in `src/safety/limits.test.ts`
    - **Property 6: Hard limits cannot be changed by settings**
    - **Property 7: Rejection messages are complete**
    - **Validates: Requirements 4.1, 4.2, 4.6, 9.1**

  - [x] 2.3 Create `src/safety/abortable.ts` and `src/safety/deadline.ts`
    - `withDeadline`, `DeadlineError`, `AbortedError` with injectable timers; timer always cleared in `finally`
    - `resolveAnalysisDeadlineMs(search, base)` that can only shorten the deadline
    - _Requirements: 7.3, 8.1, 8.7_

  - [x]* 2.4 Write tests in `src/safety/deadline.test.ts` and `src/safety/abortable.test.ts`
    - **Property 18: The URL override can only shorten the deadline**
    - Examples with fake timers: deadline fires, outer abort, timer cleared on success and failure
    - **Validates: Requirements 8.7**

- [x] 3. Gate the container and add Preflight
  - [x] 3.1 Add the JSON-size gate and the `rejected` analysis kind
    - `src/glb.ts`: `parseGlbContainer(buffer, opts)` checks the JSON chunk length against `maxJsonBytes` before `TextDecoder`/`JSON.parse`; failure variant gains optional `violations`
    - `src/analysis.ts`: add `{ kind: 'rejected'; violations }`
    - `src/gltfParse.ts`: layer 2 also refuses `rejected` and oversized JSON
    - Keep existing `glb.test.ts` and `gltfParse.test.ts` passing
    - _Requirements: 6.1, 6.5, 4.5_

  - [x] 3.2 Create `src/safety/preflight.ts`
    - Implement `preflightGlb(json, byteLength, bytesOfImage, jsonBytes)` as pure code: file and JSON size, node count, iterative DFS with `Uint8Array` colours (cycle and depth), vertex/index/triangle sums with node reuse and `EXT_mesh_gpu_instancing`, header-only image sizes through `sniffImage`, per-texture-reference decoded bytes
    - Report `indeterminate` for KTX2, Basis, Draco, meshopt, unreadable image headers and missing or invalid counts; cap at 20 violations in `LimitName` order
    - Export a helper that builds `bytesOfImage` from `resolveBuffers` and `imageBytes`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.9, 6.10_

  - [x]* 3.3 Write property tests for estimates in `src/safety/preflight.test.ts`
    - **Property 10: Header-only image estimates**
    - **Property 11: Estimates equal declared totals and are checked against their limits**
    - **Validates: Requirements 4.5, 6.2, 6.3, 6.4, 6.5**

  - [x]* 3.4 Write totality and cycle tests in `src/safety/preflight.test.ts`
    - **Property 12: Preflight is total and does not allocate by declared size**
    - **Property 13: Node cycles terminate**
    - One example per Indeterminate cause: KTX2 image, Draco primitive, meshopt buffer view, unreadable image header, missing accessor count
    - **Validates: Requirements 6.6, 6.7, 6.9, 6.10, 12.5**

- [x] 4. Bounded loading in the controller
  - [x] 4.1 Create `src/safety/sampleSource.ts`
    - `sampleSource` and `readCapped`: `Content-Length` check before the body, stream byte count with reader cancel at the cap, abort signal support
    - Extend `FileSource` with optional `size` and `arrayBuffer(signal?)`
    - _Requirements: 5.3, 5.4_

  - [x]* 4.2 Write property test in `src/safety/sampleSource.test.ts`
    - **Property 9: Sample reads are capped**
    - Use a fake `fetch` returning a generated `ReadableStream`; no large allocation
    - **Validates: Requirements 5.3, 5.4**

  - [x] 4.3 Rework `src/controller.ts` for the size gate, one slot and deadlines
    - Add `rejected` state with `RejectionStage`; zero or non-finite size becomes `invalid`
    - Size gate before `arrayBuffer`; read through `withDeadline`; post-read length check; `analyzeGlb` then `preflightGlb` (also for `blocked`); parse through `withDeadline` with late-model release
    - Single load slot, one pending request, newest wins, burst coalescing via `drain()`; `stats` instrumentation; `dispose()` aborts and clears pending
    - Controller stays the only owner that releases models, each exactly once
    - Update `openFile` in `src/main.ts` call sites only as needed to keep types compiling (full wiring in task 8.2)
    - _Requirements: 5.1, 5.2, 5.5, 5.6, 6.1, 6.5, 6.6, 6.8, 7.1, 7.2, 7.3, 7.4, 7.5, 7.8, 7.9, 14.3_

  - [x]* 4.4 Write property test in `src/controller.safety.test.ts`
    - **Property 8: Oversized or invalid sizes never reach the reader or the parser**
    - Examples: forged image dimensions, forged accessor counts, deep graph, excessive instancing and many moderate textures each end in `rejected` with loader and decoder spies at zero calls; one example per Indeterminate cause (KTX2, Draco, meshopt, unreadable header, missing count)
    - **Validates: Requirements 5.1, 5.2, 5.6, 12.1, 12.3, 12.5**

  - [x]* 4.5 Write model-based test in `src/controller.concurrency.test.ts`
    - **Property 15: Newest request wins with one slot and exact release**
    - Deferred sources, abort spies, release counters; include the 20-calls-in-one-turn case
    - **Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5, 7.8, 12.4**

- [ ] 5. Analysis deadline, defence in depth and disposal
  - [x] 5.1 Add deadline timer and `retry()` to `src/analysisSession.ts`
    - `timed-out` state, `SessionOptions` (`deadlineMs`, `timers`), `expire()` terminates the worker, timer cleared on every non-running transition, `retry()` starts a new worker for the retained buffer, `reset()` drops the buffer
    - `bind` treats `rejected` like `invalid` (reset, no worker)
    - _Requirements: 8.1, 8.2, 8.4, 8.5, 8.6, 7.7_

  - [x]* 5.2 Write property test in `src/analysisSession.test.ts`
    - **Property 17: The analysis deadline always ends a run cleanly**
    - Fake timers and fake runner; also cover cancel, retry with a new worker, and late results ignored
    - **Validates: Requirements 8.1, 8.2, 8.4, 8.5, 8.6, 12.4**

  - [x] 5.3 Add preflight to `measureGlb` in `src/analysis/measure.ts`
    - Run `preflightGlb` after container parse and buffer resolution; on violation return all outcomes `ran: false` with the policy reason, never calling `decodeImage` or the validator
    - _Requirements: 6.1, 6.5, 6.6, 9.1, 9.3_

  - [x] 5.4 Close `ImageBitmap`s once in `src/dispose.ts`
    - Collect bitmaps from `texture.source.data` and `texture.image` into a `Set`, close after resources are disposed
    - _Requirements: 7.6_

  - [x]* 5.5 Write property test in `src/dispose.test.ts`
    - **Property 16: ImageBitmaps are closed once**
    - Stub `globalThis.ImageBitmap` with a `close` spy
    - **Validates: Requirements 7.6**

  - [ ]* 5.6 Write pipeline test in `src/safety/pipeline.test.ts`
    - **Property 14: Nothing decodes after a violation**
    - Loader, `decodeImage` and `validate` spies across controller and `measureGlb`
    - **Validates: Requirements 6.1, 6.5, 6.6, 6.7, 9.1**

- [x] 6. Checkpoint - Ensure all tests pass
  - Run `npm test` and `npm run build`; the existing 190 tests must still pass. Ask the user if questions arise.
  - _Requirements: 12.7, 14.6_

- [x] 7. Report skipped checks honestly
  - [x] 7.1 Update `src/inspection.ts` and `src/report.ts`
    - Handle `rejected` and `timed-out`; reasons "analysis timed out after N s" and "analysis cancelled"; `containerValid` and `external-references` for `rejected`
    - Add the File-group `resource-safety` check producing findings from violations
    - Add `'timed-out'` to `Inspection.analysis` and the report type (schema version stays 1); add the conservative-estimates limitation text
    - _Requirements: 8.3, 8.5, 8.8, 9.1, 9.2, 9.3, 9.4, 9.5, 14.2_

  - [x] 7.2 Update the UI for retry and rejection
    - `src/ui/inspectorView.ts`: `onRetryAnalysis`, "Run analysis again" button and timed-out/cancelled/failed text
    - `src/ui/summaryView.ts`: handle the new analysis status
    - `src/blockedExplanation.ts` (or a sibling): text for the rejected overlay showing limit name, value, max and "separate from the Budgets"
    - No repair or optimization controls
    - _Requirements: 4.6, 8.2, 8.6, 14.4_

  - [x]* 7.3 Write property test in `src/inspection.safety.test.ts` and extend `src/report.test.ts`
    - **Property 19: Skipped checks are never passes**
    - **Validates: Requirements 8.3, 8.5, 8.8, 9.1, 9.2, 9.3, 9.4**

- [ ] 8. Context loss and application wiring
  - [x] 8.1 Add context-loss handling to `src/viewer.ts` and a replay option to `src/modelBinding.ts`
    - `webglcontextlost` (`preventDefault`, stop loop, callback) and `webglcontextrestored` (rebuild PMREM environment, restart loop, callback); `frame` becomes a field; listeners removed in `dispose()`; `contextLost` getter
    - `bindModelDisplay(controller, viewer, { replay })` shows the current model immediately; Viewer still never disposes models
    - _Requirements: 10.1, 10.3, 10.5, 10.6, 7.9_

  - [x] 8.2 Wire everything in `src/main.ts` and `index.html`
    - Samples use `sampleSource`; picker and drop pass `size`; rejected overlay with Open GLB action; `AnalysisSession` created with `resolveAnalysisDeadlineMs(location.search)`; retry button wired
    - Add `#context-lost` status box with a "Recreate 3D view" button; `viewer` becomes `let` with `createViewer()` that disposes the old viewer and rebinds with `replay: true`
    - Findings, hierarchy and Export report stay usable during context loss
    - _Requirements: 4.6, 5.3, 8.6, 10.2, 10.4, 9.3_

  - [ ]* 8.3 Write context-loss test in `src/viewport/contextLoss.test.ts`
    - Fake canvas dispatching `webglcontextlost`/`webglcontextrestored` against a stub renderer: `preventDefault`, loop stopped and restarted, callbacks, listener removal on dispose
    - **Validates: Requirements 10.1, 10.3, 10.5**

- [x] 9. Checkpoint - Ensure all tests pass
  - Run `npm test` and `npm run build`. Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 12.7, 14.6_

- [x] 10. Redesign the dimension lines
  - [x] 10.1 Create the pure planner `src/viewport/dimensions.ts`
    - No Three.js import. Export `PLAN`, `AXIS_PRIORITY`, types, `formatDimension`, `estimateLabel`, `planDimensions`, `rectsIntersect`, `segmentIntersectsRect`, `segmentDistance`
    - 12 candidates (8 height, 2 width, 2 depth), hard filters, soft score with hysteresis, greedy assignment in height, width, depth order, deterministic tie-break on `candidateId`, `readout` text for omitted axes
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.10, 2.12_

  - [x]* 10.2 Write geometry property tests in `src/viewport/dimensions.test.ts`
    - **Property 1: Planned dimensions are well-formed and visible**
    - **Property 2: Labels and lines never collide**
    - **Validates: Requirements 2.1, 2.2, 2.5, 2.6, 2.7, 2.12**

  - [x]* 10.3 Add priority, precision and determinism tests to `src/viewport/dimensions.test.ts`
    - **Property 3: Omission follows priority**
    - **Property 4: Labels use one precision and the measured value**
    - **Property 5: Planning is deterministic**
    - **Validates: Requirements 2.3, 2.4, 2.5, 2.8, 2.10**

  - [x] 10.4 Create `src/viewport/dimensionOverlay.ts` with styles and markup
    - SVG with five lines per axis, one label per axis (keep class `bounds-label`), DOM diffing by rounded signature, `setVisible` state survives `setBounds`, `aria-hidden` and `pointer-events: none`
    - Add the readout chip to `index.html` (always laid out, `visibility: hidden` when empty) and `.dim-svg`/chip styles in `src/style.css`
    - _Requirements: 2.9, 2.11, 2.13_

  - [x]* 10.5 Write overlay tests in `src/viewport/dimensionOverlay.test.ts`
    - jsdom: toggle survives `setBounds`, layer is `aria-hidden`, DOM written only when the plan changes, omitted axes hidden, readout chip text
    - **Validates: Requirements 2.9, 2.13**

  - [x] 10.6 Integrate the overlay into `src/viewer.ts` and `src/main.ts`
    - Remove `Box3Helper`, `boundsHelper`, `boundsAnchors` and `updateLabels`; call `DimensionOverlay.update` from the render loop with `viewProjection` and camera position; `watchReserved` with `ResizeObserver` for toolbars, hint, selection label and chip; `frameBox` distance factor 1.3
    - Replace the `boundsAnchors` test in `src/viewport/viewport.test.ts` with a `projectToScreen` test; keep other viewport tests unchanged
    - _Requirements: 2.3, 2.6, 2.9, 2.10, 2.11, 2.12_

- [x] 11. Integrate the header artwork
  - [x] 11.1 Add `sharp` and the asset script
    - Run `npm install -D -E sharp` so the exact version is pinned; add `optimize-header-art` script to `package.json`
    - Create `scripts/optimize-header-art.mjs` (trim transparent margins, 1x at 44 px height and 2x at 88 px, WebP quality 82, fail at 150 KB or without alpha, print the 1x size)
    - Run it and commit the generated `public/assets/haunted-lab-header-1x.webp` and `-2x.webp`
    - _Requirements: 3.5, 3.7, 3.8_

  - [x] 11.2 Add header markup, scan line and build exclusion
    - `index.html`: `.header-art` slot with `alt=""`, `aria-hidden="true"`, `srcset`, real `width`/`height`; `src/style.css`: slot rules, 1280 px breakpoint, transition-only scan line, no motion for reduced-motion
    - Create `src/ui/headerScan.ts`; in `src/main.ts` set `--analysis-fraction` from the session subscription and remove the slot on image `error`
    - `vite.config.ts`: `removeSourceArtwork()` plugin; create `scripts/check-dist.mjs` and a `postbuild` npm script
    - Scan line stays neutral grey and text-free
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.6, 3.9, 3.10, 3.11, 3.12_

  - [x]* 11.3 Write property test in `src/ui/headerScan.test.ts`
    - **Property 20: The scan line follows the analysis state**
    - **Validates: Requirements 3.9, 3.10, 3.11**

  - [x]* 11.4 Write header checks in `src/docs.test.ts`
    - Both WebP files exist, are under 150 KB and have an alpha channel; `index.html` markup has `alt=""` and `aria-hidden`; CSP `img-src` allows `'self'`
    - **Validates: Requirements 3.4, 3.5, 3.12**

- [x] 12. Extend browser verification
  - [x] 12.1 Add fixtures to `scripts/fixtures.mjs`
    - Tiny GLB with an embedded PNG header declaring 20000 x 20000; helper that creates a sparse temp file of `maxFileBytes + 1` bytes and deletes it afterwards
    - _Requirements: 12.6_

  - [x] 12.2 Add layout, bounds and header checks to `scripts/verify-browser.mjs`
    - Layout at 1440x900, 1280x720, 1024x600 and 390x844: open and close every Accordion, switch tabs, Viewport rectangle within 2 px, `#object-tree` and active `.tabpanel` scroll while the page does not, Viewport at least 240 px tall at 1024x600 and 340 x 400 on mobile, camera unchanged via `window.__viewerDebug` (dev or `?debug=1` only)
    - Bounds labels inside the Viewport, not overlapping each other or Reserved Regions, repeated after orbit, resize and Frame selection; update expected text to `W 0.600 m`, `H 0.740 m`, `D 0.600 m`
    - Header art visible at 1440 and hidden at 1024, no clipped header control, scan line only while `data-analysis="running"`
    - Screenshots to `verify-output/`
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 2.12, 3.2, 11.1, 11.2, 11.3, 11.4, 11.5, 11.6_

  - [x] 12.3 Add safety checks to `scripts/verify-browser.mjs`
    - Oversized sparse file: read-method call counters stay 0 and the overlay names `maxFileBytes` (report as skipped, not faked, if the harness cannot attach the file)
    - Forged header GLB: `createImageBitmap` called 0 times, overlay names `maxImageSide`
    - `?analysisDeadlineMs=1` timeout with banner and Not checked reasons, then recovery without the parameter
    - 20 sample clicks in one call end on the last sample with one `/samples/` request
    - Context loss via `WEBGL_lose_context` (skipped with a note when unavailable)
    - _Requirements: 5.2, 7.8, 8.2, 8.3, 8.6, 10.2, 10.3, 12.1_

- [x] 13. Contest-readiness documents
  - [x] 13.1 Write `docs/SAFETY.md` and update `README.md`
    - Main-thread stages, worker scope, statement that a Web Worker alone does not protect main-thread parsing or GPU memory, limit table (value and rationale), cooperative deadlines, conservative-estimate disclaimer
    - README: link to the safety doc, new test count, new Verification Script check count, remaining limitations, any check not run, header art command (`npm run optimize-header-art`), traceability table
    - _Requirements: 3.7, 4.3, 4.4, 4.5, 14.1, 14.5_

  - [x] 13.2 Add the MIT license and notices
    - Create `LICENSE` (MIT, holder "GLB Inspector contributors") and set `"license": "MIT"` in `package.json`; this follows the owner's explicit request, and the choice stays listed as `needs owner decision`
    - Create `scripts/generate-notices.mjs` with `--check`, add `notices` npm script, generate `THIRD_PARTY_NOTICES.md` (direct production dependencies with pinned version and license, three.js, `gltf-validator`, Khronos components, provenance of the Source Artwork, the header derivative and sample GLBs with "owner to confirm" where unprovable)
    - _Requirements: 13.3, 13.4, 13.5, 13.6_

  - [x] 13.3 Write `docs/KIRO_CONTRIBUTIONS.md` and `docs/SUBMISSION_CHECKLIST.md`
    - Contribution record: original `.kiro/specs/glb-inspector/` by Kiro; Amendments A and B, later tasks and all source under `src/` and `scripts/` by Codex; this spec by Kiro; no non-Kiro work described as Kiro work
    - Checklist: public GitHub repository with visible OSI license, `/.kiro` committed and not gitignored, public working URL, YouTube demo under 3 minutes, written write-up of Kiro usage, deadline December 4, 2026 2:00 PM PT; status per item (done, not done, needs owner decision); outstanding deliverables; statement that the full Official Rules page could not be read and the owner must confirm; result of the `.gitignore` check
    - Do not publish, push, deploy or submit anything
    - _Requirements: 13.1, 13.2, 13.7, 13.8, 13.9, 13.10, 13.11_

  - [x]* 13.4 Add document checks to `src/docs.test.ts`
    - `.gitignore` has no `.kiro` rule; `package.json` `license` equals the SPDX id in `LICENSE`; the limit table in `docs/SAFETY.md` matches `HARD_LIMITS`; `node scripts/generate-notices.mjs --check` logic is not stale
    - **Validates: Requirements 4.4, 13.3, 13.10**

- [x] 14. Final checkpoint - Ensure all tests pass
  - Run `npm test`, `npm run build` and `node scripts/verify-browser.mjs` where a Chrome or Edge is available; state any check not run. Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 12.7, 14.5, 14.6_

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP
- Each task references specific requirements for traceability
- Checkpoints ensure incremental validation
- Property tests validate the universal correctness properties from the design; unit and example tests cover wiring and failure paths
- Fixtures are tiny synthetic buffers with forged headers; no test allocates memory in proportion to a declared dangerous size
- Layout (task 1) and safety (tasks 2 to 9) come first, as requested; dimension lines, header art, browser checks and documents follow
- This plan does not publish, push, deploy or submit anything

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "2.3"] },
    { "id": 1, "tasks": ["1.2", "2.2", "2.4", "3.1"] },
    { "id": 2, "tasks": ["3.2", "4.1", "5.4"] },
    { "id": 3, "tasks": ["3.3", "4.2", "4.3", "5.3", "5.5"] },
    { "id": 4, "tasks": ["3.4", "4.4", "4.5", "5.1", "5.6", "7.1"] },
    { "id": 5, "tasks": ["5.2", "7.2", "7.3", "8.1"] },
    { "id": 6, "tasks": ["8.2", "8.3"] },
    { "id": 7, "tasks": ["10.1", "11.1"] },
    { "id": 8, "tasks": ["10.2", "10.4"] },
    { "id": 9, "tasks": ["10.3", "10.5", "10.6"] },
    { "id": 10, "tasks": ["11.2"] },
    { "id": 11, "tasks": ["11.3", "11.4", "12.1"] },
    { "id": 12, "tasks": ["12.2", "13.1", "13.2", "13.3"] },
    { "id": 13, "tasks": ["12.3", "13.4"] }
  ]
}
```

## Codex implementation notes

- Ticked only after the work was done and verified by tests or the real-browser run (see README, What was verified).
- **5.6 not ticked:** no separate pipeline spy file was written; the same assertions (loader, parser and worker never called after a violation) are in src/controller.safety.test.ts and in the browser run.
- **8.3 not ticked:** no fake-renderer test was written. Context loss is verified in the real browser (WEBGL_lose_context: notice, restore, and Recreate 3D view). Because 8.3 and 5.6 are open, parent tasks 5 and 8 stay open.
- **Deviation:** measureGlb refuses only on exceeded limits (not indeterminate estimates) because it never decodes Draco, meshopt or KTX2 data; the controller still refuses those for the 3D preview.
- **Deviation:** .mjs browser checks live in scripts/hardeningChecks.mjs, called from erify-browser.mjs.
