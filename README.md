# GLB Inspector

A browser-only inspection workspace for `.glb` files, for checking furniture models before they are published to an ecommerce catalog. Open a file (picker or drag and drop) and inspection starts automatically. The model is read and analysed inside the browser tab and is never uploaded; the page's Content-Security-Policy limits requests to its own origin, `data:` and `blob:`.

For each problem it says **what is wrong, the evidence, which part is affected and what to do**, highlights the part in the 3D view, and can export the result as a JSON report.

## What it does

- **Workspace**: searchable object hierarchy, 3D viewport (orbit, frame model / selection, clear selection) and an inspector (Issues, Materials, Textures). A summary strip counts errors, warnings, items to review, checks passed and checks not checked. All numbers come from the results for the open file. At 1024 px and narrower the three areas become Objects / Viewer / Findings tabs.
- **Findings** are separated into *errors* (definitive defects), *warnings* (budgets you set, or known non-fatal problems), *to review* (needs a human look) and *information*. Passed checks, information and not-checked items are collapsed.
- **Measurements**: world-space dimensions with node transforms applied (height label in the viewport by default, width and depth on request, with units), drawn and authored triangle counts (strip, fan, points, lines and instancing handled explicitly), mesh / primitive / material counts, texture sizes, encoded sizes and material usage.
- **Checks**: external buffer/image references (blocked, never requested), GLB container validation, the official **Khronos glTF Validator**, file size and the other budgets, independent texture decoding (a texture the viewer silently drops is still reported as an error), missing UV sets required by a material, non-finite UVs and vertex data, out-of-range indices, zero-area triangles and UV triangles, unnamed mesh nodes.
- **Surface diagnostics** (bounded, in the analysis worker): face winding consistency, open and non-manifold edges, overlapping UV islands, texel density per part and parts that pass through each other. Vertices are welded by position first, parts that only touch are not counted, and work over the budget is reported as not checked. Results that are often intentional for furniture are review items with evidence and the affected parts as targets; nothing is repaired automatically.
- **Viewport views**: Material, Wireframe, Normals and UV checker. They change only how the scene is drawn; the model's materials, textures and geometry are never altered.
- **Budgets** (file size, triangles, materials, texture size) are configurable and saved in the browser. Changing one updates the results at once, with no re-analysis and no reload. A **Destination** field offers profiles for Amazon, Shopify, Web and mobile AR, and Custom. Each profile sets the budgets and lists its rules with the kind of rule (published rule or tool recommendation), a source link and the date the source was read. Editing a value turns the destination into "Custom (based on X)". The rules are the published ones as read on that date; the platform decides.
- **Destination result**: Issues starts with one line, **Meets the checked requirements**, **Needs corrections** or **Incomplete check** (a rule or check could not be evaluated), for the chosen destination and for the version on screen. The reasons are listed under it (failed rules, validator error groups, what could not be checked, advice); a reason that points at an object selects and frames it. It covers the checked requirements only. The Reduce file size strip shows it for both files ("Original: ... → Copy: ...").
- **The inspector says which version and which object it describes**: **Original**, **Work-in-progress preview** or **Verified copy**, with the figures of the selected object (**Selected object**) next to the **Whole file** figures.
- **The inspector follows Original / Optimized.** With a copy on screen, Issues, Materials, Textures, the object list, the dimension labels and the report show the copy's own data ("Showing data for: Optimized copy"). **Locate object** works on the copy; an item that exists only in the original says "This item is not in the optimized copy."
- **Export report**: JSON (schema version 3) with the findings, metrics, settings, destination, verdict, the copy when one exists, coverage (including everything that was **not checked**, with reasons) and limitations; or a printable HTML report (no scripts, all text escaped, a viewer picture only when a view is drawing).

Not-checked is never shown as passed: a check that does not apply (for example texel density on a model without textures) or that ran out of its work budget says why. The results are automated checks only; they do **not** show that a model looks correct, is AR-compatible or is ready for a catalog.

Not available, with no controls: UV unwrapping or repacking, texture re-baking, quad output, USDZ and any backend. UV and topology problems are reported, never repaired.

## Run it on Windows (PowerShell)

Requires Node.js 22 or newer (developed on Node 25) and npm. From the repository folder:

```powershell
npm install
npm run dev
```

Open the address Vite prints (normally http://localhost:5173). The command first regenerates the sample GLBs into `public/samples/`. Use **Samples** in the header to try them: a textured lounge chair (original procedural model with real proportions, seat and back fabric as separate material slots, two fabric variants and leg joints set into the frame), a clean side table, a carved table that exceeds the file-size and triangle budgets, and a chair with defects (missing UVs, a truncated texture, an oversized texture).

Other commands:

```powershell
npm test                                        # unit and regression tests (Vitest)
npm run build                                   # type-check, regenerate samples, production build into dist/
npm run preview                                 # serve dist/ locally
node scripts\verify-browser.mjs preview         # scripted headless Chrome/Edge check of dist/ (run npm run build first)
node scripts\verify-browser.mjs dev             # the same checks against the Vite development server
npm run optimize-header-art                     # rebuild the header WebP files from public/assets/haunted-lab-header.png (uses sharp)
npm run notices                                # regenerate THIRD_PARTY_NOTICES.md
node scripts\verify-optimize.mjs preview        # browser checks of the Optimize workflow (also: dev, nocsp)
node scripts\verify-e2e.mjs preview             # end to end: open, inspect, locate, create, compare, download, reopen, and the failure paths (also: dev, nocsp)
node scripts\verify-browser.mjs preview nocsp   # same as the first, with the page CSP bypassed so only the app's own logic prevents requests
```

The browser script needs Chrome or Edge (set `CHROME_PATH` if it is installed somewhere unusual). It starts its own servers on ports 4174/5174 and 4999, writes screenshots to `verify-output/`, and exits 0 (passed), 1 (a check failed), 2 (environment problem) or 3 (timed out).

## Khronos tools

- **glTF Validator** (`gltf-validator` 2.0.0-dev.3.10, pinned) is integrated. It runs in the analysis worker with external resource loading disabled: every request it makes for an external resource is refused and recorded in the report.
- **glTF Asset Auditor** was evaluated and is **not** integrated: 128 MB installed (Babylon.js and a native `canvas` module), no per-object targets, one triangle count per mesh without node reuse, and no report at all for a file with a broken texture. Only its default budgets (100,000 triangles, 5 materials, 2048 px textures) are used as defaults. Details are in the design amendment.

## Reduce file size

*Inspect furniture models. Reduce file size. Preserve configurable parts.* The **Reduce file size** strip (theme: "Rescue Lab") is always visible at the bottom of the window. It makes a new GLB from the one that is open; the original is never modified and stays available. The strip is capped by `--strip-max` and scrolls inside itself, so the viewer keeps at least 240 px of height at 1024x600.

1. **Inspect.** Open a file. Optimization is offered once the original's analysis has finished, so the copy can be compared with measured numbers.
2. **See what takes space.** Before anything runs, the strip shows the file size, the **embedded image bytes** as they are physically stored (a buffer range that several image entries share is counted once; a data: URI string repeated in the JSON is stored, and counted, twice) and **Other model data** (geometry, animation, JSON and the GLB container, not just "geometry"). If a size cannot be computed completely (for example an external image), the strip says the breakdown is incomplete. Unreferenced data is named **ghost data** (unused materials and textures that no part and no variant uses) with its technical meaning next to it.
3. **Cleanup is automatic** (both switches on by default; the description under the title always says what the switches that are on will do). Ghost data is removed and identical payloads (accessor data and image files) are stored once. Materials and meshes are never merged, even when they have equal values or names; names, hierarchy, transforms, extras, variants, UV sets, tangents, normals and animations are kept. A material that is used only by a material variant is **not** ghost data. The two switches are in Advanced.
4. **Texture resolution.** The largest side comes from Budgets and is shown in the strip as a read-only line. The **Lowest allowed texture resolution** is in Advanced: *Do not resize textures* or one of 4096 / 2048 / 1024 / 512 px, never above the Budgets limit (a stored value above it is lowered, with a note). The Budgets limit is always applied first; this value only allows extra reductions below it when the copy is still above the file-size target. Images are never enlarged, aspect ratio is kept, alpha and packed or normal-map channels are not converted, and a texture keeps its format unless Store textures in a smaller format (Advanced) re-encodes it and the result passes its measured tolerance. Lowering resolution loses detail. A texture is left unchanged, with the reason shown, if resizing could damage it or would not make it smaller.
5. **Create optimized copy.** This runs the real transform and then all verification gates (the same Preflight, preview parse and Khronos validator as the original, plus the preservation checks). It does not only show an estimate. The result line is the measured one: **Original size → Optimized size · X% smaller**, with a table of measured values (signed percentages) beneath it. If the copy is **not** smaller, the line says "not smaller", the status does not say the copy is a success, and **What was done** explains which operations ran and saved nothing. A copy that passes is shown at once from the same camera; when this browser has no working 3D view (WebGL unavailable or its context lost), the strip says the copy is verified but not shown, and it can still be downloaded. The inspector tabs (Issues, Materials, Textures), the object list and the report follow the **Original / Optimized** choice: once a copy exists, each panel says **Showing data for: Original file** or **Showing data for: Optimized copy**, and the export button reads **Export report** or **Export copy report**. The **Original / Optimized** toggle switches between the two models; one model is rendered at a time, with the same camera and lighting. An **Original preserved** badge confirms the source file is untouched. Creating a new copy releases the previous one, so two copies never exist at once.
6. **Proof of preservation.** After verification the strip lists *Parts and hierarchy*, *Material slots*, *Variants*, *Geometry* and *Validator errors*. Each is derived from the real comparison: **preserved**, **changed**, **not checked** (something could not be read) or **not applicable** (for example no variants in the file). Nothing is green because the run merely finished.
7. **Download optimized GLB.** The button is enabled only for a verified copy that matches the current options. Changing an option marks the copy stale: the strip returns to estimates, asks you to create the copy again, and Download is disabled. The file is offered as `<name>-optimized.glb`, and the strip says "Download started" (the browser decides where it is saved). Download is withheld, with the reasons, if the copy introduces any validator error the original did not have (by code and location), if the validator output was cut short, if any preservation check changed or could not be checked, or if the copy cannot be opened. The session enforces this itself, not only the disabled button. See [docs/SAFETY.md](docs/SAFETY.md) for the full list of what is compared.
8. **No-op runs.** If nothing would change (for example every selected resize is skipped safely, such as a normal map with transparency), the strip says "No changes made" with the reason for each image, and no file is written.
9. **Advanced.** A collapsed disclosure with the *Share exact duplicate data* and *Remove ghost data* switches, a per-texture largest-side field with a **Result** column showing what the last run did to each image, and **Discard copy**.

Compare the two sizes before downloading. The comparison table shows each change as a signed percentage.

### Budgets drive Reduce file size

There is no budget checkbox and no separate size field. The strip shows **Target: X from Budgets (Destination)** with an **Edit budgets** button that opens the Budgets dialog. The file-size target, the triangle limit and the largest texture side all come from Budgets; the profile also sets the default **Lowest allowed texture resolution** (or *Do not resize textures*), which you can change in Advanced. The run is one workflow:

1. **Attempt 1: cleanup only**, texture resolution kept (the largest-side budget and any per-texture caps in Advanced still apply, and so do the triangle budget, re-encoding and the options below).
2. If the target is not met and resizing is allowed, up to **three** smaller resolutions are tried, taken from the presets (4096, 2048, 1024, 512 px), largest first, never below the accepted lowest resolution, and only steps that would really make an image smaller. Images already small are never enlarged.
3. **Every attempt starts from the original file**, never from a previous attempt's output.
4. The run **stops at the first verified copy at or under the target**; it does not lower quality further than needed. If the **original already meets the target** (and the other budgets), only the lossless cleanup is tried; when it gives no smaller verified copy the original is kept with "Original already meets the target", and **no texture is resized**.
5. With both cleanup switches off, the cleanup-only attempt is skipped and the next authorised resolution step runs. If resizing is not allowed, or every texture is already at or below the lowest allowed resolution, Create is disabled and says why.
6. Candidates that fail verification are never kept; discarded candidates are released immediately.
7. If the target cannot be reached, the **smallest verified copy** is shown with its measured saving and the line "Target X not met". If no verified copy is smaller than the original, the **original stays the best version** and nothing can be downloaded.

The whole workflow has **one** run deadline (the 180 s limit is not multiplied by the number of attempts) and one memory budget that also counts the copy kept between attempts. It can be cancelled at any moment, and opening another file cancels it. The target is not guaranteed: lowering resolution loses detail, and only what the files and the verification show is claimed. When a target is missed, the explanation names what limited it from evidence, for example that "Other model data" alone is above the target or that the lowest allowed resolution was reached.

**Advanced options** (each is an explicit choice, and every change a step makes is listed in the expected-change manifest below):

- **Store textures in a smaller format** (on by default): each texture may be re-encoded as JPEG, or as WebP where the destination allows it and this browser can really write it. The smallest candidate that passes a measured tolerance for the texture's role (colour, normal map, packed occlusion-roughness-metalness, alpha mask, blended alpha) is kept; otherwise the texture is kept as it was, with the reason shown. The strip lists format and bytes before and after and the measured error per texture.
- **Compress geometry**: Draco or Meshopt, listed only when the destination allows it. It is kept only when it makes the file smaller (on a small mesh the codec's own overhead can make it larger; "What was done" then says it was not kept). The copy is decoded again and compared (same triangle count, positions within the quantization step, UVs and normals within theirs) before it can be downloaded.
- **Fix units**: scale by a unit factor (the resulting size is shown for each candidate). Never preselected.
- **Set pivot** and **Move object** (in the editor): a GLB has no pivot separate from its position, so the chosen point of the model's measured bounding box is placed at the file origin, where AR viewers anchor it. Anchors: **Keep original** (default), **Floor** (bottom centre), **Wall** (centre of the back face), **Ceiling** (top centre) and **Custom** (X, Y, Z in metres from the minimum corner). **Move object** adds a separate X, Y, Z offset after the anchor. With Fix units the order is units, anchor, move. Only the transforms of the root nodes change. Nothing is preselected, and Floor is suggested only when the destination requires floor placement (a mirror or a ceiling lamp is not pushed to the floor). The copy is verified by measuring its bounds (anchor point at the origin plus the Move offset, within 1 cm). Refused for animated roots, skins outside the roots and approximate bounds. A copy that only changes placement or UVs can be downloaded even when it is not smaller.
- **Triangle budget (shape-preserving simplification)**: when the model has more triangles than the budget, parts are simplified, with normals and UVs weighed in and borders locked, as far as needed. The largest shape change is **measured** against the **Largest shape change (mm)** limit (default 1 mm); the run stops at the budget or at the limit and says which. A copy above the limit is blocked.
- **Edit** (Edit mode): opens an Edit tab in the inspector with Apply and Discard always visible. The target is the selected object, or the whole model when nothing is selected. What it offers follows the view mode: **Wireframe** has **Reduce triangles** (a slider from 100 % down to 5 %, live preview, triangle count and measured shape change); **UV checker** has **Adjust UV mapping**; **Material** has a button that opens it; **Normals** is inspection only (no normal repair exists in this version). Unapplied changes are kept when the view mode changes. The viewer says "Edit preview, not verified" and Download is disabled until you **Apply** (one verified Create run with every pending change) or **Discard**. The original is never changed. Reduce triangles is not offered above 2,000,000 triangles. On narrow screens the editor is compact and stays within one tab.
- **UV mapping** (Adjust UV mapping): scale in U and V (**Lock proportions** is on by default), rotation, offset, **Repeat size** in metres and the resulting **Texel density**. The change is written into the TEXCOORD data (never `KHR_texture_transform`), all texture slots of the material stay on the edited UV set, and a UV accessor shared with other objects is split so they keep their mapping. It is refused, with the reason, when a slot uses another UV set, a slot already has `KHR_texture_transform`, or the UVs are quantized, sparse, Draco or Meshopt data. A baked or atlas-like UV set (all UVs inside 0 to 1) needs **Edit anyway**; nothing changes without a value and Apply. The edit is verified against the expected values and stays in the downloaded copy. No unwrapping or repacking.

**Expected-change manifest.** Every step writes down what it is allowed to change (images and their MIME types, geometry with a tolerance, UV mapping, placement, compression). Verification compares the copy with that list: anything that is not listed, or is outside its tolerance, blocks the export.

Files with content the optimizer cannot preserve (extensions other than the ones it supports, images that are not PNG, JPEG or WebP, external files) are refused **before anything is rewritten**, naming the item. Not available in this version, with no working control: UV unwrapping or repacking, texture re-baking, quad output, USDZ, KTX2 and any backend.

The pure transformation code is in `src/optimize/transform/` (no DOM, no Inspector imports) so it can be reused by FurnishAR. Versions of the three `@gltf-transform` packages are pinned exactly. `@gltf-transform/functions` has no `textureResize` function (only a resize option inside `textureCompress`, which needs `sharp`), so resizing is done by `src/optimize/resample.ts` and a resize worker, and the library only writes the resulting bytes back.
Limits and what they do not protect: [docs/SAFETY.md](docs/SAFETY.md).

### Estimates versus measured values

The estimate shown before you press **Create optimized copy** (estimated texture data and file size, each marked "~" when the options change it) is an estimate. They are computed from declared sizes without running anything, and they are rough guesses, not bounds: duplicate sharing counts byte-identical images, and resizing assumes the encoded bytes shrink in proportion to pixel area (`fitDimensions` on the declared sizes), which real PNG and JPEG files often do not. On the lounge chair with resizing allowed to 512 px, the estimate said about -60% and the measured copy was -46.3% (it was -44.8% before cleanup also shared duplicate data). The block is labelled "Estimated ...", changed values carry a visible "~", and a note says that the real result is measured when the copy is created. After a run, the measured table replaces the estimate and the column is labelled "Optimized". Only the measured values describe the file you can download.

## Issue cards, viewer and look

- **Issue cards** are compact: a badge and title, Object chips, and a two-line Explanation and Details. Actions are **Locate object**, **Resize options** (focuses the strip's texture-resolution choice) and **Inspect normals** (selects the part and switches the viewport to Normals). The evidence is behind a **Details** toggle. Nothing is expanded by default, and the Passed checks fold.
- **Summary chips**: Errors, Warnings, To review, Checks passed and Not checked always show; **Partly checked** and **Not applicable** appear when above zero, and match the three lists in the inspector. The header scan line follows real progress only (the analysis or a running optimization).
- **Viewer**: The selected part has a purple outline. The dimension label shows the height by default; the **Width and depth** toggle adds width and depth. An XYZ axis gizmo sits at the bottom left. The optimized copy is shown with the same camera.
- **Look**: dark header, card panels and amber primary buttons (Export report, Create optimized copy, Download optimized GLB). Samples and Budgets stay in the header.
- **Settings storage**: budgets are saved through a `SettingsRepository` interface (`src/settingsRepository.ts`, with an in-memory adapter). `src/localStorageSettings.ts` is the only file that names `localStorage`, and `main.ts` injects it. The interface can be backed by a database later; none is built, and settings stay local to the browser.

## Safety limits
Files are refused before any expensive work when they exceed fixed hard limits (100 MiB file, 16 MiB JSON, 50,000 nodes, 3 M vertices, 8192 px images, 512 MiB estimated decoded textures, and more). These are separate from the editable Budgets. Reads and parses have deadlines, rapid selections use a single load slot, the analysis worker is terminated after 45 s and can be retried, and a lost WebGL context is recoverable. Read [docs/SAFETY.md](docs/SAFETY.md) for the full table and, importantly, for what this does **not** protect (a Web Worker does not protect main-thread parsing or GPU memory).
## What was verified

Version 0.6.3. Method per check:

- Automated, on the final code: the unit suite (Vitest, 1533 tests), `tsc` and the production build.
- Scripted headless Chrome (SwiftShader software WebGL) on the production build with `loria-gas.glb`: live triangle preview, hand reduction applied and verified, Undo; "Match to a part…" on an untextured part; the confirmation before replacing a copy with hand edits; the reload message after a simulated deploy.
- Browser suites on the final 0.6.3 build, all passing: verify-browser 307/307 (preview, dev) and 306/306 (preview nocsp); verify-e2e 261/261 and verify-optimize 232/232 in preview, preview nocsp and dev; verify-real-model 30/30 with loria-gas.glb in preview and dev. Run with `node scripts/verify-all.mjs` (logs in verify-output/logs).
- Not available: a real GPU, Safari, phones. Appearance on real hardware is not confirmed.

## Limitations
- Bounds use the rest pose (skins and morph targets are not applied); instanced meshes are bounded by their transformed bounding boxes (marked approximate). Only the default scene is analysed.
- Draco and Meshopt geometry is decoded in a worker after its decoded size has been bounded from the file; the file is then previewed and analysed as a plain model, and a copy keeps or writes compressed geometry only when you choose it and the destination allows it. Sparse accessors and KTX2/Basis data are not decoded; such files are refused for the 3D preview with an explanation.
- Only embedded resources are supported; files with external references are blocked, not repaired.
- The optimizer supports a fixed list of extensions (plus Draco, Meshopt and WebP when it writes them) and PNG, JPEG and WebP images; anything else is refused before rewriting. It can scale, rotate and offset UVs (plain float data only) but does not unwrap or repack them, re-bake textures or repair topology. A resize or re-encode is skipped (with the reason shown) when it could damage the image or would not make it smaller. Textures larger than 16.7 million pixels are listed but not resized.
- Sharing duplicates covers identical accessor and image payloads only; materials and meshes are never merged, even when equal (deliberately).
- The file-size target is not guaranteed: the run tries cleanup, at most three preset resolutions, re-encoding and (when chosen) compression and simplification, and when "Other model data" alone is above the target it says so. Simplification is limited by the measured shape-change limit.
- The destination rules are those published by each platform as read on the date shown next to them; they change, and the platform decides. Tool recommendations are labelled and are not platform rules.
- Draco and WebP are accepted by many viewers but not all; the strip says what a viewer needs.
- The size breakdown counts embedded images by the bytes they occupy; with an external image it says the breakdown is incomplete.
- The safety limits and the memory budget use conservative estimates from declared sizes; they are not measurements.
- Inconsistent winding, open and non-manifold edges, overlapping UVs, uneven texel density and intersecting parts are bounded review items with evidence and a target to locate, never errors, and nothing is repaired. Above the surface budget they are listed as not checked. Mirrored UVs are not flagged, and UVs outside 0 to 1 (tiling) are information and excluded from the overlap check.
- The viewer's height label (and the optional width and depth labels) shows the measured world-space bounds. The strip's estimates are not measurements; see "Estimates versus measured values".
- Settings are stored only in this browser's `localStorage`; there is no sync and no database adapter.
- While the optimized copy is shown, selecting parts and findings is disabled (they belong to the original); switch back to Original to select.
## License and notices
MIT, see [LICENSE](LICENSE) (the copyright holder name is a placeholder the owner should confirm). Third-party licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); regenerate with `npm run notices`. The header artwork's origin must be confirmed by the owner. Submission status is tracked in [docs/SUBMISSION_CHECKLIST.md](docs/SUBMISSION_CHECKLIST.md).
## Who made what
The full record, including what was not used, is [docs/KIRO_CONTRIBUTIONS.md](docs/KIRO_CONTRIBUTIONS.md). In short:
- The specs in `.kiro/specs/` (`glb-inspector`, `workspace-hardening`, `optimize-copy-workflow`: requirements, design and tasks) were produced by Kiro's spec workflow. The original `glb-inspector` text is preserved; later amendments are marked inside it.
- The implementation of the optimize-copy-workflow milestone (parser slot, Transform_Module, resize worker, session, panel, tests and browser checks) was written, run and fixed by the Kiro agent in the IDE session.
- Earlier milestones are still labelled "Codex" in the specs and in this record, because that was the owner's convention at the time; this repository cannot show who wrote them, so those labels were not changed. The owner should confirm how to credit them before submitting.
- The visual design follows a supplied concept image for direction only; its sample figures, savings numbers and event branding are not reproduced.
