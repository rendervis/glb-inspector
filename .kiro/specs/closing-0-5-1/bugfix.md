# Bugfix Requirements Document

## Introduction

This is the 0.5.1 closing round from the owner's review of 19 November 2026. It adds no features. It fixes one rare compatibility defect (P3) and three small text defects.

The defect is in `src/optimize/transform/textureIdentity.ts`. To carry texture names and extras through a glTF-Transform rewrite, the engine writes a temporary key, `__glbInspectorMaterial`, into the extras of some materials and removes it after writing. The key is fixed. During restore, every output material that has this key is treated as one this run marked, including a material whose extras already had the key in the input file. That material then gets the extras of another material. Owner's repro with the real engine: material 1's extras `{ "__glbInspectorMaterial": 0, "sku": "original-1" }` become `{ "sku": "original-0" }`. The semantic comparison then reports `materials`, `variants` and `extras` as changed, and the export gate blocks the copy. No wrong file can be downloaded through the normal flow, but a legitimate optimization is refused.

The three text defects are in `src/optimize/reduce.ts` (`explainResult`, `planBudgetCandidates`):
- "What was done" talks about a copy even when no copy was written.
- A resize attempt is labelled "Cleanup + textures…" even when cleanup is off.
- Reasons that already end with a period get a second one ("nothing to do..").

Out of scope: new features, changes to the optimization engine beyond the marker, redesign, push, deploy and submission.

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN an input material's extras already contain the key `__glbInspectorMaterial` and texture identities are recorded for the file THEN the system treats that material as internally marked and replaces its extras with the extras of the material whose index the key's value names

1.2 WHEN an input material's extras contain the key `__glbInspectorMaterial` and that material was not marked by this run THEN the system removes or changes that key in the output, so the material's original metadata is not kept exactly

1.3 WHEN the original is kept and no copy was written (state `unchanged` with a budget) THEN "What was done" includes "The copy is not smaller than the original… serialization can even add a few bytes"

1.4 WHEN the budget mode runs with both cleanup switches off THEN the resize attempts are labelled "Cleanup + textures at most N px"

1.5 WHEN an attempt's reason already ends with a period THEN "What was done" shows it with a doubled period (for example "nothing to do..")

### Expected Behavior (Correct)

2.1 WHEN any input material's extras already contain the default marker key THEN the system SHALL use a temporary marker key that no input material's extras contain, so input metadata is never read as a marker

2.2 WHEN restoring after the write THEN the system SHALL remove the marker and restore extras only on materials this run marked, and SHALL keep every other material's extras exactly as in the input, including a key with the same name as the default marker

2.3 WHEN the owner's repro (fixture `buildOptimizeFixtureGlb`, texture 0 named `oak`, material 0 extras `{ "sku": "original-0" }`, material 1 extras `{ "__glbInspectorMaterial": 0, "sku": "original-1" }`) runs through the real engine with prune and dedup, and then through the semantic comparison THEN the copy SHALL keep both materials' extras exactly, the texture name `oak` SHALL survive, and `materials`, `variants` and `extras` SHALL be reported as preserved

2.4 WHEN no copy was written THEN "What was done" SHALL NOT include the sentence about the copy not being smaller; the explanation about the original is enough

2.5 WHEN cleanup is off in budget mode THEN resize attempts SHALL be labelled by the operations they really perform (textures only, no mention of cleanup), and WHEN cleanup is on the existing labels SHALL stay

2.6 WHEN an attempt's reason already ends with ".", "!" or "?" THEN "What was done" SHALL NOT add another period

### Unchanged Behavior (Regression Prevention)

3.1 WHEN a file has no material extras with the marker key THEN the system SHALL CONTINUE TO carry texture names and extras through the rewrite exactly as in 0.5.1, with byte-identical output for the existing fixtures and SheenChair

3.2 WHEN two different texture identities would merge into one output texture entry THEN the system SHALL CONTINUE TO fail with the existing message and write nothing

3.3 WHEN a copy fails the semantic comparison or any verification THEN the system SHALL CONTINUE TO block export (Download disabled, no Blob URL)

3.4 WHEN a copy was written and is not smaller than the original THEN "What was done" SHALL CONTINUE TO include the sentence about the copy not being smaller

3.5 WHEN cleanup is on THEN attempt labels SHALL CONTINUE TO read "Cleanup only (texture resolution kept)" and "Cleanup + textures at most N px"

3.6 WHEN the budget mode runs THEN the system SHALL CONTINUE TO make every candidate from the original, try at most three resize steps, stop at the first verified copy that meets the target, keep an original that already meets the target, skip the cleanup-only attempt when cleanup is off, and keep the single run deadline, memory limit and Cancel