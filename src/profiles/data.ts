import { DEFAULT_BUDGETS } from '../settings';
import type { Profile, ProfileId, Rule, Source } from './types';

const TOOL = 'tool-recommendation' as const;

const AMAZON: Source = {
  title: '3D model technical requirements',
  url: 'https://sellercentral.amazon.com/help/hub/reference/external/G7RGSNQFZ2BAG7K3',
  read: '2026-09-18',
  via: "ModelReady rule file (github.com/modelready/modelready-validator, profiles/amazon.json), quoting Amazon's page",
};

const SHOPIFY_CHECKLIST: Source = {
  title: '3D modeling checklist for Partners',
  url: 'https://help.shopify.com/partners/resources/creating-3d-models/3d-model-standards-checklist',
  read: '2026-11-19',
};

const SHOPIFY_MEDIA: Source = {
  title: 'Product media types',
  url: 'https://help.shopify.com/en/manual/products/product-media/product-media-types',
  read: '2026-11-19',
};

const AMAZON_EXTENSIONS = [
  'KHR_materials_sheen',
  'KHR_materials_transmission',
  'KHR_materials_clearcoat',
  'KHR_materials_ior',
  'KHR_materials_volume',
  'KHR_draco_mesh_compression',
  'KHR_interactivity',
] as const;

const amazonRules: readonly Rule[] = [
  { id: 'validator-errors', label: 'No glTF validator errors', kind: 'required', limit: 0, source: AMAZON },
  { id: 'triangles-max', label: 'At most 200,000 triangles', kind: 'required', limit: 200_000, source: AMAZON },
  { id: 'texture-max-side', label: 'Textures at most 4096 px', kind: 'required', limit: 4096, source: AMAZON },
  { id: 'texture-min-side', label: 'Textures at least 2048 px', kind: 'required', limit: 2048, source: AMAZON },
  { id: 'texture-square-pot', label: 'Textures square and a power of two', kind: 'required', source: AMAZON },
  { id: 'texture-format', label: 'Textures are PNG or JPEG, not data: URIs', kind: 'required', limit: ['image/png', 'image/jpeg'], source: AMAZON },
  { id: 'required-pbr-maps', label: 'BaseColor and metallicRoughness textures on every material', kind: 'required', source: AMAZON },
  { id: 'no-animation-camera-light', label: 'No animations, cameras or lights', kind: 'required', source: AMAZON },
  {
    id: 'extensions-allowed',
    label: "Only extensions from Amazon's list",
    kind: 'required',
    limit: AMAZON_EXTENSIONS,
    source: AMAZON,
    note: 'KHR_texture_transform and KHR_materials_variants are not in the quoted list, so the result is Incomplete check.',
  },
  { id: 'resting-on-floor', label: 'Resting on Y=0 and centred at the base', kind: 'advisory', source: AMAZON, note: 'Wall and ceiling products differ.' },
  { id: 'no-double-sided', label: 'No double-sided materials', kind: 'advisory', source: AMAZON },
  {
    id: 'file-size-max',
    label: 'File size at most 5 MiB',
    kind: 'advisory',
    limit: 5,
    source: TOOL,
    note: "Amazon's page states no file-size limit; third-party guides cite 5 MB.",
  },
  { id: 'materials-max', label: 'At most 5 materials', kind: 'advisory', limit: 5, source: TOOL },
];

const shopifyRules: readonly Rule[] = [
  { id: 'format-glb', label: 'GLB format', kind: 'required', source: SHOPIFY_MEDIA },
  { id: 'file-size-max', label: 'File size at most 500 MB', kind: 'required', limit: 500, source: SHOPIFY_MEDIA, note: 'Limit in MB as published.' },
  {
    id: 'file-size-auto-optimize',
    label: 'File size at most 15 MB to avoid re-optimization by Shopify',
    kind: 'advisory',
    limit: 15,
    source: SHOPIFY_MEDIA,
    note: 'Limit in MB as published.',
  },
  { id: 'file-size-recommended', label: 'File size about 4 MB', kind: 'advisory', limit: 4, source: SHOPIFY_CHECKLIST },
  { id: 'texture-max-side', label: 'Textures at most 2048 px for mobile web', kind: 'advisory', limit: 2048, source: SHOPIFY_CHECKLIST },
  { id: 'one-uv-set', label: 'One UV set', kind: 'advisory', limit: 1, source: SHOPIFY_CHECKLIST, note: 'The checklist lists multiple UV sets as bad geometry.' },
  { id: 'orm-packed', label: 'Occlusion, roughness and metalness packed in one map', kind: 'advisory', source: SHOPIFY_CHECKLIST },
  { id: 'real-world-scale', label: 'Real-world scale', kind: 'advisory', source: SHOPIFY_CHECKLIST },
  { id: 'origin-at-base', label: 'Origin centred at the base', kind: 'advisory', source: SHOPIFY_CHECKLIST },
  { id: 'triangles-max', label: 'At most 100,000 triangles', kind: 'advisory', limit: 100_000, source: TOOL },
  { id: 'materials-max', label: 'At most 5 materials', kind: 'advisory', limit: 5, source: TOOL },
];

const webArRules: readonly Rule[] = [
  { id: 'validator-errors', label: 'No glTF validator errors', kind: 'required', limit: 0, source: TOOL },
  { id: 'file-size-max', label: 'File size at most 5 MiB', kind: 'advisory', limit: 5, source: TOOL },
  { id: 'triangles-max', label: 'At most 100,000 triangles', kind: 'advisory', limit: 100_000, source: TOOL },
  { id: 'materials-max', label: 'At most 10 materials', kind: 'advisory', limit: 10, source: TOOL },
  { id: 'texture-max-side', label: 'Textures at most 2048 px', kind: 'advisory', limit: 2048, source: TOOL },
];

const budgetRule = (id: Rule['id'], label: string, limit: number): Rule => ({ id, label, kind: 'advisory', limit, source: TOOL });
const customRules: readonly Rule[] = [
  budgetRule('file-size-max', 'File size within the budget', DEFAULT_BUDGETS.fileSizeMiB),
  budgetRule('triangles-max', 'Triangles within the budget', DEFAULT_BUDGETS.maxTriangles),
  budgetRule('materials-max', 'Materials within the budget', DEFAULT_BUDGETS.maxMaterials),
  budgetRule('texture-max-side', 'Largest texture side within the budget', DEFAULT_BUDGETS.maxTextureDimension),
];

/** Display order: Custom, Amazon, Shopify, Web and mobile AR. */
export const PROFILES: readonly Profile[] = [
  {
    id: 'custom',
    label: 'Custom',
    budgets: { ...DEFAULT_BUDGETS },
    budgetOrigin: { fileSizeMiB: 'tool-recommendation', maxTriangles: 'tool-recommendation', maxMaterials: 'tool-recommendation', maxTextureDimension: 'tool-recommendation' },
    floorDefault: 1024,
    allowedImageTypes: ['image/png', 'image/jpeg', 'image/webp'],
    allowedCompression: ['draco', 'meshopt'],
    rules: customRules,
  },
  {
    id: 'amazon',
    label: 'Amazon',
    budgets: { fileSizeMiB: 5, maxTriangles: 200_000, maxMaterials: 5, maxTextureDimension: 4096 },
    budgetOrigin: { fileSizeMiB: 'tool-recommendation', maxTriangles: 'published', maxMaterials: 'tool-recommendation', maxTextureDimension: 'published' },
    floorDefault: 2048,
    allowedImageTypes: ['image/png', 'image/jpeg'],
    allowedCompression: ['draco'],
    rules: amazonRules,
  },
  {
    id: 'shopify',
    label: 'Shopify',
    budgets: { fileSizeMiB: 4, maxTriangles: 100_000, maxMaterials: 5, maxTextureDimension: 2048 },
    budgetOrigin: { fileSizeMiB: 'published', maxTriangles: 'tool-recommendation', maxMaterials: 'tool-recommendation', maxTextureDimension: 'published' },
    floorDefault: 1024,
    allowedImageTypes: ['image/png', 'image/jpeg'],
    allowedCompression: [],
    rules: shopifyRules,
  },
  {
    id: 'web-ar',
    label: 'Web and mobile AR',
    budgets: { fileSizeMiB: 5, maxTriangles: 100_000, maxMaterials: 10, maxTextureDimension: 2048 },
    budgetOrigin: { fileSizeMiB: 'tool-recommendation', maxTriangles: 'tool-recommendation', maxMaterials: 'tool-recommendation', maxTextureDimension: 'tool-recommendation' },
    floorDefault: 1024,
    allowedImageTypes: ['image/png', 'image/jpeg', 'image/webp'],
    allowedCompression: ['draco', 'meshopt'],
    rules: webArRules,
  },
];

export function profileById(id: ProfileId): Profile {
  const profile = PROFILES.find((p) => p.id === id);
  if (!profile) throw new Error(`Unknown profile: ${id}`);
  return profile;
}
