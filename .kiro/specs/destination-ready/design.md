# Design Document: destination-ready (0.6.0)

## Overview

Version 0.6.0 adds four capabilities on top of the existing inspection, Reduce file size and verification pipeline, without changing the layout:

1. **Destination profiles and a verdict.** Budgets gains a Destination field. A profile fills the budget values, declares which formats and extensions a copy may use, and lists the published rules. A pure evaluator turns the measurements of a model into Accepted, Accepted with warnings, Not accepted or Cannot tell.
2. **Budgets drive Reduce file size.** The separate budget checkbox and Maximum file size field disappear. Every Create run plans its steps from the budgets and the profile.
3. **Real reduction.** Textures are re-encoded (JPEG, WebP where allowed) within measured tolerances. Geometry can be compressed (Draco, Meshopt) and simplified within a shape-deviation limit. Placement and unit fixes change only root transforms.
4. **The inspector follows the model on screen**, and Export report adds a printable HTML report.

One rule keeps every new step safe: **each intended change is listed in an expected-change manifest, and the semantic comparison accepts exactly those changes.** Anything else still blocks export, as today.

## Architecture

```mermaid
flowchart LR
  B[Budgets dialog + Destination] --> S[(settings: budgets, destination)]
  S --> P[profiles/evaluate.ts verdict]
  S --> RP[optimize/runPlan.ts]
  O[Original GLB] --> D{compressed?}
  D -- yes --> DW[decompress worker to plain GLB]
  D -- no --> A[analysis + preview]
  DW --> A
  RP --> SE[OptimizeSession]
  SE --> RW[resize and encode worker]
  SE --> TW[transform worker: cleanup, webp, simplify, placement, draco or meshopt]
  TW --> V[verify: analysis + semantics with ExpectedChanges + shape deviation]
  V --> G{export gate}
  A --> P
  V --> P
  P --> UI[strip verdicts, inspector, HTML report]
```

### New and changed modules

| Module | Kind | Purpose |
| --- | --- | --- |
| `src/profiles/types.ts`, `src/profiles/data.ts` | new, data | Profiles, rules, sources and read dates |
| `src/profiles/facts.ts` | new, pure | Extra facts the rules need, from the JSON and the metrics |
| `src/profiles/evaluate.ts` | new, pure | Verdict from profile, facts and metrics |
| `src/settings.ts`, `src/ui/budgetsDialog.ts`, `index.html` | changed | Destination field, rule list, persisted destination |
| `src/optimize/runPlan.ts` | new, pure | Builds the attempts of a run from budgets, profile and strip choices |
| `src/optimize/reencode.ts` | new, pure | Tolerance metrics per texture role and the choice of encoding |
| `src/optimize/resizeWorker.ts`, `resizeCore.ts` | changed | `encode` jobs: candidate formats and qualities, measured errors |
| `src/optimize/transform/*` | changed | WebP, Draco, Meshopt, simplification and placement steps; supported-extension list |
| `src/optimize/simplify.ts` | new, pure + wasm | Per-primitive simplification with meshoptimizer |
| `src/optimize/shapeDeviation.ts` | new, pure | Sampled two-way surface distance |
| `src/optimize/placement.ts` | new, pure | Floor, centre and unit factors; root-transform math |
| `src/optimize/semantics.ts` | changed | `ExpectedChanges` replaces `ResizeManifest`; tolerant geometry and root-transform checks |
| `src/decompress/*` | new | Worker that turns a Draco or Meshopt GLB into a plain GLB |
| `src/safety/preflight.ts` | changed | Bounds compressed geometry from declared counts |
| `src/main.ts`, `src/ui/inspectorView.ts` | changed | Inspector context follows Original / Optimized |
| `src/report.ts`, `src/reportHtml.ts` | changed, new | Verdict and copy data in JSON; printable HTML |
| `src/ui/editDetail.ts`, `src/optimize/simplifyWorker.ts` | new | Edit mode slider and live preview |

### New dependencies

- `meshoptimizer` (MIT): simplifier, encoder and decoder, WebAssembly embedded in the JS module.
- `draco3dgltf` (Apache-2.0): Draco encoder and decoder for glTF-Transform. Its `.wasm` files are copied into `dist/` and loaded from the app origin.
- `@gltf-transform/extensions` already contains `EXTTextureWebP`, `KHRDracoMeshCompression` and `EXTMeshoptCompression`.

**CSP:** WebAssembly compilation needs `'wasm-unsafe-eval'` in `script-src`. It allows compiling WebAssembly only; JavaScript `eval` stays blocked. No other source is added. `three`'s `DRACOLoader` is **not** used: it starts its worker from a `blob:` URL, which `worker-src 'self'` forbids. The file is decompressed in our own worker instead (section 5). `SAFETY.md` documents the CSP change.
## Components and Interfaces

### 1. Profiles (Requirement 1)

```ts
type RuleKind = 'required' | 'advisory';
interface Source { title: string; url: string; read: string /* ISO date */; via?: string }
interface Rule {
  id: RuleId;             // e.g. 'triangles-max', 'texture-pot', 'resting-on-floor'
  label: string;
  kind: RuleKind;
  limit?: number | readonly string[];
  source: Source | 'tool-recommendation';
  note?: string;
}
interface Profile {
  id: 'custom' | 'amazon' | 'shopify' | 'web-ar';
  label: string;
  budgets: Budgets;
  budgetOrigin: Record<BudgetKey, 'published' | 'tool-recommendation'>;
  floorDefault: ResizePreset;
  allowedImageTypes: readonly ('image/png' | 'image/jpeg' | 'image/webp')[];
  allowedCompression: readonly ('draco' | 'meshopt')[];
  rules: readonly Rule[];
}
```

Profile values (sources in the requirements introduction):

| | Amazon | Shopify | Web and mobile AR | Custom |
| --- | --- | --- | --- | --- |
| File size | 5 MiB (tool recommendation, from third-party guides) | 4 MiB (Shopify checklist "about 4 MB") | 5 MiB (tool recommendation) | stored values |
| Triangles | 200,000 (required) | 100,000 (tool recommendation) | 100,000 (tool recommendation) | stored |
| Materials | 5 (tool recommendation) | 5 (tool recommendation) | 10 (tool recommendation) | stored |
| Largest texture side | 4096 (required) | 2048 (Shopify, mobile web) | 2048 (tool recommendation) | stored |
| Lowest allowed default | 2048 | 1024 | 1024 | 1024 |
| Image types | PNG, JPEG | PNG, JPEG | PNG, JPEG, WebP | PNG, JPEG, WebP if ticked |
| Compression | Draco | none | Draco, Meshopt | ticked ones |

- **Amazon rules:** validator errors 0 (required); triangles at most 200,000 (required); textures at most 4096 and at least 2048 px (required); square power-of-two textures (required); PNG or JPEG and no data: URI images (required); BaseColor and metallicRoughness textures on every material (required); no animations, cameras or lights (required); extensions only from Amazon's list (required; `KHR_texture_transform` and `KHR_materials_variants` are not in the quoted list and give Cannot tell, with that explanation); resting on Y=0 and centred at the base (advisory, wall and ceiling products differ); no double-sided materials (advisory).
- **Shopify rules:** GLB (required); at most 500 MB (required); at most 15 MB to avoid Shopify's own re-optimization (advisory); about 4 MB (advisory); textures at most 2048 px for mobile web (advisory); one UV set (advisory); occlusion, roughness and metalness packed in one map (advisory); real-world scale and origin at the base (advisory).
- **Web and mobile AR rules:** all tool recommendations, advisory except validator errors 0 (required).
- **Custom:** only the four budgets, as warnings, as today.

`settings.ts` stores `glb-inspector.destination` (`{ id, basedOn? }`). Picking a profile writes all four budgets through the existing `saveBudget`. Editing a budget afterwards sets `{ id: 'custom', basedOn }`, shown as "Custom (based on Shopify)".

### 2. Facts and verdict (Requirement 3)

`facts.ts` computes from the JSON (`SourceModel`) and `Metrics`:

- per texture: width, height, square, power of two, MIME type, data: URI;
- per material: has baseColorTexture, has metallicRoughnessTexture, doubleSided;
- counts of animations, cameras and `KHR_lights_punctual` lights;
- extensions used (the declared list joined with the extensions actually present);
- the largest `TEXCOORD_n` set count of any primitive;
- placement from `metrics.bounds`: `minY`, base centre `(cx, cz)`, and whether `|minY|`, `|cx|` and `|cz|` are each at most 0.01 m.

Each rule evaluator returns `{ status: 'pass' | 'fail' | 'unknown', value, limit }`. It returns `unknown` whenever an input is missing (for example approximate bounds or an undecoded texture size).

```ts
verdictOf(results):
  any required fail          -> 'not-accepted'
  else any required unknown  -> 'cannot-tell'
  else any advisory fail     -> 'accepted-with-warnings'
  else                       -> 'accepted'
```

The inspector gets one new check group, "Destination: <profile>", with one check per rule, so the results also appear in Issues and in the reports. A failed required rule is a warning in the inspector (the file is valid glTF; it is the destination that refuses it). The verdict line sits at the top of the Issues tab and in the strip result: "Original: Not accepted (3 rules) → Copy: Accepted", with "Based on the published rules read on <date>. The platform makes the final decision."

### 3. Budgets drive the run (Requirement 2)

`StripOptions.budget` is removed. `runPlan.ts`:

```ts
interface RunInputs {
  budgets: Budgets; profile: Profile; rows: TextureRow[]; facts: Facts; metrics: Metrics;
  cleanup: { dedup: boolean; prune: boolean };
  floor: ResizePreset;                       // strip control, default profile.floorDefault
  overrides: ReadonlyMap<number, number>;    // Advanced per-texture caps (an explicit user choice)
  encode: boolean;
  compression: 'none' | 'draco' | 'meshopt';
  placement: { floorAndCentre: boolean; unitFactor: number | null };
  simplify: { maxDeviationMm: number; perMesh: ReadonlyMap<number, number> };  // Edit mode ratios
}
interface RunPlan { targetBytes: number; originalMeetsAll: boolean; attempts: Attempt[] }
interface Attempt { label: string; maxSide: number | null; perTexture: Map<number, number>; steps: StepSet }
```

- **Base caps:** every resizable texture is capped at the smaller of `budgets.maxTextureDimension` and its Advanced override.
- **Base steps:** cleanup, re-encode (when the profile allows a smaller format), placement (when chosen), simplification (when triangles exceed the budget or Edit mode set ratios), compression (when chosen and allowed).
- **`originalMeetsAll`** (file size, triangles and largest side all within budget, no Edit mode ratios): only steps that lose no resolution or detail beyond the measured tolerances run, that is cleanup, re-encode, compression and placement. No resize and no simplification, as 0.5.1 already does for the file size.
- **Size ladder:** the base attempt, then at most three preset steps below the base cap and not below `floor`. Each attempt starts from the original. The run stops at the first verified copy at or under `targetBytes`. Labels name the real operations, for example "Cleanup + JPEG + textures at most 1024 px".
- **Strip:** "Target: 4.00 MiB from Budgets (Shopify)" with an "Edit budgets" button that opens the dialog. The normal-mode Resize dropdown is replaced by "Lowest allowed texture resolution", since the budget now decides the resolution. The per-texture caps stay in Advanced. New controls in Advanced: "Store textures in a smaller format" (default on), "Compress geometry" (None, Draco, Meshopt; only allowed options listed; default None), "Largest shape change" (mm, default 1), and the placement choices when they apply.

The session keeps its guarantees: one run deadline (raised to cover the new steps and documented), one memory estimate (adding the decoded RGBA of the largest texture being encoded and the simplifier's working arrays), Cancel, and release on opening another file.
### 4. Texture re-encoding (Requirement 6)

The resize worker gains an `encode` request: `{ imageIndex, bytes, role, alphaUse, allowed }`. It returns the chosen candidate with its measured error, or the reason none was kept. Resized images are encoded the same way, so a resize and a format change are one step.

- **Roles** come from the material slots that use the image: `color` (baseColor, emissive), `normal`, `orm` (occlusion, metallicRoughness), plus the alpha use from the material `alphaMode`. An image used in several roles gets the strictest tolerance.
- **Candidates:** JPEG at qualities 0.92, 0.85, 0.78 and 0.70 when the alpha channel is unused (opaque material, or alpha all 255); WebP at the same qualities and WebP lossless when the profile allows WebP. The smallest passing candidate wins, and it must be smaller than the current bytes.
- **Tolerances** (per channel on a 0 to 255 scale, decoded candidate against decoded source):

| Role | Accepted when |
| --- | --- |
| color | mean error at most 3 and 99th percentile at most 24 |
| normal | mean angle at most 1° and 99th percentile angle at most 4° |
| orm | for each used channel, mean at most 2 and 99th percentile at most 16 |
| alpha with MASK | the side of `alphaCutoff` is unchanged on at least 99.9 % of pixels |
| alpha with BLEND | alpha mean error at most 2 |

- WebP needs `EXT_texture_webp`, listed in `extensionsRequired` without a PNG fallback (a fallback would make the file larger). WebP is offered only when `OffscreenCanvas.convertToBlob({ type: 'image/webp' })` really returns `image/webp`; Safari returns PNG, and the strip then says WebP is unavailable in this browser.
- The result per texture: format before and after, bytes before and after, and the measured error, or the reason it was kept. Each kept candidate goes into `ExpectedChanges.images` with its digest, size and MIME type.

### 5. Compressed geometry (Requirement 7)

**Opening.** When the preflight sees `KHR_draco_mesh_compression` or `EXT_meshopt_compression`, it bounds the decoded size before any decoding:
- Draco: the accessors of a Draco primitive still declare `count` and `type`, so vertices and indices are bounded from them.
- Meshopt: each compressed bufferView declares `count` and `byteStride`, so its decoded size is `count × byteStride`.

Files over the existing limits are refused as today. Within the limits, the decompress worker (bundled, same origin) reads the file with glTF-Transform and the `draco3dgltf` and meshoptimizer decoders, and writes a **plain GLB**. The controller keeps the original bytes for identity and download, and uses the plain bytes for preview, analysis and comparison. The inspector shows an info finding: "Geometry is stored compressed (Draco); it was decoded here for inspection."

**Writing.** The transform worker registers `KHRDracoMeshCompression` (encoder from `draco3dgltf`; quantization bits: position 14, normal 10, UV 12, colour 8) or `EXTMeshoptCompression` with glTF-Transform's `meshopt()` (its quantization values recorded). The step runs last, after cleanup, simplification and placement.

**Verifying.** The copy is decompressed to plain bytes before analysis and comparison. Every compressed primitive is "geometry changed by design" with a tolerance derived from the quantization (position: bounding-box diagonal × 2^−bits × 2). The comparison checks:
- the same triangle count (compression never removes triangles);
- the shape deviation within the position tolerance;
- UV and normal values at the nearest corresponding vertex within their quantization step.

A failure blocks export.

### 6. Placement fixes (Requirement 8)

`placement.ts` works on the measured world bounds of the original.

- **Unit candidates:** factors 0.001, 0.01, 0.0254, 10, 100 and 1000 whose result puts the longest side between 0.05 m and 5 m. Each is shown with the resulting width × height × depth; none is preselected.
- **Floor and centre:** with scale `s` and bounds `(min, max)`, the offset is `d = −s·(cx, minY, cz)`, where `cx` and `cz` are the base centre in X and Z.
- **Root transforms:** for each root node of the default scene stored as TRS, `t' = s·t + d`, `r' = r`, `scale' = s·scale` (exact because the added scale is uniform). A root node stored as `matrix` gets `M' = T(d)·S(s)·M`.
- **Refused with a reason** when an animation targets a root node, or when a skin's joints are not all under the moved roots (both would get out of step).

The transform step writes the new root transforms. `ExpectedChanges.placement = { factor, offset, roots }` makes the `transforms` check compare each root node with its expected value (within 1e−6) and every other node exactly, as today. Verification reads the copy's measured bounds and confirms `|minY|` at most 1 cm and the base centred within 1 cm.
### 7. Simplification and Edit mode (Requirement 9)

`simplify.ts` runs per primitive with meshoptimizer's `simplifyWithAttributes`:
- normals and UVs are weighted attributes;
- vertices that are split at UV seams and hard edges stay separate, so those discontinuities are kept;
- the `LockBorder` flag keeps open borders.

Each primitive is simplified on its own, so part boundaries never merge. Nodes, meshes, primitives, materials and names stay. A mesh used by several variants has one geometry, so every variant gets the same result.

- **Target search:** for each mesh, a binary search over the target ratio (6 steps) finds the lowest triangle count whose **measured** deviation (not meshoptimizer's own error estimate) is within the limit. Deviation is in world units, using the largest world scale among the nodes that draw the mesh.
- **Triangle budget:** while the rendered triangles exceed the budget, the next mesh simplified is the one that removes the most triangles per millimetre of deviation. The run stops when the budget is reached, or when no mesh can go further within the limit, and then says so.
- **Shape deviation** (`shapeDeviation.ts`): sample `min(20,000, 4 × triangles)` points uniformly by area on each surface, in both directions, and take the distance to the nearest triangle of the other surface through a uniform grid. It reports the maximum and the 99th percentile; the limit applies to the maximum.
- `ExpectedChanges.geometry` records `{ kind: 'simplified', toleranceM }` for each simplified primitive. The comparison measures the deviation again on the copy and blocks export above the limit. Primitives that were not simplified are still compared exactly.

**Edit mode** (`editDetail.ts`, `simplifyWorker.ts`):
- "Edit detail" in the strip opens a panel with a slider (100 % down to 5 % of the triangles) for "Whole model" or "Selected part" (from the object tree or the viewer selection), showing the triangle count and the measured deviation.
- Without a copy, the original's bytes are attached as an unverified working preview in the optimized slot.
- While the slider moves, the worker returns new index arrays and the copy's Three.js geometry gets `setIndex` in place, with no reload. Updates are debounced to 150 ms. A part of 100,000 triangles takes about 0.2 s to simplify and measure.
- The viewer label reads "Edit preview, not verified", and Download is disabled.
- "Apply" stores the ratios in `simplify.perMesh` and runs Create (the full pipeline and verification). "Discard" restores the indices and leaves the previous copy, if any, unchanged.

### 8. Inspector follows the model on screen (Requirement 4)

`main.ts` builds the inspector context from the Original / Optimized choice, not from whether a view is drawing:

- **Original:** as today.
- **Optimized copy:** `state` is a ready state built from `controller.getOptimized()` (`fileName`, `buffer`, `model`); `analysis` is `{ status: 'done', measurements: verification.measurements }`; `source` is `sourceModelFor(optimized buffer)`; the verdict uses the copy's facts.

`ORIGINAL_CONTEXT_NOTE` is replaced by a context line on every panel, "Showing data for: Original file" or "Showing data for: Optimized copy". It does not say "on screen", so it is also correct without a 3D view. Locate uses the copy's `SceneIndex`. A target that has no object in the copy (for example a removed unused material) shows "This item is not in the optimized copy." The selection is cleared when the choice changes. Export report exports the model the tabs show and is labelled to match.

### 9. Reports (Requirement 5)

- `report.ts` adds `destination` (profile id, each rule with status, value, limit and source), `verdict`, and, when a copy exists, `copy: { bytes, verdict, proof, changes }`.
- `reportHtml.ts` is a pure function `(report, screenshot?) → string`: inline CSS, every value HTML-escaped, no scripts, and no external resource (source links are plain anchors). The screenshot is the viewer canvas captured with `toDataURL('image/png')` right after a render; it is left out when no view is drawing.
- Export report becomes a small menu with "Report (JSON)" and "Report (HTML, printable)". Both files are built in the browser and downloaded through a Blob URL.

## Data Models

```ts
interface ExpectedChanges {
  images: readonly { imageIndex: number; digest: string; width: number; height: number; byteLength: number; mimeType: string }[];
  geometry: ReadonlyMap<string /* `${mesh}/${primitive}` */, { kind: 'simplified' | 'compressed'; toleranceM: number }>;
  placement: { factor: number; offset: [number, number, number]; roots: number[] } | null;
  compression: 'draco' | 'meshopt' | null;
}

interface RuleResult { ruleId: RuleId; status: 'pass' | 'fail' | 'unknown'; value: string | null; limit: string | null; reason?: string }
interface Verdict { profile: Profile['id']; status: 'accepted' | 'accepted-with-warnings' | 'not-accepted' | 'cannot-tell'; results: RuleResult[]; rulesRead: string }
```

The existing `ResizeManifest` becomes `ExpectedChanges.images`, with the MIME type added because re-encoding can change it. All other semantic checks (names, hierarchy, material identities and values, variants, extras, extensions, cameras, skins, animation) stay exact. A new expected extension (`EXT_texture_webp`, a compression extension) is accepted only when `ExpectedChanges` lists it.
## Correctness Properties

Property 1: For any model and profile, the verdict is Not accepted if and only if at least one required rule fails, and Cannot tell is returned only when no required rule fails and at least one cannot be evaluated.

**Validates: Requirements 3.1, 3.2**

Property 2: For any copy, export is allowed only when every difference from the original is listed in `ExpectedChanges` and is within its recorded tolerance.

**Validates: Requirements 6.5, 7.4, 8.3, 9.4, 10.2**

Property 3: For any placement factor `s > 0` and offset `d`, every world point `p` of the original maps to `s·p + d` in the copy, and the copy's measured bounds rest on Y=0 and are centred within 1 cm.

**Validates: Requirements 8.3, 8.4**

Property 4: For any simplified primitive, the measured two-way shape deviation is at most the limit, and the copy has the same nodes, meshes, primitives, materials and names as the original.

**Validates: Requirements 9.1, 9.3, 9.4**

Property 5: For any image and role, a re-encoded image is kept only when it is smaller and its measured error is within the role's tolerance; otherwise the current bytes stay.

**Validates: Requirements 6.3, 6.4**

Property 6: For any run plan, every attempt starts from the original, there are at most three resize steps, no texture is resized below the floor or enlarged, every texture above the largest-side budget is capped in every attempt, and when the original meets every budget no attempt resizes or simplifies.

**Validates: Requirements 2.2, 2.4, 2.6**

Property 7: For any compressed file within the safety limits, the preflight bound is at least the decoded size, and the decoded plain GLB has the node, mesh, primitive and material structure the compressed JSON declares.

**Validates: Requirements 7.1, 7.2**

Property 8: For any profile and any budget edit, the budgets used by the inspection, the verdict and the run plan are the same values the dialog shows.

**Validates: Requirements 1.2, 1.3, 2.1**

## Error Handling

- Every new step fails closed. An encoder, simplifier or decoder error ends that attempt with its message; the run goes on with the next attempt or keeps the best verified copy; nothing unverified is offered for download.
- WebAssembly that cannot start (old browser, CSP) makes the dependent option unavailable with the reason, the same way the resize self-test works today.
- A compressed file that cannot be decoded is shown as "could not be decoded". The JSON-level facts are still analysed, as today for unsupported data.
- Placement and unit fixes that are refused (animated root, skin outside the roots) say why and are not offered.
- The verdict is never Accepted when a required rule could not be evaluated.
- Edit mode keeps the original untouched. A preview that fails to update keeps the last good state and shows the error.

## Testing Strategy

- **Unit and property tests (fast-check):** verdict rules (Property 1); `runPlan` (Property 6); placement math with random TRS and matrix roots (Property 3); tolerance metrics on synthetic images, including a JPEG of a normal map that must be refused (Property 5); shape deviation on analytic meshes, for example a plane displaced by a known distance; settings and profile round trips (Property 8).
- **Real-engine tests:** simplification of a dense fixture within 1 mm, with the full semantic comparison (Property 4); Draco and Meshopt round trips of the lounge chair, decompressed and compared (Properties 2 and 7); a crafted copy with an unlisted change (a moved non-root node) next to a placement fix must be blocked (Property 2).
- **Profiles:** each rule against one fixture that passes and one that fails; the bundled samples against each profile, with the expected verdicts pinned.
- **Inspector context:** switching Original / Optimized changes the counts and contents of the three tabs; Locate on a target that exists only in the original.
- **Reports:** the HTML has no `<script`; a material named `<img onerror=x>` stays text; the JSON schema test is extended.
- **Browser scripts:** the existing suites gain checks for the profile switch, the verdict, a Create run that re-encodes and compresses, reopening the compressed download, the Edit mode slider and the HTML export. The owner runs the browser checks; the scripts are kept up to date.
- After the last change of each task group: all unit tests, `tsc --noEmit` and the build.