# Requirements Document

## Introduction

GLB Inspector (v0.3.0, Vite + TypeScript + Three.js) is a local, offline inspector for GLB files. This feature finishes the user interface to match the reference design. It is delivered in five sequential steps: a storage seam for settings, an automatic optimize strip, compact issue cards, viewer and status chip refinements, and a final visual pass with verification scripts, documentation and a version bump.

Existing safety gates remain in force: preflight limits, the `semantics.ts` preservation checks, the validator occurrence gate, the session `exportAllowed` flag and the comparison worker. The 563 existing unit tests keep passing, and only tests that assert changed UI are updated. No network access and no publishing are introduced.

## Glossary

- **Inspector**: The GLB Inspector web application.
- **Settings_Repository**: The interface through which the Inspector reads and writes persisted user settings. Its operations may return promises.
- **Local_Adapter**: The Settings_Repository implementation backed by `localStorage`.
- **Memory_Adapter**: The Settings_Repository implementation that keeps settings in memory, used by tests.
- **Settings_Module**: The module `src/settings.ts`.
- **Optimize_Strip**: The compact bottom panel titled "Optimize a copy".
- **Cleanup_Dropdown**: The Optimize_Strip dropdown with the options "Remove unused data", "Remove unused + share duplicates" and "None".
- **Resize_Dropdown**: The Optimize_Strip dropdown with the options "Keep original", "Max 4096", "Max 2048", "Max 1024" and "Max 512".
- **Estimate**: A predicted Optimized value computed without running the real transform.
- **Measured_Value**: A value computed from a transformed copy that has passed verification.
- **Verified_Copy**: An optimized copy produced by the real transform that passed all existing verification gates.
- **Stale_Copy**: A Verified_Copy whose Optimize_Strip dropdown settings differ from the settings used to produce the copy.
- **Comparison_Table**: The Optimize_Strip table with rows Triangles, Textures, Total texture size and GLB file size.
- **View_Toggle**: The segmented control with the options "Original" and "Optimized".
- **Advanced_Disclosure**: The collapsed section of the Optimize_Strip that holds detailed cleanup checkboxes, per-texture resize choices and Discard copy.
- **Issue_Card**: The card that presents one finding in the Findings panel.
- **Texture_Budget_Finding**: A finding that reports a texture exceeding a configured budget.
- **Normal_Finding**: A finding about triangle winding or vertex normals.
- **Status_Chips**: The five status chips shown in the Inspector header area.
- **Viewer**: The 3D viewport.
- **Selection_Outline**: The outline drawn around the selected part in the Viewer.
- **Height_Label**: The single label that shows model height in the Viewer.
- **Dimensions_Toggle**: The existing Bounds/dimensions toggle.
- **Axis_Gizmo**: The XYZ orientation indicator in the Viewer.
- **Verification_Scripts**: `scripts/verify-browser.mjs`, `scripts/verify-optimize.mjs` and `scripts/verify-e2e.mjs`.
- **Viewport_1024x600**: A browser viewport of 1024 by 600 pixels.

## Requirements

### Requirement 1: Settings storage seam

**User Story:** As a maintainer, I want settings persistence behind an injectable repository, so that storage can be swapped or tested without touching UI code.

#### Acceptance Criteria

1. THE Settings_Repository SHALL define read and write operations whose return values may be promises.
2. THE Local_Adapter SHALL implement the Settings_Repository using `localStorage`.
3. THE Memory_Adapter SHALL implement the Settings_Repository without accessing `localStorage`.
4. THE Settings_Module SHALL obtain a Settings_Repository through injection.
5. THE Settings_Module SHALL contain no direct reference to `localStorage`.
6. WHEN no Settings_Repository is injected, THE Settings_Module SHALL use the Local_Adapter.
7. IF `localStorage` is blocked or absent, THEN THE Local_Adapter SHALL return default settings on read and discard writes without raising an error to the caller.
8. IF a stored settings value cannot be parsed, THEN THE Local_Adapter SHALL return default settings for that value.
9. THE Settings_Repository interface SHALL be implementable by an asynchronous storage backend without changes to the interface.

### Requirement 2: Automatic optimize strip

**User Story:** As a user, I want an optimize strip that shows estimates as soon as a model opens, so that I can see potential savings before running anything.

#### Acceptance Criteria

1. THE Optimize_Strip SHALL display the title "Optimize a copy", the Cleanup_Dropdown and the Resize_Dropdown.
2. THE Optimize_Strip SHALL provide an information tooltip for each of the Cleanup_Dropdown and the Resize_Dropdown.
3. WHEN a model finishes opening, THE Optimize_Strip SHALL display an Estimate for each Comparison_Table row.
4. WHILE the Optimized column holds Estimates, THE Optimize_Strip SHALL label the column "Optimized (preview)" and mark each value as an estimate.
5. THE Comparison_Table SHALL show the rows Triangles, Textures, Total texture size and GLB file size.
6. WHEN an Optimized value differs from the Original value, THE Comparison_Table SHALL show the signed percentage change.
7. WHEN an Optimized value equals the Original value, THE Comparison_Table SHALL show "(no change)".
8. WHEN the user changes the Cleanup_Dropdown or the Resize_Dropdown, THE Optimize_Strip SHALL recompute the Estimates.
9. THE Optimize_Strip SHALL offer only cleanup and texture resize operations that the Inspector already implements.
10. THE Optimize_Strip SHALL offer no geometry simplification option.

### Requirement 3: Verified optimization preview and download

**User Story:** As a user, I want to run a real, verified optimization, so that I can trust the numbers and the downloaded copy.

#### Acceptance Criteria

1. THE Optimize_Strip SHALL provide a "Preview optimization" button.
2. WHEN the user activates "Preview optimization", THE Inspector SHALL run the real transform and then all existing verification gates, including the `semantics.ts` preservation checks, the validator occurrence gate and the comparison worker.
3. WHEN the verification gates pass, THE Optimize_Strip SHALL replace the Estimates with Measured_Values.
4. WHEN the verification gates pass, THE Optimize_Strip SHALL display the status text "Copy ready — previewing optimized model".
5. WHEN the verification gates pass, THE Inspector SHALL enable the View_Toggle and select "Optimized".
6. WHEN the transform produces no change, THE Optimize_Strip SHALL display the status text "No changes made" together with the reasons.
7. IF a verification gate fails, THEN THE Optimize_Strip SHALL display the failure reason and keep the "Download copy" button disabled.
8. WHILE no Verified_Copy exists, THE View_Toggle SHALL be disabled and THE "Download copy" button SHALL be disabled.
9. WHILE a Verified_Copy exists, THE Optimize_Strip SHALL display an "Original preserved" badge.
10. WHEN the user activates the enabled "Download copy" button, THE Inspector SHALL start the download of the Verified_Copy and display the status text "Download started".
11. WHEN the user changes the Cleanup_Dropdown or the Resize_Dropdown while a Verified_Copy exists, THE Inspector SHALL mark the copy as a Stale_Copy, disable "Download copy" and require "Preview optimization" to run again.
12. IF the session `exportAllowed` flag is false, THEN THE Inspector SHALL keep the "Download copy" button disabled.
13. WHEN the user selects "Original" in the View_Toggle, THE Viewer SHALL display the original model.

### Requirement 4: Advanced disclosure

**User Story:** As a power user, I want detailed controls tucked into an advanced section, so that the main strip stays compact.

#### Acceptance Criteria

1. THE Optimize_Strip SHALL render the Advanced_Disclosure collapsed by default.
2. THE Advanced_Disclosure SHALL contain the existing detailed cleanup checkboxes, the per-texture resize choices and the Discard copy action.
3. WHEN the user activates Discard copy, THE Inspector SHALL remove the Verified_Copy, disable the View_Toggle and show the original model.
4. THE Advanced_Disclosure SHALL be operable with the keyboard through a focusable toggle control that exposes its expanded state.

### Requirement 5: Optimize strip footprint

**User Story:** As a user, I want the optimize strip to stay small, so that the viewer keeps its working area on small screens.

#### Acceptance Criteria

1. WHILE the viewport is Viewport_1024x600, THE Viewer SHALL have a height of at least 240 pixels.
2. THE Optimize_Strip SHALL occupy no more vertical space than the optimize panel in version 0.3.0 at Viewport_1024x600.
3. THE Inspector SHALL render without horizontal page overflow at viewport sizes 1440x900, 1024x600 and 390x844.

### Requirement 6: Compact issue cards

**User Story:** As a user, I want compact issue cards, so that I can scan findings quickly.

#### Acceptance Criteria

1. THE Issue_Card SHALL display a header with a severity badge and a short title.
2. THE Issue_Card SHALL display an Object row with the affected objects as chips.
3. THE Issue_Card SHALL display a Details row or an Explanation row limited to two lines of text.
4. THE Issue_Card SHALL hide the full evidence until the user activates a "Details" toggle.
5. WHEN the user activates the "Details" toggle, THE Issue_Card SHALL display the full evidence and expose the expanded state to assistive technology.
6. WHERE a finding has at least one target object, THE Issue_Card SHALL provide a "Locate object" action.
7. WHEN the user activates "Locate object", THE Viewer SHALL select and frame the target object.
8. WHERE a finding is a Texture_Budget_Finding, THE Issue_Card SHALL provide a "Resize options" action.
9. WHEN the user activates "Resize options", THE Inspector SHALL reveal the Optimize_Strip and move keyboard focus to the Resize_Dropdown.
10. WHERE a finding is a Normal_Finding, THE Issue_Card SHALL provide an "Inspect normals" action.
11. WHEN the user activates "Inspect normals", THE Inspector SHALL switch the Viewer to the Normals view and locate the target object.
12. THE Findings panel SHALL show passing checks in a collapsed group titled "Passed checks (N)", where N is the number of passed checks.

### Requirement 7: Viewer overlays and camera

**User Story:** As a user, I want clearer viewer overlays, so that I can read selection and dimensions at a glance.

#### Acceptance Criteria

1. THE Inspector SHALL display the five Status_Chips.
2. WHEN a part is selected, THE Viewer SHALL draw a purple Selection_Outline around that part.
3. WHEN a model is displayed, THE Viewer SHALL display one Height_Label together with the model bounding box.
4. WHEN the user enables the Dimensions_Toggle, THE Viewer SHALL additionally display width and depth labels.
5. THE Viewer SHALL display the Axis_Gizmo in the bottom-left corner.
6. WHEN the Viewer switches between the original model and the optimized copy, THE Viewer SHALL keep the camera position, target and zoom unchanged.
7. WHEN the optimized copy is first displayed, THE Viewer SHALL frame it with the same camera as the original model.
8. THE Viewer SHALL provide a "Frame model" control that frames the displayed model.

### Requirement 8: Visual pass

**User Story:** As a user, I want a polished, consistent look, so that the Inspector matches the reference design on all screen sizes.

#### Acceptance Criteria

1. THE Inspector SHALL render a dark header strip.
2. THE Inspector SHALL render panels as cards with softened corners and borders.
3. THE Inspector SHALL render the "Export report" and "Download copy" buttons as amber primary buttons.
4. THE Inspector SHALL keep the "Samples" button and the "Budgets" button.
5. THE Inspector SHALL meet the layout rules of Requirement 5 at viewport sizes 1440x900, 1024x600 and 390x844.

### Requirement 9: Safety, accessibility and tests

**User Story:** As a maintainer, I want safety, accessibility and tests preserved, so that the UI work does not weaken the product.

#### Acceptance Criteria

1. THE Inspector SHALL keep the preflight limits, the `semantics.ts` preservation checks, the validator occurrence gate, the session `exportAllowed` flag and the comparison worker unchanged in behavior.
2. THE Inspector SHALL make no network requests.
3. THE Inspector SHALL keep every interactive control operable with the keyboard and visibly focused.
4. WHEN a control is removed from the DOM or hidden after activation, THE Inspector SHALL move keyboard focus to a defined remaining control.
5. THE Inspector SHALL keep all 563 existing unit tests passing, with changes limited to tests that assert changed UI.
6. WHEN a step is completed, THE maintainer SHALL run the build, a browser test and create a checkpoint before starting the next step.

### Requirement 10: Verification scripts, documentation and release

**User Story:** As a maintainer, I want verification scripts and documentation updated, so that the release is reproducible.

#### Acceptance Criteria

1. THE Verification_Scripts SHALL exercise the new Optimize_Strip, Issue_Card and Viewer behavior described in Requirements 2 to 7.
2. WHEN the Verification_Scripts run against the built Inspector, THE Verification_Scripts SHALL complete without failures.
3. THE `README.md`, `docs/CHANGELOG.md` and `docs/KIRO_CONTRIBUTIONS.md` files SHALL describe the changes from Requirements 1 to 8.
4. THE `package.json` version SHALL be increased from 0.3.0.
5. WHEN the final step is completed, THE maintainer SHALL create a checkpoint snapshot of the repository.
