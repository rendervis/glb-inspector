# Who did what: Kiro, Codex and the owner

This record exists so the project never claims Kiro work that was not Kiro's, and never hides Kiro work that was. If something is not listed under "Kiro", assume it was not.

## A note on the names

Earlier milestones were recorded here and in the specs with the label **Codex** for work done after Kiro's original spec; that was the owner's convention at the time. For the **optimize-copy-workflow** milestone the owner stated that the agent implementing the code in this IDE session is Kiro. This document therefore records that milestone's implementation as the Kiro agent's work. The labels of earlier milestones were **not** rewritten, because this repository cannot show who wrote them; the owner should confirm how those should be credited before the project is submitted.

## Kiro: spec workflow (sub-agent `fast-task-workflow`)

| Output | Where | Notes |
| --- | --- | --- |
| Original Quick Spec: requirements, design, tasks, `.config.kiro` | `.kiro/specs/glb-inspector/` | Text preserved. Later additions are marked as amendments inside the files. |
| Hardening spec: requirements (14), design with 20 correctness properties, tasks (14 top-level) | `.kiro/specs/workspace-hardening/` | Produced by Kiro's `requirements`, `design` and `tasks` phases. |
| Optimize-a-copy spec: requirements (7), design (25 correctness properties, 10 recorded deviations), tasks (17 top-level, 55 sub-tasks, dependency graph) | `.kiro/specs/optimize-copy-workflow/` | Produced by the `clarify`, `requirements`, `design`, `tasks` and `review` phases. The design phase read the real code and the published `@gltf-transform` 4.5.1 packages and found that `textureResize` is not exported by `functions`, that `sharp` is a regular dependency of `ndarray-pixels`, and that `dedup`/`prune` defaults would merge differently named materials and delete empty nodes and UV sets. The review phase found four gaps in `tasks.md` (required tests marked optional, a property with no test, a missing `#variant-label` element) and fixed them. |

Kiro's specs decided the shape of the safety design (separate hard limits, Preflight, one load slot, analysis deadline, context-loss handling), the dimension-line planner rules, the header-art constraints, the parser-slot design, the Transform_Module boundary and allow-list, the resize hazards and tolerances policy, and the preview/ownership model. The implementation follows them; where it deviated, the deviation is recorded below.

## Kiro: implementation in the IDE session (optimize-copy-workflow)

Written, run and fixed by the Kiro agent, task by task as listed in `.kiro/specs/optimize-copy-workflow/tasks.md` (ticked only after the work was done and verified):

- `src/parserSlot.ts` and the controller changes, and the regression tests that measure the maximum number of simultaneously active underlying parsers (including a mutation check: making the slot release on cancel makes five of those tests fail).
- `src/optimize/transform/` (the reusable Transform_Module and its refusal scan), `resample.ts`, `resizeCore.ts`, `textureUsage.ts`, the two workers, the runner, `session.ts`, `semantics.ts`, `compare.ts`, `verify.ts`, `budget.ts`, `resources.ts`, `fileName.ts`.
- The controller's second owned model slot, `releaseGpuResources`, the viewer's keep-camera option, `ui/optimizePanel.ts`, `optimizeWiring.ts`, the layout and CSS.
- The fixtures, the sample, the unit/property/jsdom tests, `scripts/verify-optimize.mjs`, and these documents.
- The verification spikes (API names, determinism, canvas round-trip measurement in Chrome 157) with their outcomes recorded in the design.

## Kiro: completion run against the v5 audit (version 0.3.0)

An external code audit (GLB-Inspector-v5-audit.md, supplied by the owner) listed findings A1-A2 (import safety), B1-B4 (optimization preservation and export), C1-C3 (the Create optimized copy experience) and D (remaining diagnostics and final UI). The two regression test files it referred to were **not present in the workspace**, so each reproduction was re-created from the audit text in `src/safety/preflight.audit.test.ts` and `src/optimize/audit-regressions.test.ts`. All of the following was implemented, run and fixed by the Kiro agent in the IDE session, directly (no spec workflow run for this part):

- A1/A2: Preflight bounds every accessor the loader may allocate and checks the whole node graph (every scene and every node).
- B1-B4: dedup no longer merges materials or meshes; the preservation checks were rewritten around resolved relationships and fail closed; validator errors are compared by occurrence and location; export eligibility is enforced by the session.
- C1-C3 and the panel: effective-plan gating of Create, one explicit lifecycle for the previous copy, automatic display of a verified copy, "No changes made" with reasons, a sticky action bar, "Download started".
- Gate 4: the preservation comparison runs in a cancellable worker with memoized digests.
- D: bounded surface diagnostics (winding, open/non-manifold edges, UV overlap, texel density, part intersections) as review items with evidence and targets.
- The lounge chair sample (original procedural content), `scripts/verify-e2e.mjs`, the documentation updates and the version checkpoints.

The audit itself is the owner's/reviewer's work, not Kiro's.

## Owner and Kiro: reference-ui-finish (version 0.4.0)

**Owner.** Supplied the UI/UX reference image (a design concept; its numbers are illustrative, not measurements) and the direction: local-only state behind a SOLID storage seam, and a simplified, automatic optimize section that shows real capabilities, real results and a download.

**Kiro (the Kiro agent in this IDE session).** Wrote the spec in `.kiro/specs/reference-ui-finish/` (requirements, design, tasks) and implemented it directly:

- The settings repository seam, so UI state is stored through an interface and stays local.
- The optimize strip: an automatic estimate, Preview optimization, a measured results table and an Advanced disclosure.
- No-change detection, so an optimization that changes nothing says so.
- Compact issue cards with Locate, Resize options and Inspect normals actions.
- Height-first dimension labels, an axis gizmo and the purple selection outline (the outline was already that colour), plus camera checks.
- A visual pass over the layout, the test-suite updates and a flipped-face fixture.

Earlier "Codex" labels were left as they were.

## Owner and Kiro: audit fixes and the Reduce file size flow (version 0.5.0)
**Owner.** Supplied the 0.4.0 audit (the four engine findings, the compatibility findings and the UX findings) and the direction for the flow: "Inspect furniture models. Reduce file size. Preserve configurable parts.", an automatic cleanup, a measured result and an optional file-size budget.
**Kiro (the Kiro agent in this IDE session).** Implemented the audit fixes and the flow directly, step by step, with a folder checkpoint before each step: the aggregate part-intersection budget, coverage for unreadable parts, the texture-transform scale in texel density, variant-aware unused materials, MAT4 and data: URI comparison, labelled estimates, keyboard tree focus and the original/copy labelling; then the Reduce file size strip, the file-size budget workflow in the optimize session, the size breakdown and the preservation proof, with regression tests and updates to the three browser scripts.
The audit text itself is the owner's work. Earlier "Codex" labels were left as they were.
## Owner and Kiro: closing round (version 0.5.1)
**Owner.** Supplied the 0.5.0 review (findings F1 to F4) and asked for a closing round without new features.
**Kiro (the Kiro agent in this IDE session).** Reproduced each finding before fixing it (unit tests that failed on 0.5.0, and the browser script run against the 0.5.0 build), fixed the budget workflow (F1, F2), the size breakdown (F3) and the texts (F4), and ran the whole flow on a real furniture model (the CC0 SheenChair). That run found that texture names were lost by the library on every rewrite (the verification blocked the copy); the transform now carries them over.

## Owner and Kiro: destination-ready (version 0.6.0)
The spec `destination-ready` (`.kiro/specs/destination-ready/`: requirements, design, 18 top-level tasks with checkpoints) was written with Kiro's spec workflow. Each task was executed by Kiro's `spec-task-execution` sub-agent, one task (or one group of tasks on separate files) at a time, with the main agent reviewing each report before marking the task done: destination profiles and the verdict, budgets that drive Reduce file size, the inspector that follows Original / Optimized, the JSON v2 and HTML reports, the expected-change manifest, texture re-encoding, Draco and Meshopt, placement and unit fixes, shape-preserving simplification and Edit mode. Unit and property tests were written with each task and the browser scripts were updated by the agent. The agent then ran every browser suite in headless Chrome (28 November 2026, software WebGL). The run found two product problems, which were fixed: Edit detail pushed Download out of the visible strip at 1024x600, and a compression that made the file larger was kept. It also found script defects (texts the app does not render, a whole 13 MB download in one DevTools reply). After the fixes every suite passed. The owner still decides what is published.

## Owner and Kiro: editor-ux-fixes (version 0.6.1)
The owner listed ten problems found in a review of 0.6.0. The spec `editor-ux-fixes` (`.kiro/specs/editor-ux-fixes/`: requirements, design, tasks) was written with Kiro's spec workflow (clarify, requirements, design, tasks, review). Each task was executed by Kiro's `spec-task-execution` sub-agent, one task at a time, with the main agent reviewing each report. After the browser suites ran, an interactive check drove the running app (headless Chrome with software WebGL) and read every screenshot; it found 15 defects, which were fixed with regression tests. The owner still decides what is published.

## Deviations from the Kiro spec, decided during implementation
- **Texture names and extras are restored after the library writes the file** (v0.5.1): a small post-write step in the Transform_Module, because glTF-Transform has no texture object. Found on a real model, not in the spec.
- **Budget mode is a plan inside the existing session** (v0.5.0): `OptimizeSession.start` accepts an ordered list of candidates and runs them in one run, instead of a second session class, so the single deadline, the single meter, cancel and release stay in one place.
- **Cleanup defaults changed** (v0.5.0): sharing duplicate payloads is now on by default and the Cleanup dropdown is gone (the switches are in Advanced), so the same lounge chair run measures 445.4 KiB instead of 457.9 KiB.

- **Per-texture Result column in Advanced** (v0.4.0). Added so the reason a texture resize was skipped stays visible after the strip was simplified.
- **Two hardening checks expect one more worker.** The resize probe now starts on page load, so the worker-count expectations in those checks were raised by one.
- **The gizmo is reserved inside `Viewer`**, not in `main.ts`: it is added to the `reserved` set there.
- **`changeText` shows `-<0.1%`** for changes smaller than 0.1%, instead of a rounded `0%` or `-0.0%`.
- **The zoomed-in optimized view was not a bug.** It came from how the test script framed the camera; no product change was made.

- **`prune` also lists `PRIMITIVE` and `PRIMITIVE_TARGET`.** The design listed only accessors, meshes, materials and textures. A real run showed that the orphaned primitives of a removed mesh kept its material alive, so an unreferenced material was not removed. Only primitives with no parent mesh are affected.
- **dedup shares only accessor and image payloads** (v0.3.0, audit B1). The optimize-copy-workflow design allowed MATERIAL and MESH dedup with `keepUniqueNames: true`; that still merged equal materials with an equal name or no name, which would couple separately configurable parts.
- **`measureGlb` refuses only on exceeded limits**, not on indeterminate estimates (carried over from the hardening milestone).
- **Tolerances come from a measurement**, not from the design's starting values: PNG alpha exact, colour under transparency bounded after weighting by alpha, JPEG bounded by its mean error (`src/optimize/resizeTolerances.ts`).
- **License.** Kiro's earlier design says not to choose a license on the owner's behalf. The owner asked for one, so `LICENSE` (MIT, holder "GLB Inspector contributors") was added; the choice remains an owner decision in `docs/SUBMISSION_CHECKLIST.md`.

## Kiro features that were NOT used

- Kiro hooks, steering files, MCP servers and powers were **not** used. The `createHook` tool was not available in this session, no power or MCP server is installed, and no steering file was written.
- The `spec-task-execution` task runner was **not** used up to 0.5.1 (implementation was done directly by the agent). From 0.6.0 (`destination-ready`) every task was run through it.
- The `semantic_reviewer` agent was not run: the folder is not a git repository, so there is no diff for it to review.

If any of these is used later, add it here with what it actually produced.