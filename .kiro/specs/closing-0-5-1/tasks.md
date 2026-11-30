# Implementation Plan

## Overview

Fix the texture-identity marker collision and three texts in "What was done", test-first, then run the full unit suite, typecheck and build.

## Tasks

- [x] 1. Collision-free texture-identity marker
  - [x] 1.1 Write the failing regression with the real engine (owner's repro) and a `markerKeyFor` unit test
    - In `src/optimize/transform/textureIdentity.test.ts`; confirm it fails on the current code
    - _Bug_Condition: an input material already has `extras.__glbInspectorMaterial` while identities are recorded_
    - _Requirements: 1.1, 1.2, 2.3_
  - [x] 1.2 Add `markerKeyFor`, pass the key to `markMaterials` and `restoreTextureIdentities`, restore only marked materials
    - Fail with "internal marker mismatch" for a value that is not a marked index
    - _Requirements: 2.1, 2.2, 3.1, 3.2_
  - [x] 1.3 Confirm the regression and the existing textureIdentity, closing and verify tests pass
    - _Requirements: 2.3, 3.1, 3.2, 3.3_

- [x] 2. Texts in "What was done"
  - [x] 2.1 Write failing tests for the three texts
    - _Requirements: 1.3, 1.4, 1.5_
  - [x] 2.2 `copyWritten` in `explainResult`, cleanup-aware labels in `planBudgetCandidates`, `endSentence` for attempt lines; wire `copyWritten: false` and the cleanup flag
    - _Requirements: 2.4, 2.5, 2.6, 3.4, 3.5_

- [x] 3. Checkpoint: run all unit tests, `tsc --noEmit` and the build; update CHANGELOG and version
  - _Requirements: 3.3, 3.6_

## Notes

- No feature changes. The export gate and the budget-mode guarantees stay as they are.
- Browser suites are not affected by the marker change for files without the key; the owner tests in the browser.