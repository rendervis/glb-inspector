# Safety limits and what they do (and do not) protect

GLB Inspector opens files you choose, entirely inside your browser tab. A hostile or simply huge file can freeze or crash a tab, so the app refuses work that is clearly too big **before** it starts. This page states exactly what is protected and what is not.

## Hard limits are not Budgets

- **Budgets** (the Budgets dialog) are quality thresholds for catalog readiness. Going over one produces a warning; the file still opens.
- **Hard limits** are fixed in `src/safety/limits.ts`, are deeply frozen, and cannot be changed from settings, storage or the URL. Going over one means the 3D preview and the analyses are not started for that file. The message names the limit, the value and the maximum.

| Limit | Value | Why |
| --- | --- | --- |
| `maxFileBytes` | 100 MiB | The whole file is held in memory, then copied for the analysis worker. |
| `maxJsonBytes` | 16 MiB | The JSON chunk is decoded and parsed on the main thread, which cannot be interrupted. |
| `maxNodes` | 50,000 | Scene-graph construction and the hierarchy panel scale with the node count. |
| `maxNodeDepth` | 512 | Deep or cyclic hierarchies make recursive scene code unsafe. |
| `maxVertices` | 3,000,000 | Declared vertex data is uploaded to the GPU. |
| `maxIndices` | 12,000,000 | Declared index data is uploaded to the GPU. |
| `maxRenderedTriangles` | 20,000,000 | Triangles drawn per frame, instances included. |
| `maxInstancesPerNode` | 100,000 | EXT_mesh_gpu_instancing multiplies drawn triangles. |
| `maxImageSide` | 8,192 px | Largest texture edge most GPUs accept; larger images are decoded for nothing. |
| `maxDecodedTextureBytes` | 512 MiB | Estimated decoded size of all texture references with a full mip chain (width x height x 4 x 4/3). |
| `readDeadlineMs` | 30 s | A read that never finishes must not block the next file. |
| `parseDeadlineMs` | 60 s | Parsing is abandoned (its result is released) after this time; synchronous work cannot be interrupted. |
| `analysisDeadlineMs` | 45 s | The analysis worker is terminated after this time. |
| `maxOptimizeMemoryBytes` | 1024 MiB | Estimated aggregate of the original, worker copies, working document, output, image processing and both preview models. |
| `maxConcurrentResizes` | 2 | Each resize holds the encoded image, the decoded pixels, a resampled copy and the encoded result at once. |
| `maxResizeImagePixels` | 16,777,216 px | Per-image decoded size cap for resizing (4096 x 4096); larger images are listed but cannot be resized here. |
| `maxOptimizeTextures` | 256 | Bounds the texture table and the number of resize tasks; above it only dedup and prune are offered. |
| `resizeTaskDeadlineMs` | 30 s | One image must not hold a worker for the whole run. |
| `optimizeDeadlineMs` | 180 s | Whole optimization run including the verification analysis, which keeps its own limit. |
| `maxAccessorBytes` | 128 MiB | The loader allocates count x components x size bytes for an accessor that has no data (and copies sparse ones), whatever the file size. |
| `maxDecodedGeometryBytes` | 512 MiB | Sum of every accessor the loader may allocate, attributes, morph targets, animation and skin data included. |
| `decompressDeadlineMs` | 30 s | Decoding Draco or Meshopt geometry runs in a worker that is terminated after this time; the file is then shown as not decoded. |
| `editModeMaxTriangles` | 2,000,000 | Edit detail keeps the original geometry in a worker and simplifies it on every slider move; above this many triangles to simplify it is not offered. |
| `maxAbandonedParsers` | 1 | At most one parser that outlived its deadline is tolerated; further loads are refused until it settles. |

The numbers are conservative engineering choices, not measurements of any particular device. They are deliberately lower than what a high-end desktop could handle.

## Order of defences

1. **Size gate.** `File.size` (or `Content-Length` for the bundled samples) is compared with `maxFileBytes` *before* `arrayBuffer()` is called. Sample downloads are also counted while streaming and cancelled at the cap, so a missing or false `Content-Length` does not help.
2. **Container gate.** The JSON chunk length is compared with `maxJsonBytes` before it is decoded or parsed.
3. **Preflight** (`src/safety/preflight.ts`). Pure code that reads declared counts and image *headers* only, before the glTF loader, any image decoder, the Khronos validator or any GPU upload. It allocates nothing in proportion to a declared value. It checks:
   - **every accessor the loader may allocate for** (attributes, morph targets, animation and skin data, sparse data): `count x components x component size` per accessor against `maxAccessorBytes`, and their sum against `maxDecodedGeometryBytes`. The loader creates a zero-filled array of that size for an accessor with no data, so a tiny file can otherwise ask for gigabytes;
   - that every attribute (and morph-target attribute) of a primitive has the same count as its POSITION, because a mismatch is otherwise found only after allocation;
   - **the whole node graph the loader will build**: every scene and every node (cameras and animations reach nodes that no scene lists), for cycles and depth, not only the default scene; rendered triangles are counted across every scene;
   - node count, vertices, indices, instance counts, each image's declared side, and the **aggregate** decoded texture size, so many images that are each acceptable still add up.
4. **Defence in depth.** The analysis code runs Preflight again inside the worker.
5. **One load slot.** A new request aborts the running one and replaces any waiting one; requests made in the same turn are coalesced, so rapid selections never start a pile of reads or parses. The slot is held until the underlying read settles or its deadline passes.
6. **Deadlines.** Reads and parses are raced against their deadline; the analysis worker is terminated at its deadline and the run can be retried with a fresh worker. Nothing from an unfinished run is shown.
7. **Cleanup.** Models produced by superseded or timed-out parses are released exactly once; decoded `ImageBitmap`s are closed when a model is disposed.
8. **WebGL context loss.** The viewer prevents the default, stops drawing, shows a recoverable notice, rebuilds its environment if the browser restores the context, and offers *Recreate 3D view*. Findings, the hierarchy and report export keep working.

## Indeterminate estimates are refused

If a size cannot be bounded before decoding, the file is refused for preview and says why. That covers KTX2/Basis images, images whose header cannot be read, and accessors without a usable count. Draco and Meshopt geometry is different: its decoded size is bounded from the accessor counts (Draco) or from count x byte stride (Meshopt) before anything is decoded, and a file over the limits is refused. Only then is it decoded, in the decompress worker (see the last section).

## What is NOT protected

- **A Web Worker does not protect the main thread or the GPU.** The container, JSON parse, scene construction and GPU upload for the 3D preview happen on the main thread. A file under every limit can still make the tab slow, and one that is slow *inside* a synchronous step cannot be interrupted. The deadlines for reading and parsing only stop the app from *waiting*; the abandoned work finishes in the background and its result is released.
- **Estimates are not measurements.** They come from declared sizes in the file. A file can lie in ways that fit under every limit; a file can also be fine yet over a limit, and will be refused.
- **File reads cannot be cancelled** (`File.arrayBuffer()` has no abort). A superseded read is waited for, up to its deadline.
- **Memory outside the limits** (browser extensions, other tabs, a small GPU) is not considered.
- Limits are not a security boundary against a determined attacker; the app has no server and nothing leaves the browser, but a malicious file can still waste your time and memory up to these limits.

## How this is tested

Unit and property tests use small synthetic buffers whose headers *declare* dangerous values; none allocates memory in proportion to a declared size. Instrumented loader, decoder and worker stand-ins assert zero calls after a violation. The real-browser script (`node scripts/verify-browser.mjs`) additionally attaches a 100 MiB + 1 byte file (written as a zero-filled file in a temp folder and deleted afterwards) and a tiny GLB whose PNG header declares 20000 x 20000 pixels, and checks that `Blob.prototype.arrayBuffer`, `createImageBitmap` and `Worker` were never called. It also checks the analysis timeout, rapid replacement and WebGL context loss.

## Parsing is bounded by the work that is really running (parser slot)

Cancelling a wait does not stop JavaScript work. An earlier version raced the model parse against a deadline and, when the wait was cancelled (a newer file was chosen, or the deadline passed), started the next parse while the first one was still running, so parses could pile up. This is fixed in `src/parserSlot.ts`:

- The slot is released **only when the underlying parser settles**, never because a wait was cancelled. The newest request still wins: older waiting requests are dropped, and a model that arrives late is released, never shown.
- A parser that outlives its deadline becomes the single **abandoned** parser (`maxAbandonedParsers` = 1). While it exists, new loads are refused at once with a message asking the user to reload the page (a file is not even read just to be refused). When the abandoned parser finally settles, loading works again and a notice says so.
- `src/controller.parsers.test.ts` measures the **maximum number of simultaneously active underlying parsers** for sequential, rapidly repeated and deadline-expired loads, and over random sequences. It must be 1. Making the slot release on cancel (the old behaviour) makes those tests fail.
- The preview parse of an optimized copy goes through the same slot.

## Reduce file size: what it protects and what it does not

The workflow works on **a copy**; the original bytes are only ever copied, never modified or transferred. It is deliberately conservative:

| Step | What is done | What is never done |
| --- | --- | --- |
| Share exact duplicate data | `dedup` from `@gltf-transform/functions` for **accessor and image payloads only** | Materials and meshes are never merged, even with equal values and an equal name or no name: each assigned material slot and each part stays a separate identity a configurator can change; the hierarchy is not flattened |
| Remove data nothing uses | `prune` for accessors, meshes, materials and textures that nothing refers to (plus the orphaned primitives of a removed mesh) | Nodes, skins, cameras and animations are never removed; UV sets, tangents, extras and solid-colour textures are kept |
| Texture resizing | Only the textures the user picks, to a maximum side the user types; aspect ratio kept; never enlarged; PNG stays PNG and JPEG stays JPEG | No KTX2; no format change unless the re-encoded image passes a measured tolerance for its role (colour, normal, packed, mask, blend); WebP only when the browser really produces it and the destination allows it; no resizing of a packed or normal map that has transparency |

Everything is checked against a fixed allow-list **before** anything is rewritten: the file is refused, naming the item and where it is, if it declares or uses any extension other than the 12 the module can preserve (`KHR_materials_unlit`, `_emissive_strength`, `_ior`, `_specular`, `_clearcoat`, `_sheen`, `_transmission`, `_volume`, `_variants`, `KHR_texture_transform`, `KHR_lights_punctual`, `KHR_mesh_quantization`), has images that are not PNG or JPEG, or refers to external files. The library would otherwise drop unknown extensions silently.

Resource limits for the workflow (fixed, separate from the Budgets):

- An **estimate** of the working memory (original, worker copies, working document, output, image processing, both preview models) is made before starting and the run is refused with the numbers if it is over `maxOptimizeMemoryBytes`. A **meter** then counts real buffer lengths and decoded image sizes during the run and stops it if the budget is passed. Memory inside a worker cannot be read directly, so both are conservative arithmetic, not measurements.
- At most `maxConcurrentResizes` images are resized at once, each in its own worker; one image may take at most `resizeTaskDeadlineMs`, the whole run at most `optimizeDeadlineMs`. Cancel, a deadline, a failure, opening another file and closing the page all terminate every worker, clear every timer and release every buffer and download URL.
- The viewer renders **one** model at a time. The hidden model's GPU memory is freed (it is uploaded again if shown), its decoded images are kept so it can be shown again, and only the controller ever releases a model for good.

How the copy is checked before it can be exported (all of these fail closed: anything that cannot be read or compared blocks the download):

- Size, container and Preflight, a preview parse and the full analysis, exactly as for an opened file.
- **Preservation**, compared in a cancellable worker without using the transform library: names and hierarchy, transforms, scenes and the default scene, which parts share a mesh, which parts share a material slot (equal-looking materials must stay separate), material values with every texture reference **resolved** to its image bytes, sampler, UV set and transform (a resized image is accepted only if its bytes match the resize manifest), variants, extras (file, asset, scenes, nodes, meshes, materials, primitives, animations), supported extension values (light intensity and the like), cameras and skins, attribute sets, morph weights, geometry data and animation. Each accessor and image is decoded and hashed once, however many parts share it.
- **Validator errors by occurrence**: an error code at a location (indices replaced by unique names where possible) that the original did not have blocks the download, even if another error disappeared. Truncated validator output blocks it too.
- The export decision is enforced by the session itself: a copy that failed any of this never gets a download URL, whatever the interface shows.
- Found by these checks: glTF-Transform 4.5.1 writes `zfar: 100` for a perspective camera that had no far plane; such a copy is reported as changed and is not offered.

- **Texture names and extras.** glTF-Transform 4.5.1 has no object for a glTF texture entry and drops its own `name` and `extras` on every rewrite; the comparison treats that as a changed binding and blocks the copy. The transform therefore records them per material slot from the input and writes them back to the output entry each slot points at (`src/optimize/transform/textureIdentity.ts`); two differently named textures that the output would merge into one are refused instead. Found on the CC0 SheenChair model, whose seven textures are named.

What this does **not** protect:

- The optimized copy is parsed for preview on the **main thread**, like any file. The same limits apply to it, but a Web Worker does not protect main-thread parsing or GPU memory.
- Canvas decoding of an image happens in a worker, but a browser may still use a lot of memory for a large image; `maxResizeImagePixels` bounds this, and larger images are listed but not resized.
- A canvas stores colours premultiplied, so a resized image is **read back and compared** with what was intended before it is accepted (exact for opaque PNG and for alpha; a measured bound for colour under transparency; a mean-error bound for JPEG). If the check fails, or the result would not be smaller, the original image is kept and the reason is shown.
- Out of scope in this version, and with no working control: UV unwrapping or repacking, texture re-baking, quad output, USDZ and any backend. Topology repair is not offered either.

## Surface diagnostics are bounded

Winding consistency, open and non-manifold edges, UV overlap, texel density and part intersections run in the analysis worker with fixed work budgets (`SURFACE_BUDGET` in `src/analysis/surfaces.ts`): 2 million triangles for topology, a 256 x 256 UV grid with a cell-visit budget, at most 60,000 triangles per part, 2,000 candidate part pairs and 4 million triangle tests for intersections. Work that does not fit is listed as untested, which makes the check "not checked", never passed. Items that could not be read are carried into the UV overlap, texel density and part-intersection checks as untested, so a subset is "partly checked" with its findings kept and the rest named; "not applicable" (nothing to check) is kept apart from "could not be tested". Results that are often intentional for furniture (open panels, stacked or mirrored UVs, parts overlapping at joints, uneven texel density) are review items with evidence and object targets. Nothing is repaired.
### Part intersections: an aggregate budget before allocation

Every node that draws a mesh is its own part, so a mesh reused by 6,000 nodes is 6,000 parts. The stage works in four steps so that nothing large is allocated before it is paid for: (1) parts are planned from triangle counts and transformed local bounds only, with no triangle copies; (2) a broad phase on those boxes (sorted on x) finds overlapping pairs, bounded by `broadPhaseTests` (20,000,000) and `candidatePairs` (2,000); (3) world-space triangles for the parts of those pairs are reserved from ONE budget of `intersectionTriangles` (750,000) and `intersectionBytes` (64 MiB, the scratch candidate lists included) and allocated as one exactly sized array per part, with no repeated concatenation; (4) only pairs whose parts were both reserved are tested, within `triTriTests` (4,000,000). Parts or pairs that did not fit are named in the result with the number of bytes materializing everything would have taken. The reproduction (6,000 nodes, one 3,000-triangle mesh, 292,380 bytes, passes Preflight) would have needed 1,296,000,000 bytes and allocates 54,024,000.

## Fit to a file-size budget

The budget workflow tries up to four candidates one after another (cleanup only, then at most three smaller preset resolutions) inside ONE run: one `optimizeDeadlineMs` timer (not one per attempt), one memory meter and one estimate that also counts the copy kept between attempts (never larger than the original). Every candidate is made from the original bytes and the original image bytes; a candidate is verified like any copy (the same gate and the same session export rule) and a copy that fails verification is never kept. The run stops at the first verified copy at or under the target, and when the original already meets the target only the lossless cleanup attempt is made (no resolution is ever traded for a target that is already met). Cancel, the deadline, a failure and opening another file terminate every worker, clear every timer and release every buffer, including the kept copy. The target is not guaranteed and the explanation uses only evidence (for example "Other model data alone is above the target"), never an assumption.

## WebAssembly codecs and the Content-Security-Policy

Compressed geometry (Draco, Meshopt) and mesh simplification run as WebAssembly inside our own Web Workers. For that the page's `script-src` is `'self' 'wasm-unsafe-eval'`. Nothing else in the policy changed.

- `'wasm-unsafe-eval'` allows the browser to compile and instantiate WebAssembly. It does **not** allow JavaScript `eval`, `new Function`, inline scripts or scripts from other origins; those stay blocked.
- The codecs are bundled and served from the app origin. `meshoptimizer` embeds its WebAssembly in its JavaScript. The Draco `.wasm` files are copied by `scripts/copy-draco.mjs` to `public/draco/` and delivered as `dist/draco/`, and are loaded with a path relative to the app's base URL. No CDN or external URL is used; `npm run build` fails (`scripts/check-dist.mjs`) if the Draco files are missing or a bundle names an external codec host.
- three.js `DRACOLoader` is not used. It starts its worker from a `blob:` URL, which `worker-src 'self'` forbids. Draco files are decompressed in our own worker instead.

- Draco and Meshopt geometry is decoded in its own worker (`decompressDeadlineMs`) only after the preflight has bounded the decoded size; the plain result goes through the preflight again. A file that cannot be decoded in time is shown as not decoded and is never previewed.

## Workers are network-locked, and the one same-origin read

Every worker (analysis, resize and encode, semantic comparison, transform, decompress, simplify) imports `src/analysis/lockdownWorker.ts` first. It disables the worker's own network primitives (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts`, `WebTransport`), so a library or a crafted file cannot make a request from a worker.

The Draco decoder and encoder need their `.wasm` file. `src/optimize/sameOriginFetch.ts` is imported **before** the lockdown and captures `fetch` for that one purpose: `sameOriginBytes` reads only `BASE_URL + draco/<name>.wasm` from the app origin, and refuses any other path, any other origin, a query string or credentials, and does not follow redirects. The bytes are handed to the codec as a buffer. Meshopt needs no read because its WebAssembly is embedded in its JavaScript.

## Edit detail and compressed files: limits that apply

- `decompressDeadlineMs` (30 s) ends the decompress worker. A file whose geometry was not decoded in time is shown as not decoded, never previewed, and the original bytes are not replaced.
- A decoded (plain) copy is made only for preview, analysis and comparison. The download of an unchanged original is the original bytes.
- `editModeMaxTriangles` (2,000,000) bounds Edit detail. The simplify worker holds the original geometry and answers one request at a time (calls are throttled to at most one every 250 ms while the slider moves, with one more at rest; each carries the session, target and request number, a result that does not match the current ones is dropped, and an error keeps the last good preview); the on-screen result is labelled "Edit preview, not verified" and cannot be downloaded. Apply runs the normal Create run, which verifies the copy; Discard restores the previous state.
- Anything a step changes must be listed in the expected-change manifest (images and MIME types, geometry with its tolerance, UV mapping, placement, compression). A change that is not listed, or that is outside its tolerance, blocks the export.
- **UV edits** are baked into plain float TEXCOORD data. The manifest lists each edited primitive with its matrix, and verification requires the written UVs to equal the expected values within a float tolerance, every other primitive (including one that shared the original accessor, which is split first) to stay exactly the same, and any unlisted UV change to fail. A non-finite value is refused. The edit is refused for quantized, sparse, Draco or Meshopt UVs, for a different UV set per texture slot and for an existing `KHR_texture_transform`. No UV changes happen before Apply.
- **Placement (Set pivot, Move object, Fix units)** is listed in the manifest and checked by measuring the copy's world bounds: the chosen anchor point must lie at the origin plus the Move offset within 1 cm. It writes only the transforms of the root nodes, is refused for animated roots, skins outside the roots and approximate bounds, and is never chosen automatically.
- **WebP colour profile.** Chrome's WebP encoder writes an ICCP (sRGB) chunk. glTF ignores embedded profiles and the Khronos validator reports them, so `src/optimize/webpClean.ts` removes the chunk from re-encoded WebP images; the pixels are not touched and the image is still compared with its tolerance.
