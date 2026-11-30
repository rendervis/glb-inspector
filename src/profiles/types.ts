import type { BudgetKey, Budgets } from '../settings';
import type { ResizePreset } from '../optimize/stripOptions';

export type RuleKind = 'required' | 'advisory';
export type ProfileId = 'custom' | 'amazon' | 'shopify' | 'web-ar';

export type RuleId =
  | 'format-glb'
  | 'validator-errors'
  | 'triangles-max'
  | 'texture-max-side'
  | 'texture-min-side'
  | 'texture-square-pot'
  | 'texture-format'
  | 'required-pbr-maps'
  | 'no-animation-camera-light'
  | 'extensions-allowed'
  | 'resting-on-floor'
  | 'no-double-sided'
  | 'file-size-max'
  | 'file-size-auto-optimize'
  | 'file-size-recommended'
  | 'one-uv-set'
  | 'orm-packed'
  | 'real-world-scale'
  | 'origin-at-base'
  | 'materials-max';

export interface Source {
  title: string;
  url: string;
  /** ISO date the page was read. */
  read: string;
  via?: string;
}

export interface Rule {
  id: RuleId;
  label: string;
  kind: RuleKind;
  limit?: number | readonly string[];
  source: Source | 'tool-recommendation';
  note?: string;
}

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp';
export type Compression = 'draco' | 'meshopt';
export type BudgetOrigin = 'published' | 'tool-recommendation';

export interface Profile {
  id: ProfileId;
  label: string;
  budgets: Budgets;
  budgetOrigin: Record<BudgetKey, BudgetOrigin>;
  floorDefault: ResizePreset;
  allowedImageTypes: readonly ImageType[];
  allowedCompression: readonly Compression[];
  rules: readonly Rule[];
}
