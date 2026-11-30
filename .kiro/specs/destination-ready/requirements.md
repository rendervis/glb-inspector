# Requirements Document

## Introduction

Version 0.6.0 turns GLB Inspector from an inspector that explains problems into a tool with which a furniture seller or a 3D freelancer can finish the job: know whether a model will be accepted where it is going, make it really smaller, fix the common placement mistakes, and send a clear report to whoever made the model. The UI stays as it is; only the controls needed for these goals are added.

Evidence used (public sources, read 2026-11-19):
- Amazon "3D model technical requirements" (Seller Central help page G7RGSNQFZ2BAG7K3, publicly readable; the rules below are as quoted by the open ModelReady rule file, checked 2026-09-18): GLB or glTF; no errors from the Khronos glTF-Validator; at most 200,000 triangles; textures square, power of two, between 2048 and 4096 px; PNG or JPG, not data URIs; BaseColor and metallicRoughness maps on every material; no animation, cameras or lights; only listed extensions (KHR_materials_sheen, _transmission, _clearcoat, _ior, _volume, KHR_draco_mesh_compression, KHR_interactivity); floor products rest on Y=0, centred at the base in X and Z; double-sided not supported. No file-size limit on Amazon's own page (third-party guides cite 5 MB).
- Shopify "3D modeling checklist for Partners" and product media help: GLB up to 500 MB; above 15 MB Shopify re-optimizes the file itself; models are typically about 4 MB; textures for mobile web no larger than 2048 px, optimized JPG preferred; real-world scale; origin centred at the base; one UV set; occlusion, roughness and metalness packed in one map.
- Shopify community thread on a GLB preflight tool (2026-09): common failures are wrongly packed textures, scale and orientation problems in AR, polygon counts too high for older phones, oversized textures and misplaced pivots from CAD exports and AI generators; merchants pay for one-time optimization.
- Market: several free browser compressors (gltf.report, compress-glb, optimizeglb, Glint) offer Draco or Meshopt, WebP, resizing and simplification but no furniture checks and no proof that variants and parts survive; ModelReady checks Amazon and Shopify rules but does not fix anything. The difference this version builds on: a destination verdict, real reduction, fixes, and a verified proof of preservation, in one local tool.

Out of scope: UV unwrapping or repacking and texture re-baking (an automatic unwrap invalidates the existing textures and Shopify's checklist asks for manually unwrapped UVs); converting triangles to quads (a GLB stores only triangles; quads exist only in the source files of modelling tools); USDZ export; a backend or any upload; redesigning the UI.

## Glossary

- **Destination profile**: a named set of rules and budget values for a place a model is published to (Amazon, Shopify, Web and mobile AR, Custom). Each rule has a source link, the date it was read, and a kind: required or advisory.
- **Budgets**: the existing dialog with file size, triangles, materials and largest texture side. In this version it is the single source of the limits used by the inspection, the verdict and Reduce file size.
- **Verdict**: the result of checking one model against the active destination profile: Accepted, Accepted with warnings, Not accepted, or Cannot tell. It is a prediction from the published rules, not the platform's decision.
- **Model on screen**: the original or the optimized copy, as chosen with the existing Original / Optimized switch.
- **Shape deviation**: the largest distance, in millimetres, between the surface of a part in the copy and the same part in the original, measured on sample points in both directions.
- **Edit mode**: an added panel state in which the user changes the level of detail of the whole model or of the selected part with a slider and sees the result on the copy in the viewer.
- **Expected-change manifest**: the list of changes a run made on purpose (resized images, re-encoded images, compressed or simplified meshes, moved root transforms). The semantic comparison accepts exactly these changes and nothing else.

## Requirements

### Requirement 1: Destination profiles in Budgets

**User Story:** As a seller, I want to pick where the model is going, so that the limits match that place without me looking them up.

#### Acceptance Criteria

1. THE Budgets dialog SHALL show a Destination field above the existing budget fields, with the options Custom, Amazon, Shopify and Web and mobile AR.
2. WHEN the user picks a destination THE System SHALL fill file size, triangles, materials and largest texture side with that profile's values and SHALL apply them at once, as the dialog does today.
3. WHEN the user edits a budget value after picking a destination THE System SHALL keep the edited value and SHALL show the destination as "Custom (based on <profile>)".
4. THE System SHALL store the chosen destination and the budget values in this browser, as the budgets are stored today.
5. THE Budgets dialog SHALL show, for the active profile, its rules with their kind (required or advisory), source link and the date the source was read.
6. THE profile values that are not published by the platform (for example a file size for Amazon or for Web and mobile AR) SHALL be labelled as this tool's recommendation, not as the platform's rule.

### Requirement 2: Budgets drive Reduce file size

**User Story:** As a user, I want Reduce file size to respect the limits I set in Budgets, so that I do not have to set them twice or tick an extra box.

#### Acceptance Criteria

1. THE "Fit to a file-size budget" checkbox and its separate "Maximum file size" field SHALL be removed; Reduce file size SHALL always use the file-size budget from Budgets as its target.
2. WHEN a texture is larger than the largest-texture-side budget THE System SHALL lower it to that side in every attempt, without the user choosing a resize option.
3. THE "Lowest allowed texture resolution" control SHALL stay in the strip with the existing steps (4096, 2048, 1024, 512 and "do not resize"), and its default SHALL come from the active profile (2048 for Amazon, 1024 otherwise).
4. WHEN the original already meets every budget THE System SHALL apply only changes that lose no texture resolution (cleanup and the lossless or near-lossless encodings of Requirements 6 and 7 allowed by the profile), as 0.5.1 does for the file size.
5. THE strip SHALL state the target it uses in words, for example "Target: 4.00 MiB from Budgets (Shopify)", with a control that opens Budgets.
6. THE existing guarantees of the budget workflow SHALL stay: every attempt starts from the original, at most three resize steps, stop at the first verified copy that meets the target, one run deadline, one memory budget, and Cancel.

### Requirement 3: Verdict for the destination

**User Story:** As a seller, I want a clear accepted or not accepted for the place I publish to, with the reasons, so that I know whether I can upload the model.

#### Acceptance Criteria

1. THE System SHALL show the verdict of the model on screen for the active profile as one of: Accepted, Accepted with warnings, Not accepted, Cannot tell.
2. THE verdict SHALL be Not accepted when any required rule fails, Accepted with warnings when only advisory rules fail, Cannot tell when a required rule could not be checked, and Accepted otherwise.
3. THE verdict SHALL list each failed or unchecked rule with the measured value, the limit, and the source.
4. THE System SHALL add the checks the profiles need and the inspection does not have yet: textures square and power of two; smallest texture side; texture format and data: URI images; BaseColor and metallicRoughness present on every material; animations, cameras and lights present; extensions used outside the profile's list; resting on Y=0 and centred at the base in X and Z (within 1 cm); double-sided materials.
5. WHEN a copy exists THE System SHALL show the verdict of the original and of the copy side by side in the strip result, so the user sees whether the copy changes the verdict.
6. THE verdict SHALL say that it is based on the published rules read on the stated date and that the platform makes the final decision.

### Requirement 4: The inspector follows the model on screen

**User Story:** As a user, I want Issues, Materials and Textures to describe the model I am looking at, so that I can check the copy as well as the original.

#### Acceptance Criteria

1. WHEN the optimized copy is on screen THE Issues, Materials and Textures tabs SHALL show the inspection of the copy, built from the analysis the verification already ran on it.
2. WHEN the original is on screen THE tabs SHALL show the original, as today.
3. THE panels SHALL say which model they describe ("Original file" or "Optimized copy"), replacing the current note that the panels always describe the original.
4. WHEN the user locates an issue of the copy THE viewer SHALL select the matching object of the copy; WHEN that object cannot be found THE System SHALL say so instead of selecting another object.
5. WHEN no 3D view is drawing THE tabs SHALL still follow the Original / Optimized choice, and nothing SHALL say that a model is on screen.

### Requirement 5: Report for the model maker

**User Story:** As a seller, I want to send the model maker one file with what is wrong, so that they can fix it without guessing.

#### Acceptance Criteria

1. THE Export report action SHALL offer the existing JSON report and a printable HTML report.
2. THE HTML report SHALL contain the file name, size, date, the active profile and its verdict, each failed rule with value, limit and source, the issues grouped by severity with their evidence and suggested action, and a picture of the viewer when a 3D view is drawing.
3. WHEN a copy exists THE reports SHALL include the copy's size, verdict, the proof of preservation and the list of changes made.
4. THE reports SHALL be created in the browser and SHALL contain no data sent anywhere.

### Requirement 6: Real texture size reduction by re-encoding

**User Story:** As a user, I want the textures stored in a smaller format when that keeps them looking the same, so that the file really becomes smaller and not only when I lower the resolution.

#### Acceptance Criteria

1. THE System SHALL re-encode a texture only into a format the active profile allows: PNG or JPEG for Amazon and Shopify; PNG, JPEG or WebP (EXT_texture_webp) for Web and mobile AR and for Custom when the user allows WebP.
2. WHEN a texture has no transparency THE System SHALL try JPEG; WHEN WebP is allowed THE System SHALL also try WebP, with and without transparency.
3. THE System SHALL keep a re-encoded texture only when it is smaller than the current one and its measured difference from the decoded original is within the tolerance for its use: colour maps by mean and largest channel error, normal maps by the largest angle between normals, packed occlusion, roughness and metalness maps per channel.
4. THE System SHALL report per texture the format before and after, the bytes before and after, and the measured difference, or the reason the texture was kept.
5. THE re-encoded textures SHALL be listed in the expected-change manifest, so that the semantic comparison accepts exactly those changes.

### Requirement 7: Compressed geometry: open, preview, verify and write

**User Story:** As a user, I want geometry compressed when the destination supports it, and I want to be able to reopen and check the compressed file here.

#### Acceptance Criteria

1. THE System SHALL open, analyse and preview files that use KHR_draco_mesh_compression or EXT_meshopt_compression (with KHR_mesh_quantization), with decoders served from the app's own origin and no external request.
2. THE safety preflight SHALL bound the decoded size of compressed geometry from the counts declared in the file before decoding, and SHALL refuse a file whose declared counts exceed the existing limits.
3. THE System SHALL offer Draco compression only when the active profile allows KHR_draco_mesh_compression (Amazon, Web and mobile AR, Custom), and Meshopt compression only when it allows EXT_meshopt_compression (Web and mobile AR, Custom).
4. THE semantic comparison SHALL decode the compressed copy and SHALL compare its geometry with the original within the quantization tolerance recorded in the expected-change manifest; any difference above that tolerance SHALL block export.
5. THE strip SHALL state that compressed files need a viewer that supports the extension and that the active profile allows it.

### Requirement 8: Placement fixes

**User Story:** As a user, I want the model placed on the floor, centred and in metres with one click, because these are the most common reasons a model looks wrong in AR.

#### Acceptance Criteria

1. WHEN the model does not rest on Y=0 or is not centred at its base in X and Z THE System SHALL offer "Place on floor and centre" on the copy.
2. WHEN the longest side is outside the usual furniture range THE System SHALL offer a unit correction (from centimetres or millimetres to metres, or the reverse) and SHALL show the resulting width, height and depth before the user applies it.
3. THE placement fix SHALL change only the transforms of the scene's root nodes; geometry, materials, names, hierarchy and variants SHALL stay as they are, and the change SHALL be listed in the expected-change manifest.
4. AFTER the fix THE verification SHALL measure the new bounds and SHALL confirm that the model rests on Y=0 and is centred within 1 cm.
5. THE System SHALL never apply a placement fix automatically; the user chooses it.

### Requirement 9: Shape-preserving simplification

**User Story:** As a user, I want fewer triangles when the destination or a phone needs it, without the shape of the furniture changing in a way I can see.

#### Acceptance Criteria

1. THE System SHALL simplify a mesh only within a shape-deviation limit, by default 1 mm and adjustable in the strip, and SHALL keep UV seams, hard edges, open borders and the boundaries between parts.
2. WHEN the model is over the triangle budget THE Create action SHALL try to reach the budget by simplifying the parts with the most triangles first, and SHALL stop before any part exceeds the deviation limit; WHEN the budget cannot be reached within the limit THE System SHALL say so and keep the best verified copy.
3. THE System SHALL never merge, remove or rename parts, and SHALL never simplify a mesh shared by material variants in a way that differs between variants.
4. THE verification SHALL measure the shape deviation of every simplified part and SHALL block export when any part exceeds the limit.
5. THE strip SHALL add an Edit mode with a level-of-detail slider for the whole model and for the selected part, showing the triangle count and the measured deviation, and SHALL update the copy in the viewer within about one second for a part up to 100,000 triangles.
6. THE Edit mode SHALL change only the copy; the original SHALL stay untouched, and leaving Edit mode SHALL keep or discard the changes as the user chooses.

### Requirement 10: What stays guaranteed

**User Story:** As a user, I want the new features to keep the promises the tool already makes.

#### Acceptance Criteria

1. THE original file SHALL never be changed; every change is made on a copy.
2. THE export gate SHALL stay: a copy that fails verification, or whose changes are not exactly those in the expected-change manifest, SHALL not be downloadable.
3. THE System SHALL keep all processing in the browser, with no upload and no external request.
4. THE existing safety limits, deadlines, memory budgets and Cancel SHALL apply to every new step.
5. THE UI SHALL keep its current layout; new controls SHALL be added inside the Budgets dialog, the strip, the inspector panels and the Export report action.