// Stand-in for `ndarray-pixels`, which @gltf-transform/functions imports for texture compression.
// The optimizer never compresses textures through the library (resizing is done by src/optimize/resample.ts and the
// resize worker), so these functions must never run. Aliasing keeps the native `sharp` package and the canvas
// decoder out of the bundle and out of the tests. See .kiro/specs/optimize-copy-workflow/design.md (D3).
const unavailable = (): never => {
  throw new Error('ndarray-pixels is not available in this build; texture compression through the library is disabled.');
};
export const getPixels = unavailable;
export const savePixels = unavailable;