# Changelog

Folder snapshots of each step are kept next to the project in `GLB-Inspector-checkpoints/` (this folder is not a git repository, so the snapshots are the version checkpoints).

## 0.5.1 — closing round of the Reduce file size flow (no new features)
Fixes the four findings of the 0.5.0 review (2026-11-19). Each was reproduced first (unit tests and, for F1, F2 and F4, a run of the browser script against the 0.5.0 build), then fixed. Checkpoints: `v7.2-pre-closing` (before), `v7.3-closing` (after).
- **F1, the budget no longer lowers resolution when the original already meets the target.** Reproduction: the lounge chair cleaned once (835,464 bytes), target 1 MiB, lowest allowed 512 px. 0.5.0 then resized Oak 1024 → 512 px. Now only the lossless cleanup attempt runs; when it does not give a smaller verified copy (no change, a copy a few bytes LARGER, or a copy that fails verification), the original is kept with "Original already meets the target" and no resize request is sent.
- **F2, the budget works with both cleanup switches off.** Create's availability now follows the active budget plan (cleanup, or an authorised resize step), not the hidden normal-mode resolution. In the session the cleanup-only attempt is skipped without operations instead of reaching the engine's "no-operations" refusal and stopping; the next authorised resize attempt runs and is verified. Cleanup is not switched back on. With the original already under the target nothing is done; with resizing not allowed (or every texture already at the lowest allowed resolution) Create is disabled with that reason.
- **F3, the size breakdown counts physical storage exactly.** Images in a buffer are counted by byte range (a range referenced twice or overlapping is counted once, as the union; the same offsets in another buffer are other bytes; a range past the binary chunk makes the breakdown incomplete). data: URI images are compared by their whole text, and each string stored in the JSON is counted, even when two are identical (reported as repeated). Images plus "Other model data" always equal the file size.
- **F4, texts follow the real state.** Without a working 3D view the viewer no longer says "Showing: Optimized copy" and the inspector and Export no longer speak of a copy on screen; the original-context note names "Reduce file size"; the cleanup description follows the switches that are on; a missed target whose cause is that every texture is already at or below the lowest allowed resolution says exactly that.
- **Checks added.** Unit regressions for each case (the F1 and F2 session cases run the real transform engine); browser checks for F1, F2, F4 and for a page without WebGL; layout checks that Create, Download and the result line are visible in the strip without scrolling it; and `scripts/verify-real-model.mjs`, which runs the whole flow on a real furniture model outside the repository (default: Khronos glTF-Sample-Assets SheenChair, © 2020 Wayfair, CC0 1.0).

## 0.5.0 — Reduce file size, engine audit fixes
Version 0.5.0 closes the four engine findings of the 0.4.0 audit and turns the optimize strip into a measured "Reduce file size" flow. Checkpoints (folder snapshots): `v6.6-pre-engine-audit`, `v6.7-engine-audit-fixes`, `v6.8-compat-fixes`, `v6.9-ux-fixes`, `v7.0-pre-reduce-flow` and `v7.1-reduce-flow`.
- **Engine audit (P1-01).** Part intersections reserve an aggregate budget of triangles (750,000) and bytes (64 MiB, scratch lists included) BEFORE any world-space array is allocated; a mesh reused by many nodes counts once per node. A valid 292 KB file with 6,000 nodes sharing a 3,000-triangle mesh would have needed 1,296,000,000 bytes; 54,024,000 are allocated and the rest is reported as not tested.
- **Engine audit (P1-02).** Primitives that cannot be read are carried into UV overlap, texel density and part intersections; the result says which part was not tested instead of passing or claiming "fewer than two parts". Checks carry a coverage: complete, partial, untested or not applicable.
- **Engine audit (P2-04, P2-05).** Texel density includes the `KHR_texture_transform` scale; a material used only by a `KHR_materials_variants` mapping is no longer reported as unused (also fixes the estimate).
- **Compatibility (P2-03).** MAT4 accessors (skin inverse bind matrices) and images embedded as data: URIs are compared for real; a changed value is detected.
- **UX (P2-06 to P2-08).** Estimates are labelled and marked "~"; the object tree works from the keyboard; the inspector says it describes the original while the copy is shown; no preview is claimed without a working 3D view; separate lists for partly checked, not checked and not applicable.
- **Reduce file size.** The strip is titled "Reduce file size" (Rescue Lab). Cleanup is automatic (ghost data removed, identical payloads stored once; materials, meshes, names, variants and extras kept; the switches are in Advanced). Main action: **Create optimized copy**, which runs the transform and the verification. The dominant result is "Original size → Optimized size · X% smaller" from measured sizes, then **Download optimized GLB**. A copy that is not smaller says so. Before a run the strip shows the size breakdown (file size, unique embedded images, Other model data).
- **Fit to a file-size budget.** Maximum file size (MiB) and the lowest allowed texture resolution. Cleanup first, then at most three smaller preset resolutions, each from the original; stops at the first verified copy under the target; if the target cannot be met the smallest verified copy is shown, and if nothing is smaller the original is kept. One run deadline and one memory budget for the whole workflow; cancel, the deadline and opening another file release everything.
- **Proof of preservation.** Parts and hierarchy, material slots, variants, geometry and validator errors, each derived from the real comparison as preserved, changed, not checked or not applicable.
- **Summary.** Partly checked and Not applicable chips (shown when above zero) match the inspector lists and the report (`coverage.partial`, `coverage.notApplicable`).
- **Look.** The tagline "Inspect furniture models. Reduce file size. Preserve configurable parts."; the header scan line follows real progress (the analysis or a running optimization).
- **Measured change.** With automatic cleanup sharing duplicate data, the lounge chair with resizing allowed to 512 px is now 830.0 KiB → 445.4 KiB (-46.3%, 456,048 bytes); it was 457.9 KiB (-44.8%, 468,916 bytes) with cleanup that did not share duplicates.
- **Removed.** The Cleanup dropdown and the "Preview optimization" and "Download copy" labels.

## 0.4.0 — reference UI finish

Covers Requirements 1 to 8 of the `reference-ui-finish` spec. Final checkpoint (2026-11-14): `tsc --noEmit` clean, 584 unit tests in 56 files, production build succeeds; browser checks: inspection workspace 150 / 149 (CSP bypassed) / 150 (dev), Optimize 77 in each mode, end to end 49 in each mode. The 390x844 end-to-end pass now also asserts that every cell of the strip comparison table lies inside the strip (the Optimized column was clipped before).

- **Settings.** A `SettingsRepository` interface with an in-memory and a `localStorage` adapter. `settings.ts` no longer touches `localStorage`; `main.ts` injects `createSettings(repo)`. `loadThreshold` and `saveThreshold` are removed. Budgets load asynchronously, with a guard against a late load overwriting a newer value.
- **Optimize.** The collapsible "Optimize a copy" panel (`src/ui/optimizePanel.ts`) is replaced by an always-visible strip (`src/ui/optimizeStrip.ts`, `optimizeStripModel.ts`, `optimize/stripOptions.ts`, `optimize/estimate.ts`):
  - two dropdowns and an automatic estimate;
  - "Preview optimization", then a measured comparison table;
  - Original/Optimized toggle, "Original preserved" badge and "Download copy";
  - an Advanced disclosure with a per-texture Result column and Discard.
  - When the transform changes nothing, the session ends in `unchanged` (`optimize/noChange.ts`) and reports "Nothing unused or duplicated was found".
  - `__optimizeDebug` gains `comparison()`, `semantics()` and `images()`.
- **Issue cards.** Compact layout with issue actions (Locate object, Resize options, Inspect normals) and a Details toggle. No card is expanded by default (errors used to be). `select()` returns a boolean.
- **Viewer.** Dimensions show height first. The "Width and depth" toggle replaces "Bounds", which was on by default. The axis gizmo is SVG. The camera debug output includes zoom and fov. Finding: the earlier "zoomed-in optimized view" came from the e2e script's earlier Locate framing, not from a camera bug.
- **Visual.** Dark header, card panels, amber primary buttons, lilac segmented controls, and a light focus ring on dark areas.
- **Tests and scripts.** New flipped-face fixture (`buildFlippedFaceGlb`) for Inspect normals; the verify suites are updated; the `package-lock.json` root version is corrected (it said 0.2.0).
- **Safety gates unchanged.**

## 0.3.0 — completion run against the v5 audit

Checkpoints: `v5.1-import-safety`, `v5.2-preservation-and-lifecycle`, `v5.3-create-copy-experience`, `v5.4-surface-diagnostics`, `v5.5-final`.

- **Import safety (A1, A2).** Preflight bounds every accessor the glTF loader may allocate (`maxAccessorBytes`, `maxDecodedGeometryBytes`), refuses attribute count mismatches before loading, and checks cycles and depth over every scene and every node, not only the default scene.
- **Material identities (B1).** Cleanup shares only accessor and image payloads; materials and meshes are never merged, including equal-name and unnamed ones.
- **Preservation checks (B2).** Rewritten around resolved relationships: material slot identity, texture to image bytes, sampler, UV set and transform; scenes and the default scene; morph weights; extension values (for example light intensity); cameras and skins; file, asset and mesh extras. Resized images are accepted only against the resize manifest. Unreadable data makes a check "not checked". Runs in a cancellable worker; each accessor and image is hashed once.
- **Validator errors (B3).** New errors are found by code and normalized location, even when the total does not grow; truncated output blocks the export.
- **Export enforcement (B4).** The session refuses to create a download for a copy that failed verification, whatever the interface shows.
- **Create optimized copy (C1-C3).** Enabled only for an effective plan, with the reason otherwise; the previous copy is released before a new run allocates anything and is kept through a refusal; a verified copy is displayed at once ("Copy ready — previewing optimized model"); a rejected copy explains why and is not downloadable; "No changes made" with reasons when every resize is skipped; a sticky action bar keeps Original/Optimized, Download and Discard visible; "Download started" instead of "Saved".
- **Surface diagnostics (D).** Winding consistency, open and non-manifold edges, UV overlap, texel density and part intersections, with work budgets; ambiguous results are review items with evidence and targets; no automatic repair.
- **Sample.** A textured lounge chair with real proportions, separate seat/back fabric slots, two variants and joints set into the frame (original procedural content, MIT).
- **Found while testing:** glTF-Transform 4.5.1 writes `zfar: 100` for a perspective camera with an infinite far plane; such a copy is now reported as changed and not offered.

## 0.2.0 and earlier

See the specs in `.kiro/specs/` and the README history.