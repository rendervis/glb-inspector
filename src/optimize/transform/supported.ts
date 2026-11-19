/**
 * Extensions this module can round-trip without loss. Every entry has a registered class in apply.ts and a fixture in the
 * test suite. Anything else is refused BEFORE the file is rewritten, because the library silently drops extensions it
 * does not know. To support another extension: register its class, add a fixture, add a preservation check.
 */
export const SUPPORTED_EXTENSIONS: readonly string[] = [
  'KHR_materials_unlit',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_specular',
  'KHR_materials_clearcoat',
  'KHR_materials_sheen',
  'KHR_materials_transmission',
  'KHR_materials_volume',
  'KHR_materials_variants',
  'KHR_texture_transform',
  'KHR_lights_punctual',
  'KHR_mesh_quantization',
];

export const SUPPORTED_IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg'];

/** Reasons shown for extensions that are commonly met and deliberately not handled. */
export const KNOWN_UNSUPPORTED_REASONS: Readonly<Record<string, string>> = {
  KHR_draco_mesh_compression: 'Draco-compressed geometry cannot be decoded or re-encoded safely here.',
  EXT_meshopt_compression: 'Meshopt-compressed data cannot be decoded or re-encoded safely here.',
  KHR_texture_basisu: 'KTX2/Basis textures cannot be decoded or re-encoded here.',
  EXT_texture_webp: 'WebP textures cannot be re-encoded here.',
  EXT_texture_avif: 'AVIF textures cannot be re-encoded here.',
  EXT_mesh_gpu_instancing: 'GPU instancing is not supported by this version of the optimizer.',
  KHR_materials_pbrSpecularGlossiness: 'The specular-glossiness material model is not supported by this version of the optimizer.',
};