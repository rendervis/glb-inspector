# Implementation Plan: destination-ready (0.6.0)

## Overview

Built in the order of the requirements: first the profiles and the budgets that everything else reads, then the verdict and the inspector context, then the real reduction steps, each behind the expected-change manifest, and last Edit mode. Each group ends with a checkpoint: all unit tests, `tsc --noEmit` and the build. The browser scripts are updated with each group; the owner runs them.

## Tasks

- [x] 1. Checkpoint before changes and version
  - Copy the project to `GLB-Inspector-checkpoints/v8.0-pre-destination` (without node_modules, dist, verify-output)
  - Set the version to 0.6.0-dev in package.json, package-lock and src/version.ts
  - _Requirements: 10.1_

- [x] 2. Destination profiles in Budgets
  - [x] 2.1 Profile data and types
    - `src/profiles/types.ts`, `src/profiles/data.ts` with Amazon, Shopify, Web and mobile AR and Custom: budgets, budget origin, floor default, allowed image types and compression, rules with kind, source URL and read date
    - Unit test: every rule has a source or is marked tool-recommendation; every published value has a source
    - _Requirements: 1.1, 1.5, 1.6_
  - [x] 2.2 Persist the destination
    - `settings.ts`: `loadDestination`, `saveDestination` (`{ id, basedOn? }`), default Custom; invalid stored values fall back to Custom
    - Property test: picking a profile then editing a budget gives `custom` based on that profile, and the stored budgets equal the dialog values
    - _Requirements: 1.2, 1.3, 1.4_
  - [x] 2.3 Budgets dialog: Destination field and rule list
    - `index.html`, `budgetsDialog.ts`: select above the fields, "Custom (based on X)" after an edit, rule list with kind, source link and read date, "tool recommendation" labels
    - `main.ts`: apply a picked profile through the existing change path (no reload, no re-analysis)
    - UI tests in jsdom
    - _Requirements: 1.1, 1.2, 1.3, 1.5, 1.6_

- [x] 3. Budgets drive Reduce file size
  - [x] 3.1 Run planner
    - `src/optimize/runPlan.ts`: base caps from the largest-side budget and Advanced overrides, base steps, `originalMeetsAll`, size ladder of at most three steps not below the floor, labels from the real operations
    - Property test (Property 6)
    - _Requirements: 2.2, 2.3, 2.4, 2.6_
  - [x] 3.2 Session and wiring use the planner
    - Remove `StripOptions.budget`, the checkbox and the Maximum file size field; the target comes from Budgets; the floor default from the profile
    - Keep: start from the original, stop at the first verified copy under the target, one deadline, one memory estimate, Cancel
    - Update the existing budget, closing and session tests to the new inputs
    - _Requirements: 2.1, 2.2, 2.4, 2.6_
  - [x] 3.3 Strip: target line and Edit budgets
    - "Target: X from Budgets (Profile)" with a button that opens the dialog; Resize dropdown replaced by "Lowest allowed texture resolution"
    - Update `optimizeStripModel`, `optimizeStrip` and their tests
    - _Requirements: 2.3, 2.5, 10.5_

- [x] 4. Checkpoint: unit tests, tsc, build; update verify-optimize and verify-e2e for the removed checkbox
  - _Requirements: 2.1, 2.6_

- [x] 5. Facts and verdict
  - [x] 5.1 Facts the rules need
    - `src/profiles/facts.ts`: texture square and power of two, smallest side, MIME and data: URI, BaseColor and metallicRoughness per material, animations, cameras, lights, extensions used, UV set count, placement (minY, base centre, within 1 cm), double-sided
    - Unit tests on the bundled fixtures and crafted JSON
    - _Requirements: 3.4_
  - [x] 5.2 Rule evaluation and verdict
    - `src/profiles/evaluate.ts`: pass, fail or unknown per rule with value and limit; `verdictOf`
    - Property test (Property 1); the bundled samples pinned against each profile
    - _Requirements: 3.1, 3.2, 3.3_
  - [x] 5.3 Verdict in the inspector and the strip
    - New check group "Destination: <profile>" in `inspection.ts`; verdict line at the top of Issues with the "published rules read on <date>; the platform decides" note
    - Strip result: "Original: <verdict> → Copy: <verdict>"
    - _Requirements: 3.1, 3.3, 3.5, 3.6_

- [x] 6. Inspector follows the model on screen
  - [x] 6.1 Context from the Original / Optimized choice
    - `main.ts`: build state, analysis (verification measurements), source and verdict of the copy when Optimized is chosen; clear the selection on switch
    - Replace `ORIGINAL_CONTEXT_NOTE` with "Showing data for: Original file / Optimized copy"
    - _Requirements: 4.1, 4.2, 4.3, 4.5_
  - [x] 6.2 Locate on the copy
    - Use the copy's scene index; "This item is not in the optimized copy." when nothing matches
    - Tests: counts and contents of the three tabs change on switch; Locate on a target that exists only in the original
    - _Requirements: 4.4_

- [x] 7. Reports
  - [x] 7.1 JSON report: destination, verdict and copy
    - Extend `report.ts` and its schema test
    - _Requirements: 5.3_
  - [x] 7.2 Printable HTML report
    - `src/reportHtml.ts`: pure, escaped, no scripts, inline CSS; viewer screenshot only when a view is drawing
    - Export report menu: JSON and HTML, exporting the model the tabs show
    - Tests: no `<script`, a hostile material name stays text, copy section present when a copy exists
    - _Requirements: 5.1, 5.2, 5.3, 5.4_

- [x] 8. Checkpoint: unit tests, tsc, build; browser scripts for profiles, verdict, inspector switch and HTML export
  - _Requirements: 1, 3, 4, 5_

- [x] 9. Expected-change manifest
  - [x] 9.1 Replace `ResizeManifest` with `ExpectedChanges`
    - `semantics.ts`: images with MIME type, geometry entries with tolerance, placement, compression; new extensions accepted only when listed
    - Existing semantics, verify and closing tests keep passing unchanged in behaviour
    - _Requirements: 10.2_
  - [x] 9.2 Property test: an unlisted change always blocks export
    - Crafted copies: moved non-root node, changed material value, extra extension, image bytes not in the manifest (Property 2)
    - _Requirements: 6.5, 8.3, 9.4, 10.2_

- [x] 10. Texture re-encoding
  - [x] 10.1 Tolerance metrics and roles
    - `src/optimize/reencode.ts`: roles from material slots and alpha mode; colour, normal, ORM, MASK and BLEND metrics; choice of the smallest passing candidate
    - Property test (Property 5), including a normal map whose JPEG must be refused
    - _Requirements: 6.3_
  - [x] 10.2 Encode jobs in the resize worker
    - Candidate formats and qualities; WebP only when the browser really returns `image/webp`; resize and encode in one step
    - _Requirements: 6.1, 6.2_
  - [x] 10.3 WebP and MIME changes in the transform
    - Register `EXTTextureWebP` (required, no fallback) when WebP is written; set MIME types; add to supported extensions with a round-trip fixture
    - _Requirements: 6.1, 6.5_
  - [x] 10.4 Per-texture result in the strip and the explanation
    - Format and bytes before and after, measured error, or the reason it was kept
    - Real-engine test on the lounge chair: smaller file, all proof items preserved
    - _Requirements: 6.4_

- [x] 11. Checkpoint: unit tests, tsc, build; browser script for a Create run with re-encoding
  - _Requirements: 6_

- [x] 12. Compressed geometry
  - [x] 12.1 Dependencies, bundling and CSP
    - Add `meshoptimizer` and `draco3dgltf`; copy the Draco `.wasm` into `dist/`; add `'wasm-unsafe-eval'` to `script-src`; update `check-dist` and `SAFETY.md`; regenerate notices
    - _Requirements: 7.1, 10.3_
  - [x] 12.2 Preflight bound for compressed geometry
    - Draco from the accessor counts, Meshopt from `count × byteStride`; refuse over the limits
    - Property test: the bound is at least the decoded size (Property 7)
    - _Requirements: 7.2_
  - [x] 12.3 Decompress worker and controller
    - Worker writes a plain GLB; controller keeps the original bytes for identity and download and uses the plain bytes for preview, analysis and comparison; info finding "Geometry is stored compressed"
    - _Requirements: 7.1_
  - [x] 12.4 Writing Draco and Meshopt
    - Transform step last, only when the profile allows it; quantization recorded in `ExpectedChanges`
    - _Requirements: 7.3, 7.5_
  - [x] 12.5 Verifying a compressed copy
    - Decompress before analysis; same triangle count; deviation within the quantization tolerance; UV and normal within their step; failure blocks export
    - Real-engine round trips of the lounge chair with both codecs
    - _Requirements: 7.4_

- [x] 13. Checkpoint: unit tests, tsc, build; browser script that reopens a compressed download
  - _Requirements: 7_

- [x] 14. Placement fixes
  - [x] 14.1 Placement math
    - `src/optimize/placement.ts`: unit candidates, floor and centre offset, TRS and matrix roots, refusals for animated roots and skins outside the roots
    - Property test (Property 3)
    - _Requirements: 8.1, 8.2, 8.3_
  - [x] 14.2 Transform step, manifest and verification
    - Write root transforms; `ExpectedChanges.placement`; verification confirms resting on Y=0 and centred within 1 cm
    - _Requirements: 8.3, 8.4_
  - [x] 14.3 Strip choices
    - "Place on floor and centre" and unit candidates with the resulting dimensions; never preselected
    - _Requirements: 8.1, 8.2, 8.5_

- [x] 15. Shape-preserving simplification
  - [x] 15.1 Shape deviation
    - `src/optimize/shapeDeviation.ts`: area-uniform sampling both ways, grid nearest-triangle, max and 99th percentile
    - Tests on analytic meshes with known distances
    - _Requirements: 9.1, 9.4_
  - [x] 15.2 Per-primitive simplification
    - `src/optimize/simplify.ts`: `simplifyWithAttributes` with normals and UVs, `LockBorder`, binary search on the measured deviation in world units
    - Property test (Property 4) on a dense fixture
    - _Requirements: 9.1, 9.3_
  - [x] 15.3 Triangle budget in the run
    - Pick meshes by triangles removed per millimetre; stop at the budget or the limit and say so; `ExpectedChanges.geometry`; verification measures again and blocks above the limit
    - _Requirements: 9.2, 9.4_

- [x] 16. Checkpoint: unit tests, tsc, build; browser script for placement and simplification
  - _Requirements: 8, 9_

- [x] 17. Edit mode
  - [x] 17.1 Simplify worker for live preview
    - Returns index arrays and the measured deviation for one mesh or the whole model; cancellable; debounced 150 ms
    - _Requirements: 9.5_
  - [x] 17.2 Edit detail panel
    - `src/ui/editDetail.ts`: slider 100 % to 5 %, Whole model or Selected part, triangle count and deviation; in-place `setIndex` on the copy; label "Edit preview, not verified"; Download disabled
    - Apply runs Create with the ratios; Discard restores the previous state; the original is never changed
    - _Requirements: 9.5, 9.6, 10.1, 10.5_

- [x] 18. Final checkpoint
  - All unit tests, `tsc --noEmit`, the build; browser scripts updated for every new flow
  - Version 0.6.0; CHANGELOG, README (features, limits, what was verified), SAFETY (CSP, decoders, new limits), KIRO_CONTRIBUTIONS
  - Checkpoint `GLB-Inspector-checkpoints/v8.1-destination`
  - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5_

## Notes

- No push, deploy or submission; the owner does those and runs the browser checks.
- Out of scope: UV unwrapping or repacking, texture re-baking, quads, USDZ, a backend.
- Every new step fails closed and is listed in `ExpectedChanges`; anything unlisted blocks export.
## Task Dependency Graph

Tasks in the same wave touch different files and can run in parallel.

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1"] },
    { "id": 2, "tasks": ["2.2", "5.1"] },
    { "id": 3, "tasks": ["2.3", "3.1", "5.2"] },
    { "id": 4, "tasks": ["3.2"] },
    { "id": 5, "tasks": ["3.3"] },
    { "id": 6, "tasks": ["4"] },
    { "id": 7, "tasks": ["5.3"] },
    { "id": 8, "tasks": ["6.1"] },
    { "id": 9, "tasks": ["6.2", "7.1"] },
    { "id": 10, "tasks": ["7.2"] },
    { "id": 11, "tasks": ["8"] },
    { "id": 12, "tasks": ["9.1"] },
    { "id": 13, "tasks": ["9.2", "10.1", "14.1", "15.1"] },
    { "id": 14, "tasks": ["10.2", "12.1"] },
    { "id": 15, "tasks": ["10.3"] },
    { "id": 16, "tasks": ["10.4"] },
    { "id": 17, "tasks": ["11"] },
    { "id": 18, "tasks": ["12.2"] },
    { "id": 19, "tasks": ["12.3"] },
    { "id": 20, "tasks": ["12.4"] },
    { "id": 21, "tasks": ["12.5"] },
    { "id": 22, "tasks": ["13"] },
    { "id": 23, "tasks": ["14.2", "15.2"] },
    { "id": 24, "tasks": ["14.3"] },
    { "id": 25, "tasks": ["15.3"] },
    { "id": 26, "tasks": ["16"] },
    { "id": 27, "tasks": ["17.1"] },
    { "id": 28, "tasks": ["17.2"] },
    { "id": 29, "tasks": ["18"] }
  ]
}
```
