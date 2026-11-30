# Requirements Document

## Introduction

Version 0.6.0 (spec `destination-ready`) added destination profiles, Reduce file size, placement fixes and Edit mode. The owner's review found ten problems in the editing experience. This spec fixes those ten problems and adds the UV and pivot controls the owner asked for. It adds no other feature, does not redo finished work, and does not push or deploy anything.

What exists today (read from the code on 2026-11-29) and what is missing, per owner item:

1. **Menus.** `.menu__panel` (src/style.css) uses `var(--panel)` with the text colour inherited from the dark top bar, so the Samples and Export items are hard to read. `.menu__item span` is muted, `.menu__item:hover` uses `--violet-bg`, and there is no selected/current style. `.menu__panel` is `position: absolute; right: 0; width: 20rem; max-width: 86vw`, so the Samples panel can run past the left edge or the bottom edge on narrow or short screens.
2. **Texture resolution.** The strip shows `#opt-budget-floor` ("Lowest allowed texture resolution", options 4096, 2048, 1024, 512, "Do not resize textures") in the main column. `runPlan.ts` applies the Budgets largest-side limit first and always; the lowest allowed value only limits the extra size-ladder steps (at most three, each below the largest remaining side). Nothing stops a lowest value above the Budgets limit (for example limit 512, lowest 1024), which has no effect and is contradictory.
3. **Verdict.** `verdictFor.ts` gives Accepted / Accepted with warnings / Not accepted / Cannot tell and `verdictNote` always adds "The platform makes the final decision." The report HTML repeats this text. There are no concrete reasons next to the headline, and Validator errors outside the profile's rules are not part of the headline.
4. **Visible editor.** `renderEditPanel` (src/ui/editDetail.ts) is appended inside `#optimize-strip`, below the result. The strip is capped at `--strip-max` (about 11 to 21 rem) and scrolls inside, so on a normal laptop screen the slider and the model are not both visible without scrolling.
5. **Contextual editing.** There is one generic "Edit detail" button. It only changes level of detail (triangle count). The view modes (`VIEW_MODES` in src/viewport/diagnosticViews.ts: Material, Wireframe, Normals, UV checker) do not change what can be edited. The Issues cards have an "Inspect normals" action that only switches the view; no normal repair exists.
6. **Selection and preview.** `selectedPart()` (optimizeWiring.ts) maps the selection to a glTF mesh, but the user must still choose the "Selected part" radio. The slider input handler only patches the readout; `createPreviewer` (simplifyPreview.ts) waits 150 ms after the LAST request (trailing debounce), so while the user keeps moving the slider no preview is requested at all. `onResult` applies a result to `requested`, which is read at result time, not captured when the request was sent.
7. **UV for tiled textures.** Nothing edits UVs. Inspection already reads `TEXCOORD_n`, reports "UVs outside the 0-1 range" as information (tiling is normal), computes texel density from base-colour header sizes and world area (including an existing `KHR_texture_transform` scale), and reports UV overlap.
8. **Anchoring and position.** `placement.ts` has "Place on floor and centre" (`#opt-place-floor`, unchecked and never preselected) and "Fix units" (scale about the base centre, never preselected). Both change only the top-level (root) node transforms, and only when chosen. There is no Wall or Ceiling or Custom anchor, no separate anchoring versus "move object" control, and the Advanced line "This model is not on the floor" is shown for any model that fails the floor rule, including ones that should not rest on a floor.
9. **Consistent data.** `buildInspectorContext` (inspectionContext.ts) shows the verified copy only when a verified copy exists. While Edit mode shows the working preview (an unverified copy in the same slot), the inspector still describes the original and says "Showing data for: Original file", although the viewer shows the preview. Selecting an object does not change the numbers in the summary strip or the inspector tabs, which always list the whole file.
10. **Responsive and verification.** Tabs (`data-mtab`: Objects, Viewer, Findings) exist only at 899 px or narrower. From 900 to 1180 px the workspace keeps three columns (12 to 14 rem, flexible, 19 to 22 rem), which leaves the viewer narrow on tablets. The strip is not part of the tabs. Earlier releases verified the browser flow with scripts and headless Chrome (software WebGL); the owner asks that this spec's interactions are driven in a real running app and that automated tests are not reported as visual verification.

Out of scope: UV unwrapping, UV repacking, texture re-baking, automatic baked/atlas mapping changes, normal repair, any new destination profile, a backend, push or deploy.

## Glossary

- **Inspector**: the GLB Inspector web application (the whole app).
- **Editor_Panel**: the Edit mode control surface added or moved by this spec. It sits next to the viewer.
- **Viewer**: the 3D view (`#viewer-pane`).
- **Edit_Session**: the time between entering Edit mode and Apply or Discard. All changes in it are an unverified working preview.
- **Working_Preview**: the unverified copy shown in the viewer during an Edit_Session. It is a separate parse of the original bytes.
- **Verified_Copy**: the optimized copy produced by Create optimized copy and accepted by the verification and the export gate.
- **Shown_Version**: the version of the model the viewer currently shows: Original, Working_Preview or Verified_Copy.
- **Edit_Target**: the object the Editor_Panel changes: the selected object, or the whole model when nothing is selected.
- **Geometry_Edit**: changing the triangle count of the Edit_Target with the level-of-detail slider (the only geometry edit that exists today).
- **UV_Edit**: changing the UV mapping of the Edit_Target with the controls of Requirement 7.
- **UV_Transform**: scale (repeat) in U and V, rotation and offset, applied to the TEXCOORD data of one UV set.
- **Texel_Density**: texels of the base-colour texture per metre of surface, as the inspection already computes it.
- **Repeat_Size**: the physical length in metres that one repeat of the texture covers on the surface.
- **Baked_Mapping**: a UV set that looks like an atlas, lightmap or packed layout (see Requirement 7).
- **Pivot**: the chosen anchor point of the model's measured world bounding box (for example its bottom centre), which the Inspector places at the file origin. A GLB has no pivot separate from position.
- **Pivot_Anchor**: one of Keep original, Floor, Wall, Ceiling, Custom (defined in Requirement 8); it selects which point of the world bounding box is placed at the file origin.
- **Whole_File_Totals**: triangles, materials, textures and issue counts of the entire Shown_Version.
- **Object_Info**: the same numbers restricted to the selected object.
- **Verdict**: the destination result of Requirement 3.
- **Expected_Change_Manifest**: the list of changes a run made on purpose; the semantic comparison accepts exactly these and nothing else (`ExpectedChanges` in src/optimize/semantics.ts).
- **Export_Gate**: the existing rule set (`canDownload` in src/optimize/compare.ts) that blocks a download when verification fails.
- **Narrow_Layout**: a viewport 1024 px wide or narrower.

## Requirements

### Requirement 1: Readable, on-screen menus

**User Story:** As a user, I want the Samples and Export menus to be easy to read and to fit on my screen, so that I can pick an item without squinting or scrolling the page.

#### Acceptance Criteria

1. THE Inspector SHALL render the text of every Samples and Export menu item, and its description line, with a contrast ratio of at least 4.5:1 against the item background in the normal, hover, keyboard-focus and selected states.
2. WHEN the pointer or keyboard focus is on a menu item, THE Inspector SHALL show a hover or focus background that keeps the item text and description at a contrast ratio of at least 4.5:1.
3. WHILE a menu item represents the currently open sample, THE Inspector SHALL mark that item as selected with a visible style and `aria-current="true"`.
4. WHEN a menu is opened, THE Inspector SHALL place the whole panel inside the visible viewport horizontally and vertically at viewport widths from 320 px to 1920 px and heights from 480 px to 1080 px.
5. IF the menu panel is taller than the space available in the viewport, THEN THE Inspector SHALL scroll the panel content inside the panel.
6. WHEN the user presses Escape or clicks outside an open menu, THE Inspector SHALL close that menu.

### Requirement 2: Texture resolution in Advanced, without contradictory values

**User Story:** As a user, I want the main screen to follow the Budgets texture limit and the extra size reductions to live in Advanced, so that I cannot enter values that contradict each other.

#### Acceptance Criteria

1. THE Inspector SHALL show the texture-size limit from Budgets (and its destination) as a read-only line in the main Reduce file size column, with the existing Edit budgets button.
2. THE Inspector SHALL move the "Lowest allowed texture resolution" control from the main column into the Advanced section and keep its identifier `opt-budget-floor`.
3. THE Advanced section SHALL explain next to that control that the Budgets limit is always applied first, and that this value allows extra texture reductions, below the Budgets limit and down to this value, only when the copy is still larger than the file-size target.
4. WHEN the Budgets largest texture side changes, THE Inspector SHALL offer in "Lowest allowed texture resolution" only the options that are less than or equal to that largest side, plus "Do not resize textures".
5. IF the stored lowest allowed resolution is greater than the Budgets largest texture side, THEN THE Inspector SHALL change it to the largest option that is at most that side and SHALL tell the user in one visible sentence which value was changed and why.
6. WHEN the lowest allowed resolution is set, THE run plan (`planRun`) SHALL receive a value that is at most the Budgets largest texture side, so that the pair (maximum 512, minimum 1024) cannot reach the plan.
7. WHERE the user has set a per-texture override in Advanced, THE Inspector SHALL keep applying the override before the lowest allowed resolution, as `runPlan.ts` does today.
8. WHILE a run is in progress, THE Inspector SHALL disable the "Lowest allowed texture resolution" control.

### Requirement 3: Destination result with concrete reasons

**User Story:** As a seller, I want one clear result for my destination with the reasons, so that I know what to correct and never see a success message that is not true.

#### Acceptance Criteria

1. THE Inspector SHALL replace the general disclaimer sentence in the Issues panel verdict (`verdictNote`) with a destination result line that names the destination and shows exactly one of three labels: "Meets the checked requirements", "Needs corrections", "Incomplete check".
2. WHEN every required rule of the destination passes, THE validator reports no errors, and no check that a required rule depends on is partly checked or untested, THE Inspector SHALL show "Meets the checked requirements".
3. IF any required rule fails or the Khronos validator reports one or more errors for the Shown_Version, THEN THE Inspector SHALL show "Needs corrections".
4. IF no required rule fails and at least one required rule or required check could not be evaluated, THEN THE Inspector SHALL show "Incomplete check".
5. THE Inspector SHALL list under the result line every reason behind it in plain words: for "Needs corrections" each failed required rule and each validator error group with its count; for "Incomplete check" each rule or check that could not be evaluated and why; for "Meets the checked requirements" the advisory rules that did not pass, if any, labelled as advice.
6. WHEN a reason concerns a placeable object, a rule, a texture or a material, THE Inspector SHALL make that reason a control that selects and frames that object, as the issue cards do today.
7. THE Inspector SHALL keep the source link and the date the rules were read in the rule details, and SHALL state that the result covers the checked requirements only, in one sentence that is not the old "platform makes the final decision" disclaimer.
8. THE Inspector SHALL compute the result for the Shown_Version, including the Working_Preview, and SHALL label which version the result belongs to.
9. THE JSON report and the printable HTML report SHALL carry the same three labels and the same reasons as the screen, and THE JSON report SHALL keep the existing stable status identifiers.
10. THE Inspector SHALL never display "Meets the checked requirements" while Requirement 3 criteria 3 or 4 apply.

### Requirement 4: Editor visible next to the model

**User Story:** As a user, I want the edit controls right next to the 3D view, so that I can watch the model while I move the slider and apply or discard without scrolling.

#### Acceptance Criteria

1. Superseded by 16.1 and 16.2. WHEN the user starts Edit mode, THE Inspector SHALL show the Editor_Panel immediately next to the Viewer (beside it on wide layouts), outside the scrolling Reduce file size strip.
2. Superseded by 16.3 and 16.4. WHILE an Edit_Session is open at a viewport of 1280 x 720 px or larger, THE Inspector SHALL keep the Viewer canvas at least 480 px wide and 320 px high, and the slider, the Apply button and the Discard button fully inside the visible window without page or panel scrolling.
3. WHILE an Edit_Session is open, THE Inspector SHALL keep the Apply and Discard buttons reachable without scrolling the page, at every viewport width.
4. WHEN the Edit_Session ends by Apply or Discard, THE Inspector SHALL remove the Editor_Panel and return focus to the control that started Edit mode.
5. WHILE an Edit_Session is open, THE Inspector SHALL keep the label "Edit preview, not verified" visible on the Viewer.
6. THE Editor_Panel SHALL keep the keyboard behaviour of the existing panel: native range input, radio targets, Apply and Discard as buttons, readout as a polite live region.
7. WHILE an Edit_Session is open, THE Inspector SHALL keep Download disabled with the existing reason, as `EDIT_DOWNLOAD_WHY` does today.

### Requirement 5: Editing that follows the view mode

**User Story:** As a user, I want the editor to offer what makes sense for the view I am in, with buttons that say what they do, so that I do not look for repairs that do not exist.

#### Acceptance Criteria

1. WHILE the view mode is Wireframe, THE Editor_Panel SHALL offer Geometry_Edit (triangle level of detail) for the Edit_Target.
2. WHILE the view mode is UV checker, THE Editor_Panel SHALL offer UV_Edit for the Edit_Target.
3. WHILE the view mode is Material, THE Viewer SHALL show the model with its real textures, and THE Editor_Panel SHALL offer a control that opens the UV mapping controls for the Edit_Target.
4. WHILE the view mode is Normals, THE Inspector SHALL offer inspection only, SHALL show no repair or edit button, and SHALL say in one sentence that no normal repair exists in this version.
5. THE Inspector SHALL label every editing button with the operation it performs, using these names: "Reduce triangles" (Geometry_Edit), "Adjust UV mapping" (UV_Edit), "Set pivot" (Requirement 8), "Move object" (Requirement 8), "Apply", "Discard"; THE Inspector SHALL NOT use the generic label "Edit detail".
6. WHEN the user switches the view mode during an Edit_Session, THE Inspector SHALL keep the unapplied changes of the session, show the controls of the new mode, and show how many parts have unapplied changes.
7. WHEN the user presses Apply, THE Inspector SHALL apply every unapplied change of the session (geometry, UV and pivot) in one verified run.
8. WHILE the view mode is UV checker, THE Viewer SHALL show the checker pattern through the edited UV set, so that a UV_Edit changes the pattern.

### Requirement 6: Selection sets the target; live, safe preview

**User Story:** As a user, I want the editor to follow what I select and to update while I drag the slider, so that I see the effect at once and never see it on the wrong object.

#### Acceptance Criteria

1. WHEN the user selects an object that maps to an editable part, THE Inspector SHALL set the Edit_Target to that object without a further click on a radio button.
2. WHILE nothing is selected, THE Inspector SHALL set the Edit_Target to the whole model and SHALL say so in the Editor_Panel.
3. IF the selected object cannot be edited, THEN THE Inspector SHALL set the Edit_Target to the whole model only when the user confirms, and otherwise SHALL keep the previous target and show the reason.
4. WHEN the selection changes during an Edit_Session, THE Inspector SHALL show the new Edit_Target name in the Editor_Panel and keep the unapplied changes of other objects.
5. WHILE the user moves the slider, THE Inspector SHALL update the Working_Preview at least once every 250 ms during continuous movement and once more when the movement stops (a throttle instead of the current 150 ms wait after the last input).
6. WHILE a preview calculation is running, THE Inspector SHALL keep the browser responsive: no single main-thread task of the preview path SHALL last longer than 50 ms, and calculations SHALL run in the worker.
7. WHEN a preview request is sent, THE Inspector SHALL record the Edit_Target and an Edit_Session identifier with it.
8. IF a preview result arrives whose Edit_Target, Edit_Session identifier or request number is not the current one, THEN THE Inspector SHALL discard the result without changing any object.
9. IF the worker reports an error for a request, THEN THE Inspector SHALL keep the last good preview and show the error in the Editor_Panel.

### Requirement 7: UV mapping for tiled textures

**User Story:** As a freelancer, I want to set repeat, rotation and offset of a tiled texture and to give one repeat a real size, so that wood or fabric looks right without opening a modelling tool.

#### Acceptance Criteria

1. THE Editor_Panel SHALL offer, for the UV set of the Edit_Target, scale (repeat) in U and in V, rotation in degrees, and offset in U and in V.
2. THE Editor_Panel SHALL offer a "Lock proportions" control, on by default, that keeps the U and V scale in the same ratio while one is changed.
3. THE Editor_Panel SHALL show the current Texel_Density of the Edit_Target and the Repeat_Size in metres in U and V, computed from the Shown_Version, and SHALL update both while the values change.
4. WHEN the user enters a Repeat_Size in metres, THE Inspector SHALL compute the UV scale that gives that size on the Edit_Target and SHALL show the resulting Texel_Density.
5. THE Inspector SHALL write a UV_Transform into the TEXCOORD data of the affected UV set (baked into the vertex data) and SHALL NOT add `KHR_texture_transform` to any material.
6. THE Inspector SHALL apply a UV_Edit to the UV set used by the Edit_Target's material, and WHEN a material has several texture slots (base colour, normal, metallic-roughness, occlusion, emissive) THE Inspector SHALL keep every slot of that material on the edited UV set, so that all maps stay aligned.
7. IF a texture slot of the affected material uses a different UV set than the edited one, THEN THE Inspector SHALL block the UV_Edit and SHALL name the slots and sets in the reason (the design decides whether a later version unifies them).
8. IF the UV accessor of the Edit_Target is shared with another mesh or primitive, THEN THE Inspector SHALL give the Edit_Target its own copy of the accessor (split, as the design decides) and SHALL state that this was done, so that the other objects keep their mapping.
9. IF a texture slot of the affected material already has a `KHR_texture_transform`, THEN THE Inspector SHALL show its effective values in the Repeat_Size and Texel_Density and SHALL block the UV_Edit with that reason (block, as the design decides; the transform is never combined with the baked change).
10. WHEN a UV set looks like Baked_Mapping (all UVs inside 0-1 and non-overlapping, or a second UV set used for occlusion or lightmap, or packed islands), THE Inspector SHALL flag the set as baked or atlas and SHALL disable UV_Edit for it until the user selects "Edit anyway"; Requirement 7.11 takes precedence, so a set with any UV outside 0-1 is never flagged.
11. WHEN a UV set has UVs outside 0-1, THE Inspector SHALL treat it as tiled and keep UV_Edit enabled.
12. THE Inspector SHALL change no UV set automatically: no UV_Edit SHALL happen without the user entering a value and pressing Apply.
13. WHEN the user presses Apply, THE Inspector SHALL write the edited UVs into the Verified_Copy, THE Export_Gate SHALL verify that the exported UVs match the expected values within a float tolerance, and THE downloaded GLB SHALL contain the edited TEXCOORD data.
14. WHEN the Verified_Copy is downloaded and opened again, THE Inspector SHALL show the edited mapping and the new Texel_Density.
15. IF the edit makes a UV value non-finite, THEN THE Inspector SHALL refuse the value and keep the previous mapping.
16. THE Inspector SHALL show the rotation and scale in a form where reset returns the Edit_Target to the mapping it had when the Edit_Session started.
17. IF the TEXCOORD accessor of the Edit_Target is quantized (normalized integer component type), compressed with Draco or Meshopt, or sparse, THEN THE Inspector SHALL refuse the UV_Edit with a reason that names the accessor kind, because UV_Edit works on plain float TEXCOORD data only.
18. THE Inspector SHALL run the UV_Edit step before the compression step of a run, so that only the compression chosen for the copy applies to the written UVs; a compressed input file is decoded to plain data when it is opened and does not by itself block UV_Edit.

### Requirement 8: Anchoring and position as separate, opt-in controls

**User Story:** As a user, I want to choose which point of the model sits at the file origin, and to move the model further only when I decide to, so that AR viewers place it on the floor, on a wall or hanging from the ceiling as I intend, and a mirror or ceiling lamp is never pushed onto the floor.

#### Acceptance Criteria

1. THE Editor_Panel SHALL offer a "Set pivot" control with the Pivot_Anchor options Keep original (default), Floor, Wall, Ceiling and Custom, and SHALL explain in one sentence that a GLB has no pivot separate from its position, so that the chosen point of the model is placed at the file origin, where AR viewers anchor the model.
2. WHEN the user selects Floor, THE Inspector SHALL place the bottom centre of the model's measured world bounding box (centre of X and Z, minimum Y) at the file origin, so that the model stands on the floor in AR.
3. WHEN the user selects Wall, THE Inspector SHALL place the centre of the back face of the measured world bounding box (centre of X and Y, minimum Z) at the file origin, with the model facing +Z, so that the model hangs on a wall in AR.
4. WHEN the user selects Ceiling, THE Inspector SHALL place the top centre of the measured world bounding box (centre of X and Z, maximum Y) at the file origin, so that the model hangs down from the origin in AR.
5. WHEN the user selects Custom, THE Inspector SHALL show numeric X, Y and Z fields in metres relative to the minimum corner of the measured world bounding box and SHALL place that point at the file origin.
6. IF a Custom value or a "Move object" value is not a finite number, THEN THE Inspector SHALL refuse the value with a reason and keep the previous value.
7. THE Inspector SHALL change the anchoring only when the user chooses a Pivot_Anchor other than Keep original and presses Apply.
8. THE Inspector SHALL provide "Move object" as a control separate from "Set pivot", with its own X, Y and Z fields in metres, that adds an extra offset after the anchoring, and THE Inspector SHALL allow "Move object" to be used alone together with Keep original.
9. WHEN the user chooses a Pivot_Anchor or enters a "Move object" value, THE Inspector SHALL show the model in the Working_Preview at its new position relative to the origin and the grid before Apply, and SHALL show the resulting position change in metres.
10. THE Inspector SHALL change the anchoring or position in Create optimized copy, cleanup, texture resizing, re-encoding, simplification or compression only when the user selected a Pivot_Anchor, "Move object" or "Fix units" for that run.
11. THE Inspector SHALL NOT preselect Floor or any other Pivot_Anchor, and SHALL keep Keep original as the default.
12. WHERE the destination requires floor placement and the model does not meet that rule, THE Inspector SHALL suggest Floor as an option and SHALL NOT apply Floor automatically.
13. THE Inspector SHALL NOT show a floor suggestion or the Advanced line "This model is not on the floor" for a model that the destination does not require to rest on the floor, including a mirror or a ceiling lamp.
14. THE Inspector SHALL replace the "Place on floor and centre" control (`#opt-place-floor`) with the Floor anchor and SHALL keep the "Fix units" control unchanged; WHEN "Fix units" and a Pivot_Anchor are both chosen, THE Inspector SHALL apply "Fix units" first, then the anchoring, then "Move object", and the result SHALL be computed from the world bounds after "Fix units".
15. THE Inspector SHALL write the anchoring and the "Move object" offset only into the transforms of the root nodes of the default scene, and SHALL leave node names, hierarchy, geometry and materials unchanged.
16. IF an animation channel targets a root node of the default scene, or a skin has joints outside the moved root nodes, THEN THE Inspector SHALL disable "Set pivot" and "Move object" with the reason that `placementRefusal` gives today.
17. IF the world bounds of the model are approximate or missing, THEN THE Inspector SHALL disable Floor, Wall, Ceiling, Custom and "Move object" with a reason, as `placementFor` does today.
18. WHEN the user presses Apply and then Create optimized copy, THE Inspector SHALL write the anchoring and the "Move object" offset into the Verified_Copy and record them in the Expected_Change_Manifest.
19. WHEN the Verified_Copy has been created, THE Export_Gate SHALL measure the world bounds of the copy and SHALL block the download unless the chosen anchor point lies at the origin plus the "Move object" offset, within 1 cm.
### Requirement 9: Data that matches the shown version and the selection

**User Story:** As a user, I want every number on the screen to say which version and which object it describes, so that I do not compare figures from different models.

#### Acceptance Criteria

1. THE Inspector SHALL show a label in the inspector that names the Shown_Version: "Original", "Work-in-progress preview" or "Verified copy".
2. WHILE the Shown_Version is the Working_Preview, THE Inspector SHALL compute and show the inspector tabs, the object list, the summary and the Verdict from the Working_Preview and SHALL NOT describe the original under the preview's label.
3. WHEN the Shown_Version changes (Original, Working_Preview, Verified_Copy), THE Inspector SHALL update triangles, materials, textures, issues, dimensions and the Verdict within 1 s for a model of at most 200,000 triangles.
4. WHEN the user selects an object, THE Inspector SHALL show Object_Info for the selected object: triangles, materials, textures, UV sets, dimensions and the issues that target it.
5. THE Inspector SHALL label Whole_File_Totals separately from Object_Info, and SHALL keep showing Whole_File_Totals while an object is selected.
6. WHEN the selection is cleared, THE Inspector SHALL show Whole_File_Totals only.
7. IF the Working_Preview cannot be measured, THEN THE Inspector SHALL show "not measured for the preview" instead of the numbers of another version.
8. WHEN a preview, Apply or Discard changes the Shown_Version, THE Inspector SHALL update the Object_Info of the current selection to the new version, or say that the object is not in that version.

### Requirement 10: Responsive layout and real verification

**User Story:** As a user on a phone or tablet, I want tabs instead of cramped columns, and as the owner I want proof from the running app, so that the fixes are real.

#### Acceptance Criteria

1. WHILE the viewport is in the Narrow_Layout, THE Inspector SHALL show the sections as tabs or panels (Objects, Viewer, Findings, and the Editor_Panel and Reduce file size actions) and SHALL NOT show three columns at the same time. (The dock placement of the Editor_Panel is superseded by 16.7; the rest stays.)
2. Superseded by 16.7 and 16.8. WHILE the viewport is in the Narrow_Layout and an Edit_Session is open, THE Inspector SHALL keep the Viewer, the slider and the Apply and Discard buttons reachable within one tab without scrolling the page.
3. WHILE the viewport is wider than the Narrow_Layout, THE Inspector SHALL keep a Viewer at least 480 px wide.
4. THE Inspector SHALL show no overlapping controls, labels or overlays at viewport widths of 390, 768, 1024 and 1280 px, including the menus of Requirement 1, the viewport actions, the axis gizmo and the selection label.
5. THE layout checks in `src/layoutCss.test.ts` SHALL be updated to the new breakpoints and areas, so that they describe the real layout.
6. THE implementation SHALL be verified by starting the app and driving it in a real browser at widths 390, 768, 1024 and 1280 px, covering: the menus, the lowest-resolution control in Advanced, the Verdict in each of its three states, Edit mode with the slider and live preview, selection-driven targets, a UV edit, a pivot change, Apply, Discard, download of the copy and opening the downloaded copy again.
7. THE verification report SHALL state for each check how it was done (screenshot or interaction in the running app, or automated test only) and SHALL NOT claim visual verification from automated tests alone.
8. WHERE a check cannot be done (for example real GPU rendering or a device that is not available), THE verification report SHALL list it as blocked with the reason.
9. THE final report SHALL be concise and have three parts: fixed, verified, blocked.
10. THE work SHALL NOT push to any remote and SHALL NOT deploy.

### Requirement 11: Unchanged guarantees

**User Story:** As a user, I want the safety of earlier versions to stay as it is, so that the new editing cannot damage my file or leak it.

#### Acceptance Criteria

1. THE Inspector SHALL keep the original file bytes unchanged: every edit SHALL work on a copy and the original SHALL stay available.
2. THE Export_Gate SHALL keep blocking a download when verification, validator comparison or the semantic comparison fails, and SHALL apply to copies that contain UV or pivot changes.
3. THE Expected_Change_Manifest SHALL list each UV_Edit (primitive, UV set, expected values and float tolerance) and each anchoring or "Move object" change (root nodes, expected transform), and THE semantic comparison SHALL block the copy when it finds any UV, transform or other change that is not listed.
4. THE Inspector SHALL process every file locally in the browser tab and SHALL send no model data over the network; the Content-Security-Policy, the network-locked workers and the same-origin Draco read SHALL stay as they are.
5. THE Inspector SHALL keep the existing hard limits (edit-mode triangle limit, decompress deadline, run deadline and memory budget) for the new UV and pivot operations.
6. THE Inspector SHALL keep the existing unit and property tests passing and add tests for each new rule; `tsc --noEmit` and `npm run build` SHALL succeed.

## Correction round 2 (0.6.2)

This round continues the same milestone. It corrects the editing flow after the owner's second review. It adds no new milestone and no new feature beyond what Requirements 12 to 17 name. Requirements 1 to 11 stay as written, except where a criterion above is marked "Superseded by".

What the code does today (read on 2026-11-30) and what changes:

- **Editor source.** `createEditMode.enter()` in src/ui/editDetail.ts reads `controller.getState().buffer` (the Original's plain bytes) and calls `attachOptimized(s.buffer, "... (edit preview)")`. It parses the Original again, whatever version is shown. If an optimized copy exists, it is kept only as `previous`, for Discard. The optimized-copy edits (resize, simplify, UV, placement) are therefore not in the preview. `uvCache` and `prepared` in src/optimizeWiring.ts are also keyed on `s.buffer`, so UV facts, texture rows and the estimate describe the Original.
- **Apply.** `commit(ratios, uv, pivot)` hands the merged ratios, UV edits and anchor to `session.start` with `bytes: s.buffer` (Original). The earlier Apply values are kept as absolute values from the Original (`deps.applied()`, `options.uv`) and sent again on the next run. editDetail.ts refuses a part that has both a UV edit and a triangle share below 100 % (`UV_WITH_REDUCE`: "apply UV first, create the copy, then reduce in a second run").
- **Verification.** In src/optimize/semantics.ts the check named `geometry` skips the edited `TEXCOORD_n` and a separate `uv` check compares it. For a simplified primitive the vertices are re-indexed, so the per-vertex UV comparison cannot be done, and the UV transform is left out of the simplified-geometry comparison. That is why the combination is refused. src/optimize/transform/index.ts runs: resize images, simplify, UV edit, cleanup (dedup, prune), placement, compression.
- **Layout.** `#editor-dock` sits inside `.viewer-pane` (src/style.css, "editor dock"). On 1025 px or wider it takes the findings column's place (below 1405 px) or becomes a fourth column (1405 px or wider). At 1024 px or narrower it is a bottom panel that hides the summary and, on short windows, the strip. The inspector tabs in src/ui/inspectorView.ts are Issues, Materials, Textures.
- **Versions.** The controller keeps one Original (`state`) and one `optimized` slot. The strip button is always `CREATE_LABEL` ("Create optimized copy") and always starts from `s.buffer`.

### Glossary additions

- **Shown_Source**: the bytes of the Shown_Version: the Original's plain bytes when the Original is shown, the bytes of the Optimized_Copy when the copy is shown.
- **Optimized_Copy**: the one verified copy the Inspector keeps. It is the Verified_Copy of Requirement 7. There is never more than one.
- **Copy_Record**: the list of operations the Optimized_Copy already contains (texture size, triangle share per part, UV mapping per part, anchoring and move, compression), stored with the copy.
- **Run_Baseline**: the bytes the semantic comparison and the Export_Gate compare a run's output against: the Shown_Source of that run.
- **Texture_Match**: the "Auto-match texture scale" action of Requirement 14.
- **Tangent_Frame**: the TANGENT attribute of a primitive, or, when absent, the frame a viewer derives from the UV derivatives.

### Requirement 12: The editor starts from the shown version

**User Story:** As a user, I want the editor to start from the version I am looking at, so that opening it never throws my earlier result away.

#### Acceptance Criteria

1. WHEN the user opens the editor while the Original is shown, THE Inspector SHALL create the Working_Preview automatically from the Original's plain bytes.
2. WHEN the user opens the editor while the Optimized_Copy is shown, THE Inspector SHALL create the Working_Preview from the bytes of the Optimized_Copy.
3. WHEN the Working_Preview is created, THE Inspector SHALL keep the geometry, UV mapping and positioning of the Shown_Source unchanged.
4. WHEN the editor opens, THE Inspector SHALL show the Shown_Source's current values in every control: triangle share 100 %, UV mapping at identity relative to the shown UVs, pivot Keep original, move 0.
5. WHEN the editor opens, THE Inspector SHALL compute the UV facts, texture rows, Texel_Density and world bounds from the Shown_Source and not from the Original.
6. WHEN the user presses Discard, THE Inspector SHALL show the version that was shown before the editor opened and SHALL keep the Optimized_Copy byte-identical to its state before the session.
7. WHEN the user presses Discard, THE Inspector SHALL restore the camera, selection and view mode that were set before the editor opened.
8. IF the Working_Preview cannot be created, THEN THE Inspector SHALL keep showing the previous version and SHALL show the reason in the editor.

### Requirement 13: Apply produces, verifies and shows the copy

**User Story:** As a user, I want Apply to give me a verified copy with every edit I made, including UV with simplification, so that I never have to run the editor twice.

#### Acceptance Criteria

1. WHEN the user presses Apply, THE Inspector SHALL start the run from the Shown_Source and SHALL use the Shown_Source as the Run_Baseline.
2. WHEN the user presses Apply, THE Inspector SHALL send only the changes made in the session, expressed relative to the Shown_Source, and SHALL NOT send values that the Shown_Source already contains.
3. WHEN a part has a UV edit and a triangle share below 100 % in the same run, THE Inspector SHALL run both and SHALL NOT show the message `UV_WITH_REDUCE`.
4. WHEN a run contains a UV edit and a simplification on the same primitive, THE Expected_Change_Manifest SHALL list both, and THE semantic comparison SHALL compare each simplified vertex's UV with the Run_Baseline UV mapped through the listed UV matrix, at the tolerance that the simplified-geometry comparison already uses for vertices and UVs.
5. IF the comparison finds a UV, vertex or other difference outside the Expected_Change_Manifest, THEN THE Export_Gate SHALL block the download and THE Inspector SHALL keep the previous Optimized_Copy.
6. THE Inspector SHALL keep every tolerance and every check of the semantic comparison at its current value and SHALL NOT remove a check to make a combination pass.
7. WHEN a run order is needed, THE transform SHALL run: resize images, simplify, UV edit, cleanup, placement, compression, and THE Expected_Change_Manifest SHALL describe the UV edit in the coordinates of the simplified primitive.
8. WHEN the run is verified successfully, THE Inspector SHALL attach the Optimized_Copy, SHALL show it in the Viewer and SHALL NOT leave the Working_Preview on screen.
9. WHEN the Optimized_Copy is downloaded and opened again, THE Inspector SHALL show the same UV mapping, triangle count and position as the copy shown before the download.
10. THE Inspector SHALL no longer recommend "apply UV first, create the copy, then reduce in a second run" in any message, help text or document.
11. THE Inspector SHALL have a reproduced failing test, and then a passing test, for each of these four flows: (a) UV edit starting from the Original; (b) create an optimized copy, then a UV edit on one part, then Apply; (c) UV edit together with the automatic simplification set in Budgets; (d) a UV edit applied in one run, then a simplification in a later run.
12. THE implementation SHALL check the causes named by the owner (the preview built from `s.buffer` in editDetail.ts; the UV transform left out of the simplified-geometry comparison and the explicit refusal in semantics.ts and editDetail.ts) and SHALL report for each one whether it was a cause.
13. THE verification of this round SHALL drive every flow of Requirements 12 to 17, including download and reopening, in a real browser at 390 px (mobile) and 1280 px (desktop) widths, using the owner's reproduction file `loria-gas.glb` (9,809,072 bytes, SHA-256 starting 51F6961C410F) read from its original location and NOT copied into the repository.
14. THE final report SHALL list the defects fixed, what was actually tested and how (browser interaction, or automated test only), and what remains unreproduced.
15. THE implementation SHALL run the targeted tests while the work is in progress, and the full test suite, `tsc --noEmit` and `npm run build` once on the final code.
16. THE documentation SHALL be updated once, at the end of the round, with one CHANGELOG entry for 0.6.2, and SHALL NOT be rewritten for each subtask.

### Requirement 14: Auto-match texture scale for tiled materials

**User Story:** As a freelancer, I want one click that gives all tiled textures the same real-world scale, so that wood grain does not look larger on one part than on another.

#### Acceptance Criteria

1. THE Editor_Panel SHALL offer an "Auto-match texture scale" action in the UV section.
2. WHEN the user presses "Auto-match texture scale", THE Inspector SHALL compute, for each tiled part, the Texel_Density from the real decoded size of its base-colour texture, the UV extent of its primitives and the world dimensions of its surface (node scales included).
3. WHEN the user presses "Auto-match texture scale", THE Inspector SHALL compute for each tiled part the UV scale in U and in V that makes its Texel_Density equal to the reference density.
4. THE Inspector SHALL show the reference density, the part it came from, the target Repeat_Size and the resulting scale for each changed part before Apply.
5. WHEN the user presses "Auto-match texture scale", THE Inspector SHALL show the result in the Working_Preview with that one click, and THE Inspector SHALL save the result into the Optimized_Copy only when the user presses Apply.
6. WHEN a surface of 2 m by 1 m has UVs from 0 to 1 in both directions, THE Inspector SHALL report a Repeat_Size of 2 m by 1 m for it.
7. THE Inspector SHALL pass an automated test for the criterion 14.6 before the Texture_Match code is written on top of the calculation.
8. WHERE a material has a Baked_Mapping, THE Inspector SHALL leave it unchanged in Texture_Match and SHALL list it as skipped with the reason.
9. THE Inspector SHALL NOT change any baked or atlas material unless the user selects "Edit anyway" for that material (Requirement 7.10).
10. THE Inspector SHALL keep the manual scale, rotation, offset, "Lock proportions" and Repeat_Size controls, and SHALL place them under an "Advanced" fold inside the UV section.
11. WHERE a part has no base-colour texture, a texture that cannot be decoded for its size, or a material that Requirement 7 blocks, THE Inspector SHALL skip that part in Texture_Match and SHALL list the reason.
12. WHEN the user changes a value in Advanced after Texture_Match, THE Inspector SHALL keep the changed value and SHALL update the readouts.

### Requirement 15: Preview and export look the same, including normal maps

**User Story:** As a user, I want a normal-mapped material to shade the same in the preview and in the downloaded file, so that a rotated texture does not light wrongly in AR.

#### Acceptance Criteria

1. WHEN a UV edit rotates or scales the UVs of a primitive that has a TANGENT attribute, THE Inspector SHALL write TANGENT values that match the new direction of increasing U on the surface, including the sign in the w component when the UV mapping is mirrored.
2. WHEN a UV edit does not change the direction of increasing U (a pure offset or a uniform positive scale), THE Inspector SHALL keep the TANGENT attribute byte-identical.
3. WHEN a primitive has a material with a normal map and no TANGENT attribute, THE Inspector SHALL NOT add a TANGENT attribute and SHALL show in the Working_Preview the shading a viewer derives from the new UVs.
4. THE Expected_Change_Manifest SHALL list each TANGENT rewrite with its primitive and expected values, and THE semantic comparison SHALL block the copy when it finds a TANGENT change that is not listed.
5. THE Inspector SHALL apply the same TANGENT rule in the Working_Preview and in the exported file, so that the two use the same Tangent_Frame.
6. WHEN the Optimized_Copy is downloaded and opened, THE Inspector SHALL render a normal-mapped test model with a mean difference of at most 2 out of 255 per colour channel from the Working_Preview, using the same camera, light and size.
7. IF a TANGENT accessor is quantized, compressed or sparse, THEN THE Inspector SHALL refuse the UV edit of that primitive with the reason, as Requirement 7.17 does for TEXCOORD.
8. THE Inspector SHALL have a test with a rotated UV set and a normal-mapped material for the cases "TANGENT present" and "TANGENT absent".

### Requirement 16: Editor as a tab in the right-hand panel

**User Story:** As a user, I want the editor in the panel on the right, next to Issues, Materials and Textures, so that the viewer and the page stay the same size.

#### Acceptance Criteria

1. WHEN the user opens the editor, THE Inspector SHALL show an "Edit" tab in the inspector tab list, next to Issues, Materials and Textures, and select it.
2. THE Inspector SHALL NOT render `#editor-dock` or any other additional column or panel next to the Viewer.
3. WHILE an Edit_Session is open, THE Inspector SHALL keep the Viewer at the size it has with the editor closed, and SHALL keep the optimization strip visible.
4. WHILE an Edit_Session is open, THE Inspector SHALL keep the page height unchanged: the page SHALL NOT grow and the summary, strip and workspace SHALL NOT move.
5. WHILE the Edit tab is selected, THE Inspector SHALL scroll the controls inside the tab panel and SHALL keep the Apply and Discard buttons visible at the bottom of the panel.
6. WHEN the Edit_Session ends by Apply or Discard, THE Inspector SHALL remove the Edit tab, select the tab that was selected before the editor opened, and return focus to the control that started Edit mode.
7. WHILE the viewport is in the Narrow_Layout, THE Inspector SHALL show the editor as one of the existing tabs or panels of that layout and SHALL NOT add a column.
8. WHILE the viewport is in the Narrow_Layout and an Edit_Session is open, THE Inspector SHALL keep the Apply and Discard buttons visible in the editor panel and SHALL keep the Viewer one tab away without losing the session.
9. THE Edit tab SHALL follow the tab keyboard behaviour of the existing tabs (arrow keys, Home, End) and keep the role and `aria-selected` attributes.
10. THE Inspector SHALL update `src/layoutCss.test.ts` and the dock rules in `src/style.css` to describe this layout, and SHALL remove the rules for the dock, including the 1405 px four-column rule.

### Requirement 17: One Original, one copy, and a clear version rule

**User Story:** As a user, I want one untouched Original and one optimized copy that I can keep improving, so that I always know what a button will start from and what it will replace.

#### Acceptance Criteria

1. THE Inspector SHALL keep exactly one Original, never modified, and at most one Optimized_Copy.
2. WHILE the Original is shown, THE Inspector SHALL label the optimization button "Create optimized copy".
3. WHEN the user presses "Create optimized copy", THE Inspector SHALL start from the Original with the current Budgets settings and the options currently set, and SHALL NOT include any operation that only the Optimized_Copy contains.
4. WHEN the Original is shown and an Optimized_Copy exists, THE Inspector SHALL show next to the button the sentence "Replaces the current optimized copy."
5. WHILE the Optimized_Copy is shown, THE Inspector SHALL label the optimization button "Optimize".
6. WHEN the user presses "Optimize", THE Inspector SHALL start from the bytes of the Optimized_Copy with the current Budgets settings and keep the edits already in it, and SHALL update the same Optimized_Copy.
7. WHEN the user presses Apply in the editor, THE Inspector SHALL start from the Shown_Source and update the single Optimized_Copy, whichever of UV, geometry or pivot edit was made.
8. THE Inspector SHALL treat the Working_Preview as temporary and SHALL NOT keep it as an additional version.
9. WHEN a run is verified successfully, THE Inspector SHALL replace the Optimized_Copy with the result, show the new copy, and update the statistics, the Verdict and the download to it in the same step.
10. IF a run fails, verification fails, or the user presses Discard, THEN THE Inspector SHALL keep the last valid Optimized_Copy unchanged and SHALL keep showing the version that was shown before.
11. WHEN a run starts from the Optimized_Copy, THE Inspector SHALL use the Copy_Record to skip operations the copy already contains: a texture already at or below the size limit SHALL NOT be resized again, a part already at the triangle target SHALL NOT be simplified again, UV mapping edits SHALL be applied only as the change relative to the shown UVs, and a placement SHALL be computed from the current world bounds so that an already placed model moves by 0 m.
12. THE Inspector SHALL store the Copy_Record with the Optimized_Copy, and SHALL clear it when the Optimized_Copy is cleared or replaced.
13. THE Inspector SHALL have an automated test for this order: Original, create copy, edit and Apply, "Optimize", back to Original, create the copy again; the test SHALL assert that the second "Create" contains none of the edits made on the first copy, and that "Optimize" does not apply any operation twice.
14. THE Inspector SHALL repeat the order of 17.13 in the real browser, on the owner's reproduction file, and SHALL report the result.
15. THE Inspector SHALL keep the Export_Gate rules for the Optimized_Copy unchanged (Requirement 11.2), with the Run_Baseline defined in this round.
