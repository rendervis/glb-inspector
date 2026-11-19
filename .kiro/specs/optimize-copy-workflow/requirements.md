# Requirements Document

## Introduction

GLB Inspector currently inspects a loaded GLB file. This feature adds an "Optimize a copy" workflow that produces a smaller, validated copy of the loaded GLB without modifying the original. The workflow uses conservative cleanup (dedup, prune, texture resize) through a pure transform module that FurnishAR can reuse, explicit per-texture resizing in a worker, validation and measured before/after comparison, and an Original/Optimized preview toggle.

The feature also fixes an underlying parse concurrency defect: a load slot must stay held until the underlying parser settles, so that the number of simultaneously active underlying parsers is bounded.

Geometry simplification and UV or topology repair are out of scope. The interface provides no working controls for them.

## Glossary

- **Inspector**: The GLB Inspector browser application.
- **Load_Slot**: The exclusive right to run one underlying parse of a model file at a time.
- **Underlying_Parser**: The parser invocation that decodes a GLB into a scene, regardless of whether the caller still awaits the result.
- **Abandoned_Parser**: An Underlying_Parser whose caller gave up after a deadline but which has not yet settled.
- **Reload_Message**: A user-visible message instructing the user to reload the page.
- **Optimize_Panel**: The collapsible bottom panel titled "Optimize a copy".
- **Transform_Module**: A pure module with no DOM or Inspector dependencies that takes GLB bytes and options and returns optimized GLB bytes and a result report.
- **Allowed_Transforms**: The set consisting only of dedup, prune and textureResize from @gltf-transform/functions.
- **Unsupported_Content**: Any glTF extension or structure not on the supported list defined in the Transform_Module.
- **Resize_Worker**: A Web Worker that resizes texture images using canvas or OffscreenCanvas.
- **Max_Dimension**: The user-specified maximum pixel size of the longer texture side for one texture.
- **Original_Copy**: The unmodified GLB bytes the user loaded.
- **Optimized_Copy**: The GLB bytes produced by the Transform_Module.
- **Resource_Budget**: The aggregate limit across the Original_Copy, working document, output bytes, image processing memory and preview resources.
- **Resource_Handle**: Any worker, ImageBitmap, object URL, output buffer or preview model held by the workflow.
- **Comparison_Report**: The table of measured before and after values for the Original_Copy and Optimized_Copy.
- **Preview_Toggle**: The control that switches the single rendered model between Original and Optimized.
- **Verification_Suite**: The deterministic automated tests and browser checks for this feature.

## Requirements

### Requirement 1: Bounded Parser Concurrency

**User Story:** As a user, I want model loads to stay bounded in parser concurrency, so that a stalled parse cannot pile up work and exhaust memory.

#### Acceptance Criteria

1. THE Load_Slot SHALL remain held until the Underlying_Parser settles by resolving or rejecting.
2. WHEN a load deadline elapses before the Underlying_Parser settles, THE Inspector SHALL report the load as failed and count the Underlying_Parser as one Abandoned_Parser.
3. WHILE one Abandoned_Parser exists, THE Inspector SHALL keep the Load_Slot held by that Abandoned_Parser.
4. WHILE one Abandoned_Parser exists, THE Inspector SHALL reject each new load request with the Reload_Message.
5. WHEN the Abandoned_Parser settles, THE Inspector SHALL release the Load_Slot and accept new loads.
6. THE Inspector SHALL permit at most 1 Abandoned_Parser at any time.
7. THE Verification_Suite SHALL include a regression test that measures the maximum number of simultaneously active Underlying_Parsers and asserts that the maximum is 1 across sequential, rapidly repeated and deadline-expired loads.

### Requirement 2: Collapsible Optimize Panel

**User Story:** As a user, I want a collapsible "Optimize a copy" panel, so that optimization is available without crowding the inspection view.

#### Acceptance Criteria

1. THE Inspector SHALL display the Optimize_Panel at the bottom of the main view.
2. WHEN the Inspector starts, THE Optimize_Panel SHALL be collapsed.
3. WHEN the user activates the Optimize_Panel header, THE Optimize_Panel SHALL toggle between collapsed and expanded and expose its state through the aria-expanded attribute.
4. WHILE no model is loaded, THE Optimize_Panel SHALL disable all optimization actions and display a message that a model must be loaded first.
5. THE Optimize_Panel SHALL be operable by keyboard alone.
6. THE Optimize_Panel SHALL contain no controls for geometry simplification, UV repair or topology repair.

### Requirement 3: Conservative Reusable Cleanup

**User Story:** As a developer, I want a conservative, reusable cleanup module, so that optimization never alters content in unexpected ways and FurnishAR can reuse it.

#### Acceptance Criteria

1. THE Transform_Module SHALL depend on @gltf-transform/core and @gltf-transform/functions at exact pinned versions in package.json with no range operators.
2. THE Transform_Module SHALL apply only the Allowed_Transforms: dedup, prune and textureResize.
3. THE Transform_Module SHALL have no imports from DOM APIs, Inspector UI modules or Inspector controller modules.
4. THE Transform_Module SHALL accept GLB bytes and options and return GLB bytes and a result report.
5. WHEN the input GLB contains Unsupported_Content, THE Transform_Module SHALL refuse the input with an error naming the Unsupported_Content before rewriting any data.
6. IF the input is not a valid GLB, THEN THE Transform_Module SHALL return an error and produce no output bytes.
7. WHEN the user selects dedup or prune, THE Transform_Module SHALL run only the selected Allowed_Transforms in a fixed deterministic order.
8. WHEN the Transform_Module is run twice on identical input and options, THE Transform_Module SHALL produce byte-identical output.
9. THE Transform_Module SHALL leave the input byte array unmodified.

### Requirement 4: Explicit Per-Texture Resize

**User Story:** As a user, I want explicit per-texture resizing, so that I control quality loss and avoid visual damage.

#### Acceptance Criteria

1. THE Optimize_Panel SHALL list each texture with its name or index, current dimensions and a Max_Dimension input.
2. WHEN no Max_Dimension is set for a texture, THE Transform_Module SHALL leave that texture unchanged.
3. IF a Max_Dimension is greater than or equal to the longer side of the texture, THEN THE Resize_Worker SHALL leave that texture at its current dimensions.
4. WHEN a texture is resized, THE Resize_Worker SHALL preserve the aspect ratio and round each side to an integer of at least 1 pixel.
5. THE Resize_Worker SHALL resize images using canvas or OffscreenCanvas.
6. WHEN a texture with an alpha channel is resized, THE Resize_Worker SHALL preserve the alpha channel and the verification test SHALL confirm alpha values remain within the tolerance recorded in the test.
7. WHEN a texture used as a normal map or packed channel map is resized, THE Resize_Worker SHALL process pixels without color-space conversion or premultiplication, and the verification test SHALL confirm that each channel remains within the tolerance recorded in the test.
8. WHEN one image is shared by multiple textures with different Max_Dimension values, THE Optimize_Panel SHALL apply the smallest requested Max_Dimension to the shared image and show which textures share the image.
9. IF the browser does not support OffscreenCanvas or canvas decoding in the worker, THEN THE Optimize_Panel SHALL disable resizing and state the reason.
10. THE Optimize_Panel SHALL show no reduction value for a texture until resizing completes for that texture.

### Requirement 5: Validation and Measured Comparison

**User Story:** As a user, I want the result validated and compared with measured numbers, so that I can trust the optimized copy.

#### Acceptance Criteria

1. WHEN the Transform_Module returns an Optimized_Copy, THE Inspector SHALL validate the Optimized_Copy with the same validator used for the Original_Copy.
2. THE Comparison_Report SHALL show measured byte size, texture byte size, texture count, image count, mesh count and validator issue counts for the Original_Copy and the Optimized_Copy.
3. IF the Optimized_Copy byte size is less than the Original_Copy byte size, THEN THE Comparison_Report SHALL label the change as a reduction and show the measured byte and percentage difference.
4. IF the Optimized_Copy byte size is equal to or greater than the Original_Copy byte size, THEN THE Comparison_Report SHALL label the result as unchanged or larger and omit the word reduction.
5. IF validation of the Optimized_Copy reports more errors than the Original_Copy, THEN THE Inspector SHALL disable download of the Optimized_Copy and display the new errors.
6. THE Inspector SHALL render exactly one model at a time in the viewport.
7. WHEN the user activates the Preview_Toggle, THE Inspector SHALL switch the rendered model between Original and Optimized and release the previously rendered model's preview resources that are not needed.
8. WHEN the user downloads the Optimized_Copy, THE Inspector SHALL name the file with a suffix that differs from the Original_Copy filename.
9. THE Inspector SHALL leave the Original_Copy unmodified and available.
10. THE Inspector SHALL display only values measured from the actual files.

### Requirement 6: Resource Protection and Cancellation

**User Story:** As a user, I want optimization to respect resource limits and be cancellable, so that large files cannot freeze or crash my browser.

#### Acceptance Criteria

1. THE Inspector SHALL enforce a Resource_Budget covering the Original_Copy, working document, output bytes, image processing memory and preview resources in aggregate.
2. WHEN the user starts optimization, THE Inspector SHALL estimate the aggregate memory from file contents and refuse to start if the estimate exceeds the Resource_Budget, with a message stating the estimate and the budget.
3. IF actual usage during processing exceeds the Resource_Budget, THEN THE Inspector SHALL stop optimization and release all Resource_Handles.
4. THE Inspector SHALL run the Transform_Module and the image resizing in Web Workers.
5. WHILE optimization runs, THE Optimize_Panel SHALL display progress derived from completed work steps and the count of completed textures.
6. WHILE optimization runs, THE Optimize_Panel SHALL provide a Cancel control.
7. WHEN the user activates Cancel, THE Inspector SHALL terminate the workers, release all Resource_Handles and return the Optimize_Panel to its idle state.
8. IF optimization exceeds its deadline, THEN THE Inspector SHALL terminate the workers, release all Resource_Handles and display a timeout message.
9. THE Inspector SHALL run no more than a fixed maximum number of concurrent image resize operations, with the maximum defined in the limits module.
10. WHEN optimization finishes, fails or is cancelled, THE Inspector SHALL release all workers, ImageBitmaps, object URLs and unneeded output buffers.
11. WHILE an optimization is running, THE Inspector SHALL reject a second optimization start request.
12. WHEN a different model is loaded, THE Inspector SHALL cancel any running optimization and release the Optimized_Copy.

### Requirement 7: Verification and Accurate Records

**User Story:** As a maintainer, I want deterministic verification and accurate records, so that the feature's behavior and the role of Kiro are credibly documented.

#### Acceptance Criteria

1. THE Verification_Suite SHALL include deterministic unit tests for the Transform_Module covering each Allowed_Transform, refusal of Unsupported_Content and byte-identical repeat output.
2. THE Verification_Suite SHALL include tests for cancellation, deadline expiry, concurrency bounds and Resource_Handle release.
3. THE Verification_Suite SHALL include a browser check that expands the Optimize_Panel, runs an optimization on a sample GLB, toggles Original and Optimized, and confirms a single rendered model.
4. THE Verification_Suite SHALL include a browser check that the Optimize_Panel contains no geometry simplification, UV repair or topology repair controls.
5. THE Verification_Suite SHALL run without network access and use sample GLB files generated by repository scripts.
6. WHEN the Verification_Suite runs, THE Verification_Suite SHALL report each check as passed or failed with no check skipped silently.
7. THE Inspector documentation SHALL describe the Optimize workflow, its limits and its out-of-scope items.
8. THE docs/KIRO_CONTRIBUTIONS.md file SHALL record only contributions that Kiro actually made to this feature.
9. THE Inspector SHALL NOT be published, pushed or submitted as part of this feature.
