# Design Document

## Overview

This document describes the architecture and component design for **GLB Inspector**, a browser-based, client-side-only application for inspecting furniture GLB files before they are published to an ecommerce catalog. The design covers the full v1 feature surface: local file loading, an interactive Three.js 3D viewer, a findings side panel, a configurable check runner/registry, settings, and two bundled sample GLBs.

This iteration implements **end to end**: the file-size check, the viewer shell, the side-panel scaffolding, and the two sample GLBs. The other three checks (dimensions, unnamed-mesh, external-texture) are fully designed here so future implementation is straightforward, but are explicitly marked **Spec-Only (Not Implemented This Iteration)**.

The workspace is currently empty (greenfield), so code examples are written in **Structured Pseudocode** with a JavaScript/TypeScript browser flavor, since the clarify phase selected Three.js + GLTFLoader.

## Glossary

Terms not repeated here are defined in `requirements.md`. The following design-specific terms are used throughout:

- **Pipeline**: the ordered sequence the app applies to a selected file: select → read bytes → validate → parse → check → render → report.
- **Check Context**: the immutable bundle of inputs handed to a Check when it runs (loaded model, settings, parsed glTF JSON).
- **Finding Target**: the optional node/texture/bounding-box reference a finding links to.
- **Embedded Reference**: a texture URI that is a `data:` URI (or otherwise points inside the GLB's embedded buffer data).
- **MB**: in this application, 1 MB is defined as `1_048_576` bytes (binary megabyte / MiB). The conversion lives in a single constant (`BYTES_PER_MB`) so it can be changed in one place.

## Architecture

The application is a static browser app with no server-side component. All file loading, parsing, checking, and rendering happen in the browser. A lightweight dev/static server only serves the app's own static assets (HTML, JS, CSS, and the bundled sample GLBs); it never receives file data.

### High-Level Module Map

```mermaid
flowchart LR
  subgraph Shell[App Shell / Main Entry]
    UI[Layout: Viewer + Findings Panel + Settings]
  end

  FileLoader -->|LoadedModel| Viewer
  FileLoader -->|LoadedModel + gltf JSON| CheckRunner
  Settings -->|Settings snapshot| CheckRunner
  CheckRegistry --> CheckRunner
  CheckRunner -->|Finding[]| FindingsPanel
  FindingsPanel -->|HighlightTarget| Viewer
  SampleAssets[Sample GLBs] --> FileLoader
```

### Modules

| Module | Responsibility | Status |
|---|---|---|
| App Shell | Layout, wiring, lifecycle, empty-state prompts | Implemented (shell) |
| File Loader | Select file, read bytes, validate GLB, parse with GLTFLoader, compute byte size, produce `LoadedModel` | Implemented |
| 3D Viewer | Three.js scene/camera/renderer, OrbitControls, mount/dispose models, framing, highlight target, empty-state prompt | Implemented (shell) |
| Check Registry | Registry of available checks; select enabled checks | Implemented |
| Check Runner | Run enabled checks against a `CheckContext`, emit `Finding[]`, re-run on settings change | Implemented |
| File-Size Check | Threshold-based pass/warning finding | **Implemented** |
| Dimensions Check | Bounding-box dimensions finding | Spec-Only |
| Unnamed-Mesh Check | Unnamed mesh-node findings | Spec-Only |
| External-Texture Check | External texture-reference findings | Spec-Only |
| Findings Panel | Render findings, expose selectable links, drive highlight | Implemented (shell) |
| Settings | Size threshold (default 10 MB), emit change events | Implemented |
| Sample GLBs | Bundled valid + oversized GLB assets | Implemented |

The three Spec-Only checks are registered in the `Check Registry` with an `implemented: false` flag so the registry and panel scaffolding already account for them, but the runner does not execute checks marked `implemented: false`. This lets future iterations flip the flag and add the implementation without touching the registry/runner contracts.

## Components and Interfaces

### File Loader

Owns the client-side file selection and parsing pipeline.

```pseudo
function loadFile(fileInputOrSampleUrl):
  if replacing previous file:
    releasePreviousResources()           // Requirement 1.5

  raw <- readBytes(fileInputOrSampleUrl)  // File.arrayBuffer() for user files;
                                          // fetch(url).arrayBuffer() for samples
  fileSizeBytes <- raw.byteLength         // Requirement 4.2 (authoritative byte size)

  if not isValidGlb(raw):
    return ErrorResult(
      findings=[Finding(checkName="File Loader", status="error",
                        message="The selected file is not a valid GLB file.")],
      model=null)                         // Requirement 1.3: error finding, no render

  try:
    gltf <- GLTFLoader.parse(raw, baseUrl=resolveBaseUrl(fileInputOrSampleUrl))
  catch e:
    return ErrorResult(
      findings=[Finding(checkName="File Loader", status="error",
                        message="Failed to parse GLB: " + e)],
      model=null)

  loadedModel <- LoadedModel(
    source      = sourceOf(fileInputOrSampleUrl),   // 'user' | 'sample'
    fileSizeBytes = fileSizeBytes,
    gltfScene   = gltf.scene,
    gltfJson    = gltf.parser.json,                 // parsed glTF JSON for checks
    name        = fileNameOf(fileInputOrSampleUrl))
  return OkResult(model=loadedModel)
```

GLB validation (`isValidGlb`) checks the binary glTF magic header `0x46546C67` (ASCII `glTF`) at byte offset 0 and a sane chunk structure. This catches the common "not a GLB" cases (truncated files, wrong file type, text files) before the heavier `GLTFLoader.parse` runs.

`resolveBaseUrl` is only relevant for sample assets loaded by URL; for user files (which have no base URL, only an in-memory buffer) it is the empty/null base so GLTFLoader does not attempt external fetches of relative resources from the user's machine.

### 3D Viewer

Wraps Three.js and owns model lifecycle, framing, and highlight selection.

```pseudo
class Viewer:
  scene, camera, renderer, controls   // THREE.PerspectiveCamera,
                                      // THREE.WebGLRenderer, OrbitControls
  mountedModel <- null
  highlightTarget <- null

  function mount(model: LoadedModel):
    disposeModel(mountedModel)                 // Requirement 1.5
    mountedModel <- model.gltfScene
    scene.add(mountedModel)
    frameModel(mountedModel)                    // Requirement 2.3

  function frameModel(obj):
    box <- THREE.Box3.setFromObject(obj)
    size <- box.getSize()
    center <- box.getCenter()
    // position camera so the whole box fits inside the frustum
    fitCameraToBoundingBox(camera, box)
    controls.target <- center
    controls.update()

  function setHighlightTarget(target):
    highlightTarget <- target
    applyHighlight()                            // Requirement 3.5

  function applyHighlight():
    clearHighlight()
    switch highlightTarget.kind:
      case 'node':        outlineNode(highlightTarget.object3d)
      case 'texture':     outlineMeshesUsingTexture(highlightTarget.textureIndex)
      case 'bounding-box': drawBox3Helper(boundingBoxOf(highlightTarget))
      case 'file':         clearHighlight()    // whole-file findings highlight nothing

  function disposeModel(model):
    if model is null: return
    scene.remove(model)
    model.traverse(obj):
      if obj.geometry: obj.geometry.dispose()
      if obj.material:
        disposeMaterialAndTextures(obj.material)   // Requirement 1.5
    mountedModel <- null

  function showEmptyState(): ...                // Requirement 2.4 prompt
```

OrbitControls are configured with `enableRotate`, `enablePan`, `enableZoom` all enabled (Requirement 2.2). The renderer is attached to a container element; resize handling keeps the viewport filled.

### Check Registry & Check Interface

A uniform contract lets the runner treat all checks identically and lets Spec-Only checks sit in the registry without being executed.

```pseudo
interface Check:
  id:           string                       // e.g. "file-size"
  name:         string                       // human-readable, shown in panel
  implemented:  boolean                      // false for Spec-Only checks
  targetable:   boolean                      // can produce node/texture targets
  function run(ctx: CheckContext): Finding[]

CheckContext =
  { model:        LoadedModel | null         // null when no file loaded
  , settings:     Settings
  , gltfJson:     object | null }            // parsed glTF JSON (for node/texture checks)

CheckRegistry <- [
    FileSizeCheck        (id="file-size",       implemented=true,  targetable=false)
  , DimensionsCheck      (id="dimensions",      implemented=false, targetable=true)
  , UnnamedMeshCheck     (id="unnamed-mesh",    implemented=false, targetable=true)
  , ExternalTextureCheck (id="external-texture",implemented=false, targetable=true)
]

function enabledChecks(): [c for c in CheckRegistry if c.implemented]   // this iteration
```

This iteration, `enabledChecks()` returns only checks with `implemented = true` (just the File-Size Check). Future iterations flip `implemented` to `true` and add the `run` body; the runner, registry, and panel need no contract changes.

### Check Runner

Runs the enabled checks and re-runs when settings change.

```pseudo
class CheckRunner:
  function evaluate(model, settings): Finding[]
    ctx <- CheckContext(model=model, settings=settings,
                        gltfJson=model?.gltfJson)
    findings <- []
    for check in enabledChecks():
      findings.extend(check.run(ctx))
    return findings

  // Requirement 4.5: re-evaluate on threshold change without reload
  function onSettingsChanged(newSettings):
    if currentModel is null: return
    findings <- evaluate(currentModel, newSettings)
    FindingsPanel.setFindings(findings)
```

### Checks

#### File-Size Check (Implemented This Iteration)

A pure, stateless check that compares the authoritative byte size against the threshold.

```pseudo
FileSizeCheck.run(ctx): Finding[] =
  if ctx.model is null: return []                 // no file -> nothing
  bytes <- ctx.model.fileSizeBytes
  thresholdBytes <- ctx.settings.sizeThresholdMB * BYTES_PER_MB
  sizeMB <- bytes / BYTES_PER_MB
  if bytes > thresholdBytes:                       // Requirement 4.3
    return [ Finding(
      checkName = "File-Size",
      status    = "warning",
      message   = format("File size is {sizeMB:.2f} MB, which exceeds the limit of {ctx.settings.sizeThresholdMB} MB."),
      target    = null) ]                          // whole-file check: no node/texture target
  else:                                            // Requirement 4.4
    return [ Finding(
      checkName = "File-Size",
      status    = "pass",
      message   = format("File size is {sizeMB:.2f} MB."),
      target    = null) ]
```

`BYTES_PER_MB = 1_048_576`. The threshold comparison is in bytes (Requirement 4.2) to avoid float-rounding ambiguity at the boundary.

#### Dimensions Check — Spec-Only (Not Implemented This Iteration)

Design sketch so future implementation is a drop-in:

```pseudo
DimensionsCheck.run(ctx): Finding[] =        // NOT IMPLEMENTED
  if ctx.model is null: return []
  box <- THREE.Box3.setFromObject(ctx.model.gltfScene)   // Req 5.3: from rendered geometry
  size <- box.getSize()                                   // world units
  if size is degenerate (no visible geometry): return []  // edge handling
  return [ Finding(
    checkName = "Dimensions",
    status    = "pass",
    message   = format("Dimensions: W {size.x:.3f} x H {size.y:.3f} x D {size.z:.3f} (world units)."),
    target    = FindingTarget(kind="bounding-box", box=box)) ]  // Req 5.2, 5.4
```

Status is always `pass` (it is informational). Selecting its link (kind `bounding-box`) draws a `Box3Helper` in the viewer via `Viewer.setHighlightTarget`.

#### Unnamed-Mesh Check — Spec-Only (Not Implemented This Iteration)

```pseudo
UnnamedMeshCheck.run(ctx): Finding[] =       // NOT IMPLEMENTED
  if ctx.model is null: return []
  nodes <- ctx.gltfJson.nodes ?? []
  unnamed <- [ (index, node) for (index, node) in nodes
               if node.mesh is defined                       // it is a mesh node
                  and isUnnamed(node.name) ]                  // Req 6.1
  if unnamed is empty:                                       // Req 6.3
    return [ Finding("Unnamed-Mesh", "pass",
                     "All mesh nodes are named.", null) ]
  return [ for (index, node) in unnamed:                     // Req 6.2
           Finding("Unnamed-Mesh", "warning",
                   format("Mesh node #{index} has no name."),
                   FindingTarget(kind="node", nodeIndex=index)) ]

function isUnnamed(name):
  return name is null or name.trim() == ""    // missing or empty (whitespace trimmed)
```

A node is a **mesh node** when its glTF `mesh` property is defined (an index into `meshes`). It is **unnamed** when `name` is absent or empty after trimming whitespace. Selecting a finding highlights the corresponding `THREE.Object3D`.

#### External-Texture Check — Spec-Only (Not Implemented This Iteration)

The classification rule is a pure function over a URI string and is the most natural unit to property-test; the wired check itself is not implemented this iteration.

```pseudo
function classifyTextureReference(uri):       // pure, testable now
  if uri is null: return "embedded"            // no URI -> embedded/none
  if uri.startsWith("data:"): return "embedded"            // embedded data URI
  if uri.startsWith("http://") or uri.startsWith("https:"):
    return "absolute"                          // Absolute External Reference
  return "relative"                            // Relative External Reference
                                             // (non-embedded, non-http(s) path)

ExternalTextureCheck.run(ctx): Finding[] =     // NOT IMPLEMENTED
  if ctx.model is null: return []
  refs <- collectTextureImageUris(ctx.gltfJson)   // image.source.uri per glTF spec
  external <- [ r for r in refs if classifyTextureReference(r.uri) != "embedded" ]  // Req 7.1
  if external is empty:                                           // Req 7.4
    return [ Finding("External-Texture", "pass",
                     "All textures are embedded.", null) ]
  return [ for r in external:                                    // Req 7.3
           Finding("External-Texture", "warning",
                   format("Texture #{r.textureIndex} references external {classifyTextureReference(r.uri)} URI: {r.uri}"),
                   FindingTarget(kind="texture", textureIndex=r.textureIndex,
                                 classification=classifyTextureReference(r.uri))) ]
```

`classifyTextureReference` returns `"absolute"` for http/https URIs, `"relative"` for non-embedded non-http(s) URIs, and `"embedded"` for `data:` URIs (Requirement 7.2).

### Findings Panel

Renders findings and drives highlight selection.

```pseudo
FindingsPanel.setFindings(findings):              // Requirement 3.2
  clear()
  for f in findings:                               // Requirement 3.3
    row <- renderFindingRow(f)                     // shows checkName, status, message
    if f.target is not null:                        // Requirement 3.4
      link <- renderSelectableLink(f.target)
      link.onClick -> Viewer.setHighlightTarget(f.target)   // Requirement 3.5
      row.add(link)
    add(row)

FindingsPanel.showNoFilePrompt(): ...             // Requirement 3.6
```

Status is rendered with a stable visual mapping (`pass`/`warning`/`error`) so checks and tests can rely on it.

### Settings

```pseudo
class Settings:
  sizeThresholdMB: number = 10                    // Requirement 4.1 (default 10 MB)
  listeners: []

  function setSizeThreshold(mb):
    if mb <= 0: reject                            // guard invalid threshold
    sizeThresholdMB <- mb
    emit("change", snapshot())                     // Requirement 4.5 triggers re-eval

  function snapshot(): { sizeThresholdMB }
```

The threshold is persisted to `localStorage` so a user's preference survives reloads (quality-of-life; not a hard requirement). The runner subscribes to `change` and re-runs the file-size check for the currently loaded model.

## Data Models

```pseudo
LoadedModel =
  { source:        "user" | "sample"
  , fileSizeBytes: number            // authoritative byte size (Requirement 4.2)
  , gltfScene:     THREE.Object3D    // root of the parsed model
  , gltfJson:      object            // parsed glTF JSON for node/texture checks
  , name:          string }

Finding =
  { checkId:   string
  , checkName: string
  , status:    "pass" | "warning" | "error"
  , message:   string
  , target:    FindingTarget | null }

FindingTarget =
  { kind:          "node" | "texture" | "bounding-box" | "file"
  , nodeIndex?:     number          // for kind = "node"
  , textureIndex?:  number          // for kind = "texture"
  , classification?: "absolute" | "relative"   // for kind = "texture"
  , box?:          THREE.Box3       // for kind = "bounding-box" }

Settings =
  { sizeThresholdMB: number }       // default 10
```

`FindingTarget.kind = "file"` is used for whole-file findings (file-size) where no node/texture highlight applies; selecting such a finding clears any active highlight.

## Data Flow

### Load a user file

```mermaid
sequenceDiagram
  participant U as User
  participant FL as File Loader
  participant V as Viewer
  participant CR as Check Runner
  participant FP as Findings Panel
  U->>FL: select local GLB file
  FL->>FL: read bytes (File.arrayBuffer), compute fileSizeBytes
  alt invalid GLB
    FL->>FP: error finding
    Note over V: no render (empty state)
  else valid GLB
    FL->>V: mount LoadedModel (dispose previous first)
    FL->>CR: evaluate(model, settings)
    CR->>FP: setFindings(Finding[])
  end
```

### Change the size threshold (Requirement 4.5)

```mermaid
sequenceDiagram
  participant U as User
  participant S as Settings
  participant CR as Check Runner
  participant FP as Findings Panel
  U->>S: setSizeThreshold(newMB)
  S->>CR: change(snapshot)
  CR->>CR: evaluate(currentModel, newSettings)  // no reload
  CR->>FP: setFindings(updated Finding[])
```

## File-Size Check End-to-End

The file-size check is fully wired this iteration:

1. **Threshold setting** lives in `Settings` with default `10 MB` (`sizeThresholdMB = 10`). Internally converted to bytes via `BYTES_PER_MB`.
2. **Compute file size in bytes**: the File Loader records `fileSizeBytes = raw.byteLength` from the in-memory buffer (the authoritative byte count, equal to `File.size` for user files and `Blob.size` for sample fetches).
3. **Produce finding**: `FileSizeCheck.run` compares `fileSizeBytes > thresholdBytes`. Greater → `warning` message naming both the file size and the configured threshold; otherwise → `pass` message naming the file size. No target (whole-file check).
4. **Re-evaluate on threshold change**: `Settings` emits `change`; the `CheckRunner` re-runs the file-size check against the *current* `LoadedModel` (reusing the already-computed `fileSizeBytes`) and pushes updated findings to the panel. No file reload occurs.
5. **Demonstration**: the two bundled samples exercise both branches under the default threshold — Valid Sample GLB → `pass`; Oversized Sample GLB → `warning` (Requirement 4.6).

## Findings Linking to Nodes and Textures

The finding/target design is implemented now for the panel/runner contract (so the shell supports links), even though only the file-size check runs this iteration (and produces no target):

- A `Finding` optionally carries a `FindingTarget` describing what it refers to.
- `kind = "node"` references a glTF `nodeIndex` plus the corresponding `THREE.Object3D`; selecting it outlines that object in the viewer (used by the future Unnamed-Mesh Check).
- `kind = "texture"` references a glTF `textureIndex` plus a classification; selecting it outlines meshes using that texture (used by the future External-Texture Check).
- `kind = "bounding-box"` carries a `THREE.Box3`; selecting it draws a `Box3Helper` (used by the future Dimensions Check).
- `kind = "file"` (or `null` target) means whole-file; selecting it clears any active highlight (used by the File-Size Check).

`Viewer.setHighlightTarget(target)` is the single entry point the Findings Panel calls on link selection. It clears any previous highlight, then applies the appropriate highlight for the target kind. This contract is defined now so future checks only need to emit the right target kind.

## Client-Side-Only Constraint Enforcement

The app guarantees (Requirements 8.1–8.3) that no loaded GLB file data is transmitted to any server.

Enforcement points:

- **Read locally**: user files are read with `File.arrayBuffer()` entirely in the browser. Parsing uses `GLTFLoader.parse(arrayBuffer, ...)` rather than `GLTFLoader.load(url)`, so no request is made for user file content.
- **No upload APIs**: the File Loader and checks never call `fetch`/`XHR` with the user's file bytes. A project lint/review guard flags any network call in the loader/check modules.
- **Samples are downloads, not uploads**: the bundled sample GLBs are fetched (GET) from the app's own static origin. This downloads an app asset to the browser; it does not upload user data and does not involve the user's selected files.
- **Block-on-server requirement**: if any operation would require transmitting file data to a server, it is prevented rather than performed. In practice the pipeline contains no such operation; the check runner and viewer operate purely on in-memory data.

The constraint is verifiable by intercepting network primitives in tests and asserting no outbound request body contains file bytes.

## Error Handling

| Scenario | Handling |
|---|---|
| Invalid GLB (bad magic / not a GLB) | Error finding in panel; viewer stays in empty state; no render attempted (Requirement 1.3) |
| `GLTFLoader.parse` failure | Error finding naming the parse error; no render |
| Sample asset fetch failure | Error finding; viewer empty state |
| Replacing a loaded file | Previous model's geometries/materials/textures disposed before new model mounts (Requirement 1.5) |
| No file loaded | Viewer shows select-file prompt (2.4); panel shows no-file prompt (3.6) |
| Invalid threshold (≤ 0) | Settings rejects the value; threshold unchanged |

Errors surface as `Finding` records with `status = "error"` so the panel treats them uniformly with check results.

## Sample GLB Specification

Two sample GLBs are bundled as static assets and served from the app's origin (e.g., `/samples/valid.glb` and `/samples/oversized.glb`). The app exposes a "Load Sample" control for each.

### Valid Sample GLB (`valid.glb`)

- A small, valid GLB model (a simple piece of furniture geometry, e.g., a low-poly box/cabinet) whose size is **well under** the default 10 MB threshold (target < 1 MB).
- Expected File-Size Check result under default threshold: **pass**.

### Oversized Sample GLB (`oversized.glb`)

- A valid GLB model whose size is **above** the default 10 MB threshold (target ~12 MB, comfortably over under either MB convention).
- Expected File-Size Check result under default threshold: **warning**.

Because committing a >10 MB binary to the repository is undesirable, the oversized sample is **generated at build time** by a small generator script:

```pseudo
function buildOversizedSampleGlb(outPath):
  // Start from the small valid model and add geometry detail / a large binary
  // buffer until the total GLB size exceeds the threshold (e.g., 12 MB),
  // while remaining a valid GLB (correct header, chunk lengths, JSON+BIN).
  glb <- makeValidGlbWithLargeBinary(targetBytes = 12 * BYTES_PER_MB)
  writeBytes(outPath, glb)
```

The generator guarantees a structurally valid GLB (correct `glTF` magic, version, length, and JSON/BIN chunk lengths) so it still parses with GLTFLoader and renders, while exceeding the threshold so the warning path is exercised. The script runs as part of the build/asset step; only the generated `oversized.glb` is served (and can be git-ignored if regenerated locally).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

The properties below are grouped into **Implemented This Iteration** (testable now) and **Specified-Only** (designed for future implementation; not implemented this iteration). Each property uses universal quantification and references the requirements it validates.

### Implemented This Iteration

### Property 1: Client-side confidentiality

*For any* selected file and *any* sequence of operations across the loading, parsing, checking, and rendering pipeline, no outbound network request body contains the loaded file's data.

**Validates: Requirements 1.2, 8.1, 8.2, 8.3**

### Property 2: Load outcome matches validity

*For any* selected file, a model is rendered in the 3D Viewer if and only if the file is a valid GLB; when the file is not a valid GLB, an error finding is produced and no model is rendered.

**Validates: Requirements 1.3, 1.4**

### Property 3: Replacement releases previous resources

*For any* loaded model that is replaced by a new file selection, the previous model's geometries, materials, and textures are disposed and hold no reference in the scene before the new model is mounted.

**Validates: Requirements 1.5**

### Property 4: Viewer frames the whole model

*For any* loaded model, after the viewer frames the model, the model's bounding box lies entirely within the camera's view frustum.

**Validates: Requirements 2.3**

### Property 5: Findings correspond to enabled checks

*For any* loaded file and *any* set of enabled checks, the findings panel lists exactly the findings produced by those enabled checks.

**Validates: Requirements 3.2**

### Property 6: Rendered findings contain required fields

*For any* finding, the rendered finding element contains the finding's check name, its status, and its human-readable message.

**Validates: Requirements 3.3**

### Property 7: Linked findings are selectable and highlight their target

*For any* finding that has a target, the rendered finding exposes a selectable link to that target, and selecting that link sets the viewer's highlight target to the finding's target.

**Validates: Requirements 3.4, 3.5**

### Property 8: Computed file size equals byte length

*For any* selected file, the computed file size in bytes equals the file's actual byte length.

**Validates: Requirements 4.2**

### Property 9: File-size check status and message follow the threshold

*For any* loaded file size and *any* configured threshold, the file-size check produces a finding whose status is `"warning"` when the size is greater than the threshold and `"pass"` when the size is less than or equal to the threshold, and whose message states the file size; the warning message additionally states the configured threshold.

**Validates: Requirements 4.3, 4.4**

### Property 10: Threshold change re-evaluates the file-size check

*For any* loaded file and *any* new threshold value, after the threshold setting changes the file-size finding equals the finding computed directly from the loaded file size and the new threshold, without reloading the file.

**Validates: Requirements 4.5**

### Specified-Only (Not Implemented This Iteration)

The following properties describe behavior that is designed here but intentionally not implemented this iteration. They are recorded so future tasks can implement and verify them directly.

### Property 11: External-reference classification rule

*For any* texture URI string, the classification is `"absolute"` when the string begins with `http://` or `https://`, `"relative"` when the string is not an embedded data reference and not an `http`/`https` URI, and `"embedded"` when the string is an embedded data reference.

**Validates: Requirements 7.2**

### Property 12: Dimensions check computes and reports the bounding box

*For any* loaded model with visible geometry, the dimensions check computes a world-space bounding box from the rendered geometry and produces a finding reporting the box's width, height, and depth.

**Validates: Requirements 5.1, 5.2, 5.3**

### Property 13: Dimensions finding link displays the bounding box

*For any* dimensions-check finding, selecting its link renders a bounding-box overlay in the 3D Viewer.

**Validates: Requirements 5.4**

### Property 14: Unnamed-mesh findings match unnamed mesh nodes

*For any* loaded file, the unnamed-mesh check identifies exactly the mesh nodes whose name is empty or missing; when at least one exists it produces one `warning` finding per such node naming that node, and when none exist it produces a single `pass` finding.

**Validates: Requirements 6.1, 6.2, 6.3**

### Property 15: External-texture findings match external references

*For any* loaded file, the external-texture check identifies exactly the non-embedded texture URIs; when at least one exists it produces one `warning` finding per external reference naming the texture and its classification, and when none exist it produces a single `pass` finding.

**Validates: Requirements 7.1, 7.3, 7.4**

## Testing Strategy

- **Property tests** (minimum 100 iterations each) cover the Implemented properties above, tagged `Feature: glb-inspector, Property N: <text>`. Pure functions (file-size check, size computation, external-reference classifier) are tested directly; pipeline properties mock network primitives and Three.js dispose/render where needed.
- **Unit/example tests** cover specific behaviors: default threshold is 10 MB, orbit controls present and enabled, empty-state prompts shown, Valid Sample → pass, Oversized Sample → warning under default threshold.
- **Spec-Only properties** (11–15) are written against the pure helper functions where possible (e.g., `classifyTextureReference`); the wired checks are deferred to future iterations and will reuse these properties.

---

## Amendment A (Codex, stage 2): As-built architecture

> Everything above this line was generated by Kiro and is preserved. Where the text above (a `Check` registry,
> `CheckRunner`, `LoadedModel`, `FindingTarget`, highlight links, External-Texture check, "MB") disagrees with this
> amendment, this amendment describes what was built. See Requirements Amendment A.

### Modules and responsibilities

Pure functions (no browser, storage or rendering effects):

| Module | Responsibility |
|---|---|
| `src/glb.ts` | Validate the GLB 2.0 container; return the JSON chunk or specific errors |
| `src/externalRefs.ts` | Find buffer/image `uri` values that are not valid embedded base64 data URIs |
| `src/analysis.ts` | `analyzeGlb(buffer)` -> `invalid` / `blocked` / `ok` (no loading, no requests) |
| `src/sizeCheck.ts` | `checkFileSize(bytes, thresholdMiB)` -> a `Finding` |
| `src/findings.ts` | `buildFindings(state, thresholdMiB)` -> `Finding[]` |
| `src/settings.ts` | `parseThreshold` (pure) and `loadThreshold`/`saveThreshold` (storage passed in) |
| `src/dispose.ts` | `disposeObject3D`: dispose each unique geometry, material, texture, skeleton and instanced mesh once |

Integration modules (effects):

| Module | Responsibility |
|---|---|
| `src/controller.ts` | `InspectorController`: load lifecycle, state, stale-result protection, and the **sole ownership** of model disposal |
| `src/gltfParse.ts` | The only place `GLTFLoader` is used; re-inspects the buffer; blocking `LoadingManager` |
| `src/modelBinding.ts` | `ModelDisplay` contract (`show`/`hide`, neither disposes) and `bindModelDisplay(controller, display)` |
| `src/modelSlot.ts` | Attach/detach one model under a parent object, never disposing |
| `src/environment.ts` | Builds the PBR environment and returns a handle that owns the render target |
| `src/viewer.ts` | Three.js scene, camera, orbit controls, framing, Reset view; implements `ModelDisplay`; owns renderer, controls and environment |
| `src/main.ts` | DOM wiring only |

### Model ownership rule

A model is owned by `InspectorController` from the moment the parser returns it. It is released exactly once, and only
by the controller: (1) when a newer `open()` replaces it (after displays have been told to hide it), (2) when it was
produced by a load that was superseded while parsing (it was never shown), (3) on `dispose()`. Displays only show
and hide. The viewer owns and releases its renderer, controls and PBR environment.

### Request guard (four layers)

1. `analyzeGlb` runs before any loader; files with external references never reach it.
2. `createGltfParser` re-inspects the buffer and refuses before constructing a `GLTFLoader`.
3. The loader runs with a `LoadingManager` whose URL modifier throws for every URL except `data:` and `blob:`.
4. A Content-Security-Policy meta tag limits requests to the page origin, `data:` and `blob:`.

An empty base path is not treated as a guard: it does not stop absolute URLs.

---

## Amendment B (Codex, milestone 3): Inspection workspace architecture

> Written by Codex for milestone 3. It extends Amendment A; where they differ, this describes what is built.

### Layers and data flow

```mermaid
flowchart LR
  File[GLB bytes] --> C[InspectorController<br/>load lifecycle, owns models]
  C -->|ready/blocked/error + buffer| S[AnalysisSession]
  S -->|copy of bytes| W[Worker: measureGlb]
  W --> V[Khronos validator]
  W --> G[geometry + UV analysis]
  W --> T[image decoding]
  W -->|Measurements| S
  C -->|ParsedModel: scene + SceneIndex| UI
  S -->|AnalysisState| I[buildInspection<br/>pure]
  B[Budgets] --> I
  I --> UI[summary, inspector, report]
  UI -->|Target| X[objectsForTarget]
  X --> VP[Viewer: highlight, frame, views]
```

* **Pure** (no DOM, no Three.js rendering, no storage): `glb`, `externalRefs`, `analysis/source`, `accessors`, `images`, `geometry`, `validatorReport`, `measure` (dependencies injected), `inspection`, `report`, `settings` parsing, `sizeCheck`, `hierarchy` row logic, `boundsOverlay` maths.
* **Effects**: `controller` (load lifecycle and disposal), `gltfParse` (GLTFLoader), `analysisSession` + `workerRunner` + `worker` (background run), `viewer` and `viewport/*` (WebGL, overlays), `ui/*` and `main.ts` (DOM).

### Source model and targets

`analysis/source.ts` reads the glTF JSON into nodes, meshes, primitives, materials (with texture slots and UV set per slot, honouring KHR_texture_transform), textures (with extension image sources) and images, plus the scene graph with world matrices and reverse lookups (nodes by mesh, materials by texture/image). Findings point at these indices through `Target` values. To select objects, `sceneIndex.ts` maps targets onto the loaded Three.js scene:

* node index -> object comes from `parser.nodeCache` (settled promises of the final node objects). GLTFLoader's own `associations` cannot be used for nodes: when a mesh is reused its clones share one association record, so the last node index wins (observed: all four legs reported the same node). Mesh, primitive and material indices from `associations` are unaffected and used as recorded.
* A texture the source material declares but the loaded material lacks (`map`, `normalMap`, ...) is recorded in `droppedTextures`. GLTFLoader ends a failed image load with `.catch(() => null)` and `assignTexture` skips a null texture, so a scene is returned without the texture; this is what the comparison detects.

### Check model

`CheckResult` has the status `passed | issues | not-checked | pending`; findings have the severities `error | warning | review | info`. `buildInspection` is the only place statuses are decided:

* an analysis-backed check is `pending` while the analysis runs, `not-checked` when it was cancelled or failed or its outcome did not run, and `not-checked` (not `passed`) when its outcome reports untested items;
* budget checks (file size, triangles, materials, texture size) are computed here from stored measurements and the budgets, which is why changing a budget needs no re-analysis;
* `texture-load` (viewer versus source) is folded into `texture-decode` when a decode failure already explains it, and stands alone otherwise, so a dropped texture can never produce a green result;
* five checks are listed as not performed (`NOT_IMPLEMENTED`), each with its reason.

Finding ids are stable (`uv-missing:mesh=0:prim=0:set=0`, `texture-decode:image=1`, `unnamed-mesh:node=2`, `khronos-validator:CODE` ...) and independent of budgets.

### Background analysis

`measureGlb(buffer, deps)` runs the validator, geometry/UV analysis and image decoding. `deps` injects the validator and the decoder, so the same function is tested in Node and run in the worker. `AnalysisSession` owns progress, cancellation (`worker.terminate()`) and stale-result protection (a token; a new file cancels the previous run). The worker removes `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts` and `WebTransport` before any analysis code runs (a `<meta>` CSP does not apply inside a worker), and the validator's external-resource function refuses and records.

### Viewport

Two scenes are drawn each frame: the model scene (optionally with `overrideMaterial`) and an overlay scene (selection fill, selection box, measured bounds). Diagnostic views set `Scene.overrideMaterial` and nothing else, so the model's materials, textures and geometry are never touched and restoring is clearing the override. The selection fill shares the source geometry (never disposed by the overlay). Bounds labels are DOM elements positioned by projecting edge midpoints each frame.

### Khronos tools: what is integrated

| Tool | Decision | Evidence |
|---|---|---|
| glTF Validator (`gltf-validator` 2.0.0-dev.3.10, Apache-2.0, 380 KB, pinned) | **Integrated**, in the analysis worker | Runs in Node (tests) and in the browser worker (verified). External resources refused and recorded (test). It reports nothing for a truncated PNG (test), which is why images are also decoded independently. In this version `IMAGE_NPOT_DIMENSIONS` is an information message, not a warning, and it duplicates our missing-UV finding (suppressed, recorded). |
| glTF Asset Auditor (`@khronosgroup/gltf-asset-auditor` 1.0.6) | **Evaluated, not integrated**; its default commerce budgets (100,000 triangles, 5 materials, 2048 px textures) are used as this project's defaults | Installed in a throwaway folder: 128 MB on disk (Babylon.js core 70.5 MB) and a native `canvas` dependency, for a browser tool. On the clean side-table sample it ran in 42 ms and agreed with our measurements (0.600 x 0.600 x 0.740, 24 authored triangles, 2 materials); it counts a mesh once (24) whereas the drawn count with node reuse is 72, and its report has no node, material or texture targets. On a file with a truncated PNG its image loader threw and no report was produced. Its slow checks (beveled and non-manifold edges, UV overlap, UV gutter) are not computed by default. Draco is a documented known issue. This was a one-off manual evaluation and is not an automated test. |

### Limits of this design

Bounds use the rest pose (skins and morph targets are not applied) and instanced meshes are bounded by their transformed bounding boxes. Draco, meshopt, sparse accessors and KTX2/Basis are not decoded: the checks that need them are reported as not checked, while JSON-only facts (counts, missing UV sets) are still reported. Analysis covers the default scene only. The Khronos validator was verified in Chrome/Edge-class browsers (module workers); other browsers are untested.

### Boundary for the next milestone

Nothing in the UI offers repair or optimization. The seams that milestone needs already exist: `SourceModel` identifies parts, materials and textures by index; `measureGlb` can be run on any buffer, including an optimized copy, to revalidate it; the controller treats every loaded buffer as read-only and shows a copy separately. The constraints are recorded as Requirement 22 (work on a copy, keep part names, materials, variants and metadata, revalidate, never merge look-alike parts or materials).