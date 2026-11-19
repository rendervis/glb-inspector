# Requirements Document

## Introduction

GLB Inspector is a browser-based application for inspecting furniture GLB files before they are published to an ecommerce catalog. The application runs entirely client-side: a user opens a local GLB file in the browser, the file is displayed in an interactive 3D viewer, and a findings side panel reports catalog-readiness checks alongside the viewer. Findings cover four checks — file size, model dimensions/bounding box, unnamed mesh nodes, and external texture references. Each finding links to the affected node or texture when possible. No file data is transmitted to any server; all parsing and rendering happen in the browser.

This iteration implements the file-size check end to end (including the viewer shell and side-panel scaffolding needed to demonstrate it) along with two sample GLB files. The remaining three checks (model dimensions/bounding box, unnamed mesh nodes, external texture references) are fully specified here as acceptance criteria but are out of scope for this iteration's implementation.

## Glossary

- **GLB Inspector**: The browser-based application described by this document.
- **GLB File**: A binary glTF (.glb) file containing 3D model data, as defined by the glTF 2.0 specification.
- **3D Viewer**: The interactive Three.js rendering surface that displays the loaded GLB file and supports orbit controls (rotate, pan, zoom).
- **Findings Panel**: The side panel displayed beside the 3D Viewer that lists the results of the catalog-readiness checks.
- **Finding**: A single reported result of a catalog-readiness check, containing at least a check name, a status, a human-readable message, and, when applicable, a link to the affected Node or Texture.
- **Check**: A catalog-readiness inspection performed against the loaded GLB file. The four checks are the File-Size Check, Dimensions Check, Unnamed-Mesh Check, and External-Texture Check.
- **File-Size Check**: The check that flags a warning when the loaded GLB file exceeds the configured Size Threshold.
- **Size Threshold**: A configurable maximum file size, expressed in megabytes, used by the File-Size Check. The default value is 10 MB.
- **Dimensions Check**: The check that reports the model's dimensions and bounding box in world units.
- **Unnamed-Mesh Check**: The check that reports mesh nodes that have an empty or missing name.
- **Node**: A glTF node object in the loaded GLB file.
- **External-Texture Check**: The check that reports texture references that point outside the GLB file's embedded buffer data.
- **Texture**: A glTF texture object referenced by the loaded GLB file.
- **External Texture Reference**: A texture URI that points outside the GLB file's embedded buffer data. The two kinds are Absolute External Reference (an http or https URI) and Relative External Reference (a non-embedded file path that is not an http/https URI and not an embedded data reference).
- **Status**: The outcome of a Finding, with the values "pass", "warning", or "error".
- **Settings**: Configurable options exposed to the user, including the Size Threshold.
- **Sample GLB**: A GLB file included with the application to demonstrate the checks. The Valid Sample GLB is a GLB file whose size is below the configured Size Threshold; the Oversized Sample GLB is a GLB file whose size is above the configured Size Threshold.

## Requirements

### Requirement 1: Local File Loading

**User Story:** As a catalog publisher, I want to open a local GLB file in my browser so that I can inspect it without uploading it to any server.

#### Acceptance Criteria

1. THE GLB Inspector SHALL provide a control that lets the user select a local GLB file from the user's file system.
2. WHEN a user selects a local GLB file, THE GLB Inspector SHALL load the file into browser memory entirely client-side without transmitting the file data to any server.
3. IF a user selects a file that is not a valid GLB file, THEN THE GLB Inspector SHALL display an error message in the Findings Panel and SHALL NOT attempt to render the model.
4. WHEN a GLB file is loaded successfully, THE GLB Inspector SHALL display the model in the 3D Viewer.
5. WHERE a previously loaded file is replaced by a new file selection, THE GLB Inspector SHALL release the previous file's resources before loading the new file.

### Requirement 2: Interactive 3D Viewer

**User Story:** As a catalog publisher, I want to view the loaded GLB model in an interactive 3D viewer so that I can visually confirm it looks correct.

#### Acceptance Criteria

1. THE GLB Inspector SHALL render the loaded GLB file in the 3D Viewer using Three.js with GLTFLoader.
2. THE GLB Inspector SHALL provide orbit controls in the 3D Viewer that allow the user to rotate, pan, and zoom the model.
3. WHEN a model is displayed, THE 3D Viewer SHALL frame the model so that the whole model is visible within the viewport.
4. WHILE no GLB file is loaded, THE 3D Viewer SHALL display a prompt instructing the user to select a GLB file.

### Requirement 3: Findings Panel

**User Story:** As a catalog publisher, I want to see the findings for the loaded GLB beside the viewer so that I can review catalog-readiness issues without leaving the application.

#### Acceptance Criteria

1. THE GLB Inspector SHALL display the Findings Panel beside the 3D Viewer.
2. WHEN a GLB file is loaded, THE GLB Inspector SHALL run the enabled Checks and list one Finding per check result in the Findings Panel.
3. THE Findings Panel SHALL display, for each Finding, the check name, the Status, and a human-readable message.
4. WHERE a Finding is linked to an affected Node or Texture, THE GLB Inspector SHALL provide a selectable link from the Finding to the affected Node or Texture.
5. WHEN a user selects a Finding link, THE GLB Inspector SHALL highlight the affected Node or Texture in the 3D Viewer.
6. WHILE no GLB file is loaded, THE Findings Panel SHALL display a prompt indicating that no file is loaded.

### Requirement 4: File-Size Check (In-Scope This Iteration)

**User Story:** As a catalog publisher, I want the application to warn me when a GLB file exceeds a configurable size limit so that I can avoid publishing oversized models.

#### Acceptance Criteria

1. THE GLB Inspector SHALL expose the Size Threshold as a configurable Setting with a default value of 10 MB.
2. WHEN a GLB file is loaded, THE GLB Inspector SHALL compute the loaded file's size in bytes.
3. WHEN the loaded file's size is greater than the configured Size Threshold, THE File-Size Check SHALL produce a Finding with Status "warning" and a message stating the file size and the configured Size Threshold.
4. WHEN the loaded file's size is less than or equal to the configured Size Threshold, THE File-Size Check SHALL produce a Finding with Status "pass" and a message stating the file size.
5. WHEN the user changes the Size Threshold Setting, THE GLB Inspector SHALL re-evaluate the File-Size Check for the currently loaded file without requiring the user to reload the file.
6. THE File-Size Check SHALL be implemented end to end in this iteration and SHALL be demonstrated with a Valid Sample GLB and an Oversized Sample GLB.

### Requirement 5: Dimensions Check (Specified-Only This Iteration)

**User Story:** As a catalog publisher, I want to see the model's dimensions and bounding box so that I can confirm it fits catalog expectations.

#### Acceptance Criteria

1. WHEN a GLB file is loaded, THE Dimensions Check SHALL compute the model's bounding box in world units.
2. WHEN the bounding box is computed, THE Dimensions Check SHALL produce a Finding that reports the width, height, and depth of the bounding box.
3. WHERE the model contains visible geometry, THE GLB Inspector SHALL compute the bounding box from the rendered geometry of the loaded model.
4. WHEN the user selects the Dimensions Check Finding link, THE GLB Inspector SHALL display the bounding box in the 3D Viewer.
5. THE Dimensions Check SHALL be specified in this iteration and SHALL NOT be implemented in this iteration.

### Requirement 6: Unnamed-Mesh Check (Specified-Only This Iteration)

**User Story:** As a catalog publisher, I want to find mesh nodes that have no name so that I can fix them before publishing.

#### Acceptance Criteria

1. WHEN a GLB file is loaded, THE Unnamed-Mesh Check SHALL identify every Node that is a mesh node and has an empty or missing name.
2. WHEN one or more unnamed mesh nodes are identified, THE Unnamed-Mesh Check SHALL produce a Finding for each unnamed mesh node with Status "warning" and a message identifying the affected Node.
3. WHEN no unnamed mesh nodes are identified, THE Unnamed-Mesh Check SHALL produce a single Finding with Status "pass".
4. WHERE a Finding for an unnamed mesh node is selected, THE GLB Inspector SHALL highlight the affected Node in the 3D Viewer.
5. THE Unnamed-Mesh Check SHALL be specified in this iteration and SHALL NOT be implemented in this iteration.

### Requirement 7: External-Texture Check (Specified-Only This Iteration)

**User Story:** As a catalog publisher, I want to find texture references that point outside the GLB file so that I can ensure all textures are embedded before publishing.

#### Acceptance Criteria

1. WHEN a GLB file is loaded, THE External-Texture Check SHALL identify every texture URI that points outside the GLB file's embedded buffer data.
2. WHEN an external texture reference is identified, THE External-Texture Check SHALL classify it as either an Absolute External Reference or a Relative External Reference.
3. WHEN one or more external texture references are identified, THE External-Texture Check SHALL produce a Finding for each external texture reference with Status "warning", a message identifying the Texture, and a classification of the reference kind.
4. WHEN no external texture references are identified, THE External-Texture Check SHALL produce a single Finding with Status "pass".
5. WHERE a Finding for an external texture reference is selected, THE GLB Inspector SHALL highlight the affected Texture in the 3D Viewer.
6. THE External-Texture Check SHALL be specified in this iteration and SHALL NOT be implemented in this iteration.

### Requirement 8: Client-Side Operation

**User Story:** As a catalog publisher, I want all processing to happen in my browser so that my model files never leave my machine.

#### Acceptance Criteria

1. THE GLB Inspector SHALL perform all file loading, parsing, checking, and rendering entirely within the user's browser.
2. IF any operation would require transmitting file data to a server, THEN THE GLB Inspector SHALL prevent that operation rather than transmit the file data.
3. THE GLB Inspector SHALL NOT include any network upload of the loaded GLB file data.

---

## Amendment A (Codex, stage 2): Scope change and external-resource blocking

> **Provenance.** Everything above this line was generated by Kiro (fast-task workflow) and is kept unchanged.
> This amendment was written by Codex when the user asked to expand the first release. It supersedes the
> statements below where they conflict; it does not rewrite Kiro's history.

### What this stage changes

- **Scope.** Stage 2 implements, end to end: local loading by file picker and drag and drop, GLB 2.0 container
  validation, external-reference detection and blocking, the file-size check with a persisted threshold, a
  Three.js viewer, the findings panel, and two original sample GLBs. Requirements 5 (Dimensions) and 6
  (Unnamed-Mesh) remain **specified only**. Requirement 7 (External-Texture) is **superseded** by Requirement 9.
  Khronos validator integration, JSON report export, counts and texture sizes are **not** in stage 2.
- **Size unit.** The limit is expressed and compared in MiB (1 MiB = 1,048,576 bytes). A file whose size equals the
  limit passes. This replaces the "MB" wording of Requirement 4.
- **Input mechanism.** Requirement 1.1 is extended: a file can also be dropped onto the viewer.

### Requirement 9: External Resource Blocking (supersedes Requirement 7 for this stage)

**User Story:** As a catalog publisher, I want the tool to refuse to follow addresses stored inside a model file, so that
opening an untrusted file cannot make my browser contact third parties.

#### Acceptance Criteria

1. WHEN a file passes GLB container validation, THE GLB Inspector SHALL inspect the `uri` of every entry in `buffers`
   and `images` in the JSON chunk BEFORE any glTF loader is created or invoked.
2. THE GLB Inspector SHALL treat only a well-formed base64 `data:` URI as embedded. A missing `uri` (GLB BIN chunk or
   bufferView-backed image) is embedded. Every other value SHALL be reported as an external reference, including
   `http:`, `https:`, protocol-relative (`//host/...`), relative paths, `file:`, `blob:` and any other scheme,
   malformed or non-base64 `data:` URIs, empty strings and non-string values. Leading whitespace or control characters
   SHALL NOT hide a scheme.
3. IF one or more external references are found, THEN THE GLB Inspector SHALL NOT call the glTF loader, SHALL NOT
   request any referenced address, SHALL NOT render a preview, SHALL list every affected reference (kind, index,
   classification and URI) in the Findings Panel with status "error", and SHALL explain why the preview is unavailable.
4. THE GLB Inspector SHALL NOT rely on an empty base path to prevent requests. Defense in depth: the parser SHALL
   re-inspect the buffer itself, the loader's URL resolution SHALL reject every URL that is not a `data:` or `blob:`
   URL, and the page SHALL ship a Content-Security-Policy limiting requests to its own origin, `data:` and `blob:`.
5. THE GLB Inspector SHALL still report the file size for a blocked file.
6. Embedded resources that are valid SHALL load normally.

### Requirement 10: Container Validation

**User Story:** As a catalog publisher, I want a clear message when a file is not a usable GLB, instead of a crash.

#### Acceptance Criteria

1. THE GLB Inspector SHALL validate the GLB 2.0 header (magic), version, declared total length against the actual
   length, chunk header completeness, 4-byte chunk alignment, chunk bounds, JSON as the first chunk, BIN (if present) as
   the second, UTF-8 and JSON syntax of the JSON chunk, and the presence of an `asset.version` of 2.x.
2. IF validation fails, THEN THE GLB Inspector SHALL show a specific, human-readable error, SHALL NOT call the glTF loader,
   and SHALL NOT throw an unhandled exception.
3. THE GLB Inspector SHALL NOT claim that container validation is full glTF schema validation; that is a later stage.

### Requirement 11: Load Lifecycle

**User Story:** As a catalog publisher, I want the display to always reflect the file I chose last.

#### Acceptance Criteria

1. THE GLB Inspector SHALL present distinct states: no file, loading, ready, invalid file, blocked (external
   references) and error.
2. WHEN files are selected in quick succession, ONLY the most recently selected file SHALL become the active state; results
   from superseded loads SHALL be discarded.
3. WHEN a model is replaced, or a load is superseded after its model was created, THE GLB Inspector SHALL release that
   model's geometries, materials and textures. A replaced model SHALL be detached from the viewer before it is disposed.

### Requirement 12: Size Limit Input

**User Story:** As a catalog publisher, I want to change the size limit and see the effect at once, so that I can check a file against my channel's rule.

#### Acceptance Criteria

1. THE GLB Inspector SHALL reject a size limit that is blank, non-numeric, not finite (including overflow such as
   `1e999`), or less than or equal to zero, SHALL keep using the last valid limit, and SHALL tell the user which limit is
   still in force.
2. WHEN a valid limit is entered, THE GLB Inspector SHALL re-evaluate the file-size finding immediately without reloading
   the model, and SHALL persist the limit so it survives a page reload. If storage is unavailable the in-memory limit
   still applies.

### Viewer notes (extends Requirement 2)

The viewer SHALL light PBR materials with a locally generated environment (no downloaded assets), SHALL provide a
Reset view control, SHALL keep the model's original scale and node transforms (only the camera moves), and SHALL
continue to show findings if WebGL is unavailable.

---

## Amendment B (Codex, milestone 3): Inspection workspace and analysis

> **Provenance.** Everything before Amendment A was generated by Kiro and is unchanged. Amendment A (stage 2) and this
> amendment were written by Codex at the user's request. This amendment supersedes earlier text where they conflict: the
> stage-2 findings panel and the "Dimensions", "Unnamed-Mesh" and "External-Texture" requirements (5, 6, 7) are replaced by
> Requirements 13 to 22 below.
>
> **Design concept.** The supplied concept image set the visual direction only. Its sample findings, counters, savings figures, the
> "Optimize a copy" panel and the event branding are illustrative and are deliberately not reproduced; every number in the
> application is computed from the open file.

### Requirement 13: Inspection workspace

**User Story:** As a catalog publisher, I want one workspace that shows the model, its parts and its findings together, so that I can find a problem and see where it is.

#### Acceptance Criteria

1. THE GLB Inspector SHALL show a compact header with the application name, the file name, a "Local only" indicator, an Open GLB action and an Export report action.
2. THE GLB Inspector SHALL show a summary strip with the number of errors, warnings, items to review, checks passed and checks not checked (and, while the analysis runs, the number of checks still waiting). EVERY number SHALL be derived from the check results; with no file open no numbers SHALL be shown.
3. ON desktop widths THE GLB Inspector SHALL show a searchable object hierarchy on the left, the 3D viewport in the centre and an inspector (Issues, Materials, Textures) on the right.
4. ON narrow screens THE GLB Inspector SHALL replace the three columns with Objects / Viewer / Findings tabs, and the viewport SHALL remain at least 340 px wide and 400 px tall.
5. THE inspector SHALL list errors, then warnings, then items to review first; information, passed checks and not-checked items SHALL be collapsed by default.
6. THE interface SHALL be operable by keyboard (tree, tabs, view-mode radio group, viewport shortcuts), SHALL NOT convey status by colour alone, SHALL start no animation when the user prefers reduced motion, and SHALL NOT delay inspection for visual effects.

### Requirement 14: Findings

**User Story:** As a catalog publisher, I want each finding to say what is wrong, show the evidence, point at the affected part and recommend an action, so that I know what to fix.

#### Acceptance Criteria

1. EVERY finding SHALL have a stable id, a check id, a severity, a title, an evidence summary, structured evidence, targets and a recommended action. Targets SHALL be expressed as glTF source indices (node, primitive, material, texture, image) and SHALL NOT depend on generated Three.js object names.
2. Severities SHALL be: `error` (a definitive defect), `warning` (a configurable budget exceeded, or a known non-fatal problem), `review` (needs human judgement) and `info`.
3. THE GLB Inspector SHALL NOT report mirrored UVs, UVs outside 0 to 1, open surfaces, back-facing faces or intersecting furniture parts as errors. UVs outside 0 to 1 are information; the others are listed as checks not performed.
4. WHEN the user chooses "Locate object" on a finding, THE GLB Inspector SHALL select the first affected object, highlight it and frame it; selecting any target chip SHALL select that target.

### Requirement 15: Honest check status

**User Story:** As a catalog publisher, I want the tool to say plainly what it did not check, so that a missing result is never mistaken for a pass.

#### Acceptance Criteria

1. A check SHALL be "passed" only if it ran and found nothing. A check that did not run, ran only partly, or whose analysis was cancelled or failed SHALL be "not checked" with a reason. A check waiting for the analysis SHALL be "pending" and SHALL NOT be counted as passed.
2. IF a check could not test some items (for example compressed geometry), THEN it SHALL NOT be reported as a plain pass.
3. THE GLB Inspector SHALL list the checks it does not perform (face winding, non-manifold edges, UV overlap, texel density, part intersection) as "not checked". It SHALL NOT use a naive all-pairs triangle scan.
4. THE GLB Inspector SHALL NOT claim that a model is visually correct, AR-compatible or ready for a catalog.

### Requirement 16: Measurements and budgets

**User Story:** As a catalog publisher, I want measured size, triangle, material and texture figures with limits I can set, so that I can compare a model with my channel's requirements.

#### Acceptance Criteria

1. THE GLB Inspector SHALL measure world-space bounds from the vertex data with node transforms applied (instanced meshes by their transformed bounding boxes, marked approximate), report them with units (glTF scene units, metres by the glTF convention), and keep the model's own transforms unchanged. An implausible size SHALL be an item to review, not an error.
2. THE GLB Inspector SHALL count triangles as authored (each mesh once) and as rendered (node reuse and EXT_mesh_gpu_instancing multiplied), SHALL count TRIANGLES, TRIANGLE_STRIP and TRIANGLE_FAN primitives, and SHALL report POINTS and LINES primitives for review without counting them as triangles. IF a size cannot be determined THEN the total SHALL be marked incomplete.
3. THE GLB Inspector SHALL report node, mesh, primitive, material, texture and image counts, per-material usage, and per-image dimensions, encoded size and an estimated GPU size.
4. THE GLB Inspector SHALL provide configurable, persisted budgets for file size, drawn triangles, materials and texture size (longest side). Changing a budget SHALL update the results immediately from the stored measurements, without re-running the analysis or reloading the model. Invalid values SHALL be rejected and the last valid value kept.

### Requirement 17: Textures, UVs and geometry

**User Story:** As a catalog publisher, I want broken textures, missing UV sets and bad geometry reported, so that problems a viewer quietly hides are not missed.

#### Acceptance Criteria

1. THE GLB Inspector SHALL decode every embedded image independently of the viewer; a failure SHALL be an error that targets the image, its textures and its materials.
2. THE GLB Inspector SHALL compare the loaded materials with the source material slots and SHALL report any texture the loader dropped, so that a scene returned after an image failure never yields an all-green inspection. A failure explained by a decode error SHALL NOT be counted twice.
3. A missing UV set required by a material's texture SHALL be an error; non-finite UV values SHALL be an error; triangles with no area in UV space SHALL be a warning.
4. Non-finite vertex attributes and out-of-range indices SHALL be errors; zero-area triangles SHALL be a warning.
5. Mesh nodes with a missing or blank name SHALL be a warning, determined from the original glTF nodes.

### Requirement 18: Khronos tools

**User Story:** As a catalog publisher, I want the official Khronos validator to check the file's structure without contacting any server, so that I get an authoritative structural result privately.

#### Acceptance Criteria

1. THE GLB Inspector SHALL run the official Khronos glTF Validator (npm `gltf-validator` 2.0.0-dev.3.10) in the analysis worker, with external resource loading disabled: its external-resource function SHALL refuse and record every request, and the worker's own network primitives SHALL be removed.
2. Validator messages SHALL be grouped by code, mapped to targets through their JSON pointers, and labelled as coming from the validator. A validator message that states the same fact as an inspector finding SHALL be suppressed and recorded in the report (currently MESH_PRIMITIVE_TOO_FEW_TEXCOORDS).
3. THE Khronos glTF Asset Auditor SHALL be evaluated before equivalent algorithms are written. Its outcome is documented in the design (it is not integrated).

### Requirement 19: Background analysis

**User Story:** As a catalog publisher, I want the analysis to run in the background with progress and a cancel button, so that the interface stays usable on large files.

#### Acceptance Criteria

1. THE analysis SHALL run in a Web Worker so that it does not block the interface, and SHALL report progress (stage and percentage).
2. THE user SHALL be able to cancel a running analysis; cancelling SHALL terminate the worker and mark the dependent checks "not checked".
3. WHEN another file is opened, THE running analysis SHALL be cancelled and its results, progress or failure SHALL be ignored.

### Requirement 20: Viewport

**User Story:** As a catalog publisher, I want to highlight, frame and view a part in diagnostic modes without changing the model, so that I can inspect problems visually.

#### Acceptance Criteria

1. THE viewport SHALL highlight the selected objects without modifying them, SHALL provide Frame model, Frame selection and Clear selection, and SHALL draw the measured bounds with width, height and depth labels that can be hidden.
2. THE viewport SHALL provide Material, Wireframe, Normals and UV checker views. They SHALL be implemented as a render override that never alters the model's materials, textures or geometry, SHALL restore the original rendering when switched back, and SHALL keep the selection highlight visible.

### Requirement 21: Inspection report

**User Story:** As a catalog publisher, I want to export a JSON report of what was found and what was not checked, so that I can share or archive the inspection.

#### Acceptance Criteria

1. THE GLB Inspector SHALL export a JSON report, created locally, containing the schema and tool versions (including the validator's), the file name and size, the settings in force, the summary, every check with its status and reason, every finding, the measured metrics, the coverage (checked and not checked, with reasons), the validator summary, the limitations and a disclaimer.
2. Checks still pending at export time SHALL be written as "not checked".
3. THE report SHALL NOT certify AR compatibility, visual correctness or catalog readiness.

### Requirement 22: Boundary with the next milestone

**User Story:** As a catalog publisher, I want future repair tools to preserve my product's structure, so that automatic changes never damage part names, materials or variants.

#### Acceptance Criteria

1. THE GLB Inspector SHALL NOT show repair or optimization controls until those functions exist.
2. WHEN optimization is added, it SHALL work on a copy, SHALL preserve semantic part names, materials, variants and metadata, SHALL revalidate its output, and SHALL NOT merge parts or materials merely because they look identical.
3. The analysis SHALL stay callable on any GLB buffer (`measureGlb`), so an optimized copy can be revalidated with the same checks.