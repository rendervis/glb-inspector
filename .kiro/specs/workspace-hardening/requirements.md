# Requirements Document

## Introduction

This spec hardens the existing GLB Inspector (spec `.kiro/specs/glb-inspector/`, including Amendment A and Amendment B, which stay unchanged). An independent review found concrete problems in six areas: the desktop workspace layout, the measured-bounds annotations, the header, resource safety when opening hostile or oversized files, missing regression coverage, and contest-submission documentation.

Scope rules that apply to every requirement below:

- The analysis, the findings model, the glTF source associations (SourceModel, SceneIndex) and the single-owner resource lifecycle stay as they are. InspectorController remains the only owner that disposes models; Viewer only shows and hides them.
- No second rendering engine is added and the architecture is not broadly rewritten.
- Repair and optimization remain pending: they are not built and no controls for them are shown.
- The user-configurable Budgets only produce warnings. They are not safety limits. Safety limits are a separate, fixed set (Requirement 5).
- Nothing is published, pushed or submitted by this work.

Each requirement ends with a **Verification** line naming how it is checked: **Automated** (Vitest and fast-check, jsdom or instrumented dependencies), **Browser** (the scripted real-browser run in `scripts/verify-browser.mjs`), or **Documentation** (reviewed text or files). Requirement 14 maps these in a table.

## Glossary

- **GLB Inspector**: The browser-only application described by the glb-inspector spec.
- **Workspace**: The desktop region containing the Hierarchy Panel, the Viewport and the Inspector Panel.
- **Hierarchy Panel**: The left panel (`#panel-objects`) listing scene objects.
- **Inspector Panel**: The right panel (`#inspector`) with the Issues, Materials and Textures tabs and their accordions.
- **Viewport**: The centre pane (`#viewer-pane`) containing the 3D canvas, toolbars and annotation layer.
- **Viewport Rectangle**: The bounding client rectangle of the Viewport.
- **Desktop Layout**: The layout used at window widths of 900 px and above.
- **Mobile Layout**: The layout used at window widths below 900 px, where the Mobile Tabs replace the three columns.
- **Short Window**: A window whose height is below 600 px.
- **Accordion**: A collapsible `details` section inside the Inspector Panel.
- **Bounds Annotation**: The dimension graphics drawn for the measured world-space bounds of the model.
- **Dimension Line**: A thin line with an endpoint tick at each end that shows one measured extent (width, height or depth).
- **Extension Line**: A thin line from a bounds corner to the end of a Dimension Line, placed offset from the furniture silhouette.
- **Dimension Label**: The text showing a measured value and its unit at a Dimension Line.
- **Reserved Region**: A screen rectangle occupied by a toolbar, hint or selection label in the Viewport, where no Dimension Label may be placed.
- **Header Artwork**: The decorative image `header-art` shown in the header, delivered from an optimized derivative of `public/assets/haunted-lab-header.png`.
- **Source Artwork**: The supplied 2172 x 724 transparent PNG (about 1.3 MB) at `public/assets/haunted-lab-header.png`.
- **Hard Limit**: A fixed, documented safety limit that rejects a file or stops a stage. Hard Limits are defined in one module, separate from Budgets.
- **Budget**: A user-configurable warning threshold (file size, triangles, materials, texture size) from the glb-inspector spec.
- **Preflight**: A cheap inspection of file size, GLB container, JSON chunk, declared counts and image header dimensions that runs before geometry decoding, image decoding or GPU upload.
- **Resource Estimate**: A number computed in Preflight for decoded texture memory, vertices, indices, rendered triangles (including instancing), JSON size or node depth.
- **Indeterminate Estimate**: A Resource Estimate that cannot be computed, for example because an image header is unreadable, an accessor count is missing, or a compressed extension hides the real size.
- **Load Slot**: One of a bounded number of concurrent file read and parse operations.
- **Load Request**: A request to open a file from the picker, drag and drop, or the Samples menu.
- **Analysis Deadline**: The maximum wall-clock time allowed for one worker analysis run.
- **Recoverable Result**: A state in which the file name and size, the reason for the stop and the available actions are shown, and the user can open another file without reloading the page.
- **Not Checked**: The check status defined in the glb-inspector spec Requirement 15, always shown with a reason.
- **Context Loss**: A `webglcontextlost` event on the renderer canvas.
- **Kiro Contribution Record**: The documentation section that states which work was produced by Kiro and which by other tools.
- **Submission Checklist**: The documentation list of Kiroween 2026 submission requirements with their status.
- **Verification Script**: `scripts/verify-browser.mjs`, the scripted headless Chrome or Edge run.

## Requirements

### Requirement 1: Desktop workspace layout

**User Story:** As a catalog publisher, I want the viewport to fill the remaining window height regardless of what the inspector shows, so that opening panels never resizes or shifts my 3D view.

#### Acceptance Criteria

1. THE GLB Inspector SHALL place the header, the summary strip, the Mobile Tabs and the Workspace into named grid areas of `.app`, so that the Workspace is assigned to the flexible row independent of whether the Mobile Tabs are displayed.
2. WHILE the Desktop Layout is active, THE Workspace SHALL occupy the full height remaining between the summary strip and the bottom of the window.
3. THE GLB Inspector SHALL set `min-height: 0` and `min-width: 0` on every grid or flex item in the sizing chain from `.app` to the Hierarchy Panel list, the Viewport and the Inspector Panel tab panels.
4. WHILE the Desktop Layout is active, THE Hierarchy Panel SHALL scroll its object list independently of the Inspector Panel and the Viewport.
5. WHILE the Desktop Layout is active, THE Inspector Panel SHALL scroll its active tab panel independently of the Hierarchy Panel and the Viewport.
6. WHEN the user expands or collapses any Accordion, THE GLB Inspector SHALL keep the Viewport Rectangle width and height within 2 px of their previous values.
7. WHEN the user switches between the Issues, Materials and Textures tabs, THE GLB Inspector SHALL keep the Viewport Rectangle width and height within 2 px of their previous values.
8. WHEN the Inspector Panel displays findings whose text is longer than the panel height, THE GLB Inspector SHALL keep the Viewport Rectangle width and height within 2 px of their previous values.
9. WHEN inspector content changes, THE Viewer SHALL leave the camera position, target and zoom unchanged.
10. WHILE the Mobile Layout is active, THE GLB Inspector SHALL show the Objects, Viewer and Findings tabs and SHALL keep the Viewport at least 340 px wide and 400 px tall, as required by glb-inspector Requirement 13.4.
11. WHILE a Short Window is active in the Desktop Layout, THE Workspace SHALL remain usable by keeping the Viewport at least 240 px tall and letting the page content above the Workspace scroll rather than overlap it.
12. THE Viewport toolbars (view modes, mode hint, viewport actions and selection label) SHALL remain readable, with text contrast of at least 4.5:1 against their backgrounds, and SHALL NOT cover a Dimension Label (see Requirement 2).

**Verification:** Browser (criteria 1 to 11, with the Verification Script measuring rectangles at 1440 x 900, 1280 x 720, 1024 x 600 and 390 x 844 px); Automated for the stylesheet structure checks in criteria 1 and 3 where they can be read from the CSS text.

### Requirement 2: Measured bounds annotations

**User Story:** As a catalog publisher, I want clear dimension graphics around the model, so that I can read its width, height and depth without a crowd of overlapping labels.

#### Acceptance Criteria

1. THE Viewer SHALL draw the Bounds Annotation as Dimension Lines with Extension Lines and consistent endpoint ticks, instead of labels placed on the corners or edge midpoints of a cube.
2. THE Viewer SHALL offset each Dimension Line from the projected silhouette of the bounds by a fixed screen distance, so that the line does not overlap the furniture.
3. WHEN the camera changes, THE Viewer SHALL choose, for each of width, height and depth, the candidate bounds edge that is visible, closest to the screen boundary of the projected bounds and furthest from the other Dimension Lines.
4. THE Viewer SHALL display each Dimension Label with the value taken from the measured Bounds and the unit used by the glb-inspector spec, using one precision for all three labels.
5. WHEN two Dimension Labels would overlap, THE Viewer SHALL move or hide the lower-priority label so that no two labels overlap. The priority order SHALL be height, width, depth.
6. THE Viewer SHALL treat each toolbar, hint and selection label as a Reserved Region and SHALL NOT place a Dimension Label inside it.
7. IF an annotation endpoint is behind the camera, outside the clip volume, or projects to a non-finite coordinate, THEN THE Viewer SHALL hide that annotation.
8. IF the Viewport has insufficient free space for all annotations, THEN THE Viewer SHALL show fewer annotations in the priority order of criterion 5 and SHALL show at least the height annotation when it fits.
9. THE Viewer SHALL provide a Bounds toggle that shows and hides the whole Bounds Annotation, and SHALL keep the toggle state when a model is replaced.
10. THE Viewer SHALL leave the transform of every model object unchanged when drawing, updating or hiding the Bounds Annotation.
11. WHEN the user orbits, resizes the Viewport or frames a selection, THE Viewer SHALL recompute the Bounds Annotation in the same frame in which the camera or size changed.
12. WHILE the Mobile Layout is active, THE Viewer SHALL keep every visible Dimension Label inside the Viewport and unclipped.
13. THE Bounds Annotation SHALL stay in the annotation layer, which is `aria-hidden` and has `pointer-events: none`.

**Verification:** Automated (anchor selection, collision avoidance, Reserved Region, behind-camera hiding, unit and precision, transform invariance, with fast-check where a property is stated over random camera poses); Browser (labels inside the Viewport and non-overlapping at desktop and mobile widths after orbit, resize and frame selection).

### Requirement 3: Header artwork

**User Story:** As a catalog publisher, I want the header to carry the supplied artwork without crowding the controls, so that the tool looks distinctive and stays easy to use.

#### Acceptance Criteria

1. THE GLB Inspector SHALL show the Header Artwork inside the existing compact header, in a slot with a fixed maximum height no greater than the header content height and a fixed maximum width.
2. WHILE the window is narrower than a documented breakpoint at which the title, file chip, Local only badge and actions would otherwise wrap or be cropped, THE GLB Inspector SHALL hide the Header Artwork.
3. THE GLB Inspector SHALL keep the title, the file name, the Local only badge and the header controls as real HTML text and controls, not as part of the image.
4. THE Header Artwork element SHALL have `alt=""` and `aria-hidden="true"`.
5. THE GLB Inspector SHALL deliver the Header Artwork from an optimized derivative that preserves the alpha channel, is sized for the slot at up to 2x pixel density, and is smaller than 150 KB.
6. THE production build SHALL exclude the Source Artwork, so that the 1.3 MB file does not appear in `dist/`.
7. THE build or asset script SHALL produce the derivative reproducibly from the Source Artwork, and the documentation SHALL name the command.
8. THE Header Artwork SHALL NOT contain Kiro, AWS or event logos, and THE GLB Inspector SHALL NOT rasterize the header text or controls.
9. WHERE a scan animation is provided, THE GLB Inspector SHALL run it only while the analysis status is running and SHALL stop it when the status becomes done, failed or cancelled.
10. WHERE a scan animation is provided, THE GLB Inspector SHALL NOT start it WHEN the user prefers reduced motion.
11. WHERE a scan animation is provided, THE GLB Inspector SHALL NOT display text, markers or colours that imply a defect was detected.
12. THE page Content-Security-Policy SHALL continue to allow the Header Artwork, which is served from the same origin.

**Verification:** Automated (animation bound to analysis state, reduced-motion handling, attributes, absence of the Source Artwork from `dist/` after a build); Browser (artwork visible at desktop widths, hidden at narrower widths, no header control cropped, transparency preserved); Documentation (derivative size, command and provenance).

### Requirement 4: Resource safety model and documentation

**User Story:** As a catalog publisher, I want the tool to refuse files that could freeze or crash my browser tab, and to be honest about what it can and cannot protect, so that I can trust it with files I did not make.

#### Acceptance Criteria

1. THE GLB Inspector SHALL define all Hard Limits in one module, with a name, value, unit and rationale for each, and SHALL keep them separate from the Budget settings.
2. THE GLB Inspector SHALL NOT allow the user to raise a Hard Limit through the Budgets dialog or stored settings.
3. THE README SHALL state that a Web Worker does not protect main-thread parsing, and does not protect GPU memory, by itself, and SHALL list which stages run on the main thread.
4. THE README SHALL list every Hard Limit with its value and rationale, and SHALL state that the limits are conservative estimates and not guarantees.
5. THE GLB Inspector SHALL NOT assume that a small compressed file is cheap to decode.
6. WHEN a Hard Limit rejects a file, THE GLB Inspector SHALL show the limit name, the measured or estimated value, the limit value and the fact that the check is separate from the Budgets.

**Verification:** Automated (limits module is the single source; settings cannot change it); Documentation (README statements and limit table).

### Requirement 5: File size limit before reading

**User Story:** As a catalog publisher, I want an oversized file to be refused before the browser reads it into memory, so that a huge file cannot exhaust the tab.

#### Acceptance Criteria

1. WHEN a Load Request comes from the file picker or from drag and drop, THE Controller SHALL compare `File.size` with the file-size Hard Limit before calling `arrayBuffer()` or any other read.
2. IF `File.size` is greater than the file-size Hard Limit, THEN THE Controller SHALL enter a Recoverable Result with the reason, SHALL NOT call `arrayBuffer()`, and SHALL NOT call the model parser.
3. WHEN a Load Request comes from the Samples menu, THE GLB Inspector SHALL read the `Content-Length` response header and SHALL reject the sample before reading the body IF the header value is greater than the file-size Hard Limit.
4. WHEN a sample response has no usable `Content-Length`, or the header is smaller than the real body, THE GLB Inspector SHALL read the body as a stream, count the bytes, and abort the read as soon as the count exceeds the file-size Hard Limit.
5. THE file-size Hard Limit SHALL be defined separately from the file-size Budget, and a file that exceeds only the Budget SHALL still be opened and reported with the existing warning.
6. IF a `File` reports a size of 0 or a non-finite size, THEN THE Controller SHALL show an invalid-file result and SHALL NOT call the model parser.

**Verification:** Automated (a fake File whose `arrayBuffer` and parser are spies; a mocked `fetch` with and without `Content-Length` and with a streaming body; no real large allocation).

### Requirement 6: Preflight of structure and declared resources

**User Story:** As a catalog publisher, I want suspicious resource requirements detected from the file's headers, so that the tool rejects a decompression-style or count-inflated file before decoding it.

#### Acceptance Criteria

1. WHEN a file has passed container validation and external-reference blocking, THE GLB Inspector SHALL run Preflight BEFORE the glTF loader is invoked, before any image is decoded, and before any GPU upload.
2. THE Preflight SHALL read the image dimensions of each embedded PNG and JPEG from the file header bytes, without decoding pixel data.
3. THE Preflight SHALL compute these Resource Estimates, each with its own Hard Limit: JSON chunk size, node count, node depth, total decoded texture memory (width x height x 4 bytes x 4/3 for mipmaps, summed over all images), total vertex count, total index count, and total rendered triangles including node reuse and `EXT_mesh_gpu_instancing`.
4. THE Preflight SHALL apply a Hard Limit to the aggregate of each estimate in addition to any per-item limit, so that many images each below the per-texture limit can still be rejected.
5. IF any Resource Estimate exceeds its Hard Limit, THEN THE GLB Inspector SHALL reject the file for preview with a Recoverable Result that names the estimate, its value and the limit, and SHALL NOT call the glTF loader.
6. IF a Resource Estimate is an Indeterminate Estimate, THEN THE GLB Inspector SHALL reject the file for preview, SHALL report which estimate was indeterminate and why, and SHALL list the dependent checks as Not Checked with that reason.
7. IF a file uses an extension or image format whose decoded size the Preflight cannot determine (for example KTX2, Basis, Draco or meshopt compressed data), THEN THE GLB Inspector SHALL treat the estimate as an Indeterminate Estimate.
8. WHILE the Preflight rejects a file for preview, THE GLB Inspector SHALL still report the file name and size, and the container and Preflight findings, in the Inspector Panel.
9. THE Preflight SHALL avoid allocating memory in proportion to the declared counts and SHALL complete within a time bound proportional to the JSON size.
10. IF the node graph contains a cycle, THEN THE Preflight SHALL stop traversal and report the cycle as an error rather than overflow the call stack.

**Verification:** Automated (small synthetic GLBs with forged headers and counts; loader and decoder spies assert they were never called; a property test that estimates do not depend on pixel data).

### Requirement 7: Bounded loading and newest-request-wins

**User Story:** As a catalog publisher, I want rapid repeated file selections to settle on the last one without piling up reads and parses, so that dropping many files cannot freeze the tab.

#### Acceptance Criteria

1. THE Controller SHALL allow at most 1 Load Slot to read or parse at the same time.
2. WHEN a new Load Request arrives while a load is in progress, THE Controller SHALL make the new request the only pending request, replacing any earlier pending request, so that the newest request wins.
3. WHEN a new Load Request supersedes an active read, THE Controller SHALL abort that read through an `AbortSignal` where the source supports abortion.
4. WHEN a new Load Request supersedes an active parse that cannot be aborted, THE Controller SHALL discard its result and SHALL release the resources of the discarded model through the Controller, as the single owner.
5. THE Controller SHALL release a superseded model's geometries, materials and textures exactly once.
6. WHEN a load is superseded or cancelled, THE GLB Inspector SHALL release every ImageBitmap that belongs to the disposed model's textures.
7. WHEN a load is superseded or cancelled, THE GLB Inspector SHALL cancel the running analysis for that load and SHALL ignore any later progress, result or failure from it.
8. WHEN 20 Load Requests arrive within one event-loop turn, THE Controller SHALL start at most 1 read and SHALL end in the state of the 20th request.
9. THE Viewer SHALL continue to show and hide models only, and SHALL NOT dispose them.

**Verification:** Automated (instrumented source with counters for concurrent reads and parses, abort spies, disposal counters, ImageBitmap `close` spies, and a fast-check property over arbitrary request sequences that the final state matches the last request and the concurrency counter never exceeds 1).

### Requirement 8: Analysis deadline and cancellation

**User Story:** As a catalog publisher, I want a stuck analysis to stop on its own and leave the tool usable, so that one bad file cannot hang the session.

#### Acceptance Criteria

1. THE AnalysisSession SHALL start an Analysis Deadline when a worker analysis starts.
2. WHEN the Analysis Deadline expires, THE AnalysisSession SHALL terminate the worker and SHALL end in a Recoverable Result that states that the analysis timed out and the deadline value.
3. WHEN the Analysis Deadline expires, THE GLB Inspector SHALL mark every check that depended on the analysis as Not Checked with the reason "analysis timed out", and SHALL keep the checks completed before the deadline.
4. WHEN the analysis finishes, fails or is cancelled, THE AnalysisSession SHALL clear the deadline timer.
5. WHEN the user cancels the analysis, THE AnalysisSession SHALL terminate the worker and mark dependent checks Not Checked with the reason "analysis cancelled".
6. WHEN the analysis ends by timeout, cancellation or failure, THE user SHALL be able to open another file or re-run the analysis without reloading the page, and the new run SHALL use a new worker.
7. THE Analysis Deadline SHALL be defined with the Hard Limits and SHALL NOT be changed by a Budget.
8. THE Export report action SHALL include the timeout or cancellation reason for each Not Checked item.

**Verification:** Automated (fake timers and a fake worker runner recording `terminate`; no real long-running work).

### Requirement 9: Honest reporting of skipped checks

**User Story:** As a catalog publisher, I want every skipped check to say why it was skipped, so that a safety stop is never mistaken for a pass.

#### Acceptance Criteria

1. WHEN a Hard Limit, an Indeterminate Estimate, a timeout, a cancellation or a load supersession causes a check not to run, THE GLB Inspector SHALL report that check as Not Checked with a reason that names the cause.
2. THE GLB Inspector SHALL NOT count a Not Checked item as passed in the summary strip.
3. WHEN a file is rejected for preview by Preflight, THE GLB Inspector SHALL list which analyses were skipped, including geometry, texture decoding and Khronos validator checks, each with its reason.
4. THE exported report SHALL contain every Not Checked item with its reason in the coverage section, including the cause categories of criterion 1.
5. THE exported report limitations SHALL state that the Hard Limits are conservative estimates.

**Verification:** Automated (summary and report content for each cause).

### Requirement 10: WebGL context loss

**User Story:** As a catalog publisher, I want a clear message and a way to continue if my graphics context is lost, so that I do not see a frozen blank viewport.

#### Acceptance Criteria

1. WHEN the renderer canvas dispatches `webglcontextlost`, THE Viewer SHALL call `preventDefault()` on the event, SHALL stop the render loop and SHALL report the loss to the Controller.
2. WHEN a Context Loss occurs, THE GLB Inspector SHALL show a message in the Viewport that states that the 3D view lost its graphics context, and SHALL keep the findings, the object hierarchy and the Export report action available.
3. WHEN the canvas dispatches `webglcontextrestored`, THE Viewer SHALL recreate its GPU resources from the retained scene, resume rendering, and clear the message.
4. IF the context is not restored, THEN THE GLB Inspector SHALL offer an action that recreates the Viewer, and SHALL keep the loaded file's results.
5. THE Viewer SHALL remove its `webglcontextlost` and `webglcontextrestored` listeners in `dispose()`.
6. THE Context Loss handling SHALL NOT transfer ownership of the model: the Controller SHALL stay the only owner that disposes it.

**Verification:** Automated (fake canvas dispatching the events, with a stub renderer); Browser (best-effort check using `WEBGL_lose_context` where the browser exposes it, reported as skipped when it does not).

### Requirement 11: Regression coverage for layout and bounds

**User Story:** As a maintainer, I want automated checks that fail when the layout or the bounds annotations regress, so that these problems do not return.

#### Acceptance Criteria

1. THE Verification Script SHALL, in a real browser, open and close every Accordion in the Inspector Panel and assert that the Viewport Rectangle changes by no more than 2 px in either dimension.
2. THE Verification Script SHALL assert that the Hierarchy Panel list and the Inspector Panel tab panel each scroll (`scrollHeight` greater than `clientHeight` and `scrollTop` writable) while the page and the Viewport Rectangle do not move.
3. THE Verification Script SHALL measure the Viewport Rectangle at 1440 x 900, 1280 x 720 and 390 x 844 px.
4. THE Verification Script SHALL assert, at desktop and mobile widths, that every visible Dimension Label lies inside the Viewport, does not intersect another Dimension Label and does not intersect a Reserved Region.
5. THE Verification Script SHALL repeat the assertions of criterion 4 after an orbit, after a resize and after Frame selection.
6. THE Verification Script SHALL write screenshots of each measured state to `verify-output/`.

**Verification:** Browser.

### Requirement 12: Regression coverage for resource safety

**User Story:** As a maintainer, I want automated checks for each safety rule, built from tiny fixtures, so that the rules are tested without risking the test machine.

#### Acceptance Criteria

1. THE test suite SHALL include a test that an oversized `File` double is rejected without a call to `arrayBuffer()` and without a call to the model parser.
2. THE test suite SHALL include a test that a mocked sample response is rejected by `Content-Length`, and a test that a streamed body without `Content-Length` is aborted at the byte cap.
3. THE test suite SHALL include tests that GLBs with forged image dimensions, forged accessor counts, deep node graphs, excessive instancing and many moderate textures are rejected by Preflight before the loader and the image decoder are called.
4. THE test suite SHALL include tests for worker timeout, cancellation and rapid file replacement that assert a clean final state, a terminated worker, a cleared timer and released resources.
5. THE test suite SHALL include a test for each Indeterminate Estimate cause of Requirement 6.
6. THE test suite SHALL build fixtures from small synthetic buffers whose headers declare large values, SHALL substitute instrumented dependencies for the decoder, loader and worker, and SHALL NOT allocate memory in proportion to a declared dangerous size.
7. THE test suite SHALL keep the existing 190 tests passing.

**Verification:** Automated.

### Requirement 13: Contest readiness documentation

**User Story:** As the project owner, I want an accurate record of the project and a submission checklist, so that I can submit to Kiroween 2026 without misattributing work or missing a requirement.

#### Acceptance Criteria

1. THE Kiro Contribution Record SHALL state, per artefact, who produced it: the original `.kiro/specs/glb-inspector/` generation by Kiro, Amendment A and Amendment B and later tasks by Codex, all source under `src/` and `scripts/` by Codex, and this spec by Kiro.
2. THE Kiro Contribution Record SHALL NOT describe non-Kiro work as Kiro work.
3. THE repository SHALL contain a `LICENSE` file with an OSI-approved license text and a copyright holder name supplied by the project owner, and `package.json` SHALL carry the matching `license` identifier.
4. IF the project owner has not chosen a license, THEN THE documentation SHALL list the license choice as an outstanding decision and SHALL NOT insert a license on the owner's behalf.
5. THE repository SHALL contain a notices file that lists each direct production dependency with its name, pinned version and license, and the three.js, `gltf-validator` and Khronos components used.
6. THE notices file SHALL record the provenance and license status of the Source Artwork and the Header Artwork derivative, and of the sample GLB files.
7. THE Submission Checklist SHALL list these Kiroween 2026 (Costume Contest category) requirements from https://kiroween.devpost.com/: a public GitHub repository with a visible OSI license, the `/.kiro` directory committed and not gitignored, a public working application URL, a YouTube demo shorter than 3 minutes, a written write-up of Kiro usage, and the deadline of December 4, 2026 at 2:00 PM PT.
8. THE Submission Checklist SHALL state that the full Official Rules page could not be read when the checklist was written, and that the owner must confirm the rules before submitting.
9. THE Submission Checklist SHALL mark each item with a status of done, not done or needs owner decision, and SHALL list the outstanding deliverables: public demo URL, public GitHub repository and demo video.
10. THE Submission Checklist SHALL record the result of checking `.gitignore` against the `/.kiro` requirement.
11. THE work for this requirement SHALL NOT publish, push, deploy or submit anything.

**Verification:** Documentation (a review of the files). Automated for the mechanical parts only: a test or script that `.gitignore` does not exclude `.kiro`, and that `package.json` `license` matches `LICENSE`.

### Requirement 14: Traceability and preserved behaviour

**User Story:** As a maintainer, I want each requirement tied to a verification method and the existing behaviour kept, so that I can see what is proven and what is not.

#### Acceptance Criteria

1. THE documentation SHALL include a traceability table listing each requirement of this spec with its verification method: Automated, Browser or Documentation.
2. THE GLB Inspector SHALL keep the analysis results, the findings model, the SourceModel and SceneIndex associations and the report schema compatible with the glb-inspector spec, except for the added Not Checked reasons of Requirement 9.
3. THE GLB Inspector SHALL keep InspectorController as the only owner that disposes models.
4. THE GLB Inspector SHALL show no repair or optimization controls.
5. THE README SHALL be updated with the new test count, the new Verification Script check count and the limitations that remain, and SHALL state any check that was not run.
6. THE existing `npm test` and `npm run build` commands SHALL continue to pass.

| Requirement | Topic | Automated | Browser | Documentation |
|---|---|---|---|---|
| 1 | Desktop workspace layout | CSS structure | Yes | |
| 2 | Measured bounds annotations | Yes | Yes | |
| 3 | Header artwork | Yes | Yes | Yes |
| 4 | Resource safety model | Yes | | Yes |
| 5 | File size limit before reading | Yes | | |
| 6 | Preflight | Yes | | |
| 7 | Bounded loading | Yes | | |
| 8 | Analysis deadline | Yes | | |
| 9 | Skipped checks reporting | Yes | | |
| 10 | WebGL context loss | Yes | Best effort | |
| 11 | Coverage: layout and bounds | | Yes | |
| 12 | Coverage: resource safety | Yes | | |
| 13 | Contest readiness | Mechanical parts | | Yes |
| 14 | Traceability | | | Yes |

**Verification:** Documentation; Automated for criterion 6.
