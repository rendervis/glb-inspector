# Design: 0.5.1 closing fixes

## Overview

Two small changes. The texture-identity marker becomes collision-free and is restored only where this run put it. Three strings in "What was done" follow what really happened. Files without the marker key are written exactly as before, and the export gate is untouched.

## Glossary

- **Texture identity**: a glTF texture's own `name` and `extras`, which glTF-Transform 4.5.1 drops on every rewrite and the engine carries over.
- **Marker**: a temporary key written into a material's `extras` so the material can be found again in the written output. It is removed before the copy is returned.
- **Marked material**: a material this run wrote the marker on (only materials whose texture slots have a recorded identity).

## Bug Details

- `MARKER` is a fixed key, `__glbInspectorMaterial`.
- `restoreTextureIdentities` treats any output material whose extras contain that key as marked, and reads the key's value as the input index.
- A file may already contain that key. Then the unmarked material is matched to the wrong input material, and its extras are replaced by that material's extras (owner's repro: `{ "__glbInspectorMaterial": 0, "sku": "original-1" }` becomes `{ "sku": "original-0" }`).
- Texts: `explainResult` always adds "The copy is not smaller..." when `smaller` is false, also for the `unchanged` state where no copy exists; `planBudgetCandidates` always labels resize attempts "Cleanup + textures..."; attempt lines append "." after a reason that may already end with one.

## Expected Behavior

- The run's marker never matches anything in the input file, and only marked materials are restored. Every other material's extras are kept exactly.
- "What was done" mentions a copy only when one was written, labels attempts by the operations they perform, and never doubles a period.

## Hypothesized Root Cause

The marker was designed assuming no input uses the key, and restore trusts presence of the key instead of the set of materials the run marked. The texts were written for the main path (a copy written, cleanup on) and not revisited for the `unchanged` and cleanup-off paths added in 0.5.1.

## Correctness Properties

Property 1: For any input whose material extras contain any keys (including the default marker), the output material extras equal the input material extras for every material that survives the rewrite.

**Validates: Requirements 2.1, 2.2, 2.3**

Property 2: For any input without the default marker key, the output bytes are identical to the 0.5.1 output.

**Validates: Requirements 3.1, 3.2**

Property 3: `explainResult` never includes "The copy is not smaller" when `copyWritten` is false, and no line ends with "..".

**Validates: Requirements 2.4, 2.5, 2.6, 3.4, 3.5**

## Fix Implementation

### `src/optimize/transform/textureIdentity.ts` and `index.ts`

- New `markerKeyFor(input: Json): string`: starts from `MARKER` and appends `_1`, `_2`, ... until no input material's `extras` has that key. glTF-Transform copies material extras from the input and adds none, so checking the input materials is enough.
- `markMaterials(doc, identities, key)` writes `{ [key]: inputIndex }` on the same materials as before.
- `restoreTextureIdentities(output, input, identities, key)` looks only at `key`. The value must be a marked index; otherwise it fails with an "internal marker mismatch" message and no output is produced. It restores that material's extras exactly from the input (absent stays absent). Other materials are not touched.
- `optimizeGlb` computes the key once and passes it to both calls.

### `src/optimize/reduce.ts`, `src/ui/optimizeStripModel.ts`, `src/optimizeWiring.ts`

- `ExplainInput.copyWritten?: boolean` (default true). The not-smaller sentence is added only when `copyWritten !== false`. The `unchanged` result path passes `copyWritten: false`.
- `planBudgetCandidates(rows, floor, cleanup = true)`: with `cleanup === false` resize labels are `Textures at most N px`; with cleanup on they stay `Cleanup + textures at most N px`. The wiring passes `options.dedup || options.prune`.
- `endSentence(s)` adds "." only when `s` does not end with ".", "!" or "?". Used for each attempt line.

## Testing Strategy

- Regression with the real engine: the owner's repro through `optimizeGlb` (prune and dedup) and `compareBuffers`. Expect both extras exact, `oak` kept, every semantic check preserved and 0 validator errors.
- Unit: `markerKeyFor` returns the default without a collision and a suffixed key with one.
- Existing textureIdentity tests (default key, merge refusal) keep passing.
- Unit: `explainResult` without a written copy has no not-smaller sentence; a written, not smaller copy still has it; a reason ending in "." gives no "..".
- Unit: `planBudgetCandidates(..., false)` labels contain no "Cleanup +"; with true they are unchanged.
- All unit tests, `tsc` and the build after the last change.