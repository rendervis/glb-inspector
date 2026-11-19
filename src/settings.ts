import { LocalStorageSettingsRepository } from './localStorageSettings';
import type { SettingsRepository } from './settingsRepository';

export const DEFAULT_THRESHOLD_MIB = 10;
export const STORAGE_KEY = 'glb-inspector.sizeThresholdMiB';

export type ThresholdResult = { ok: true; value: number } | { ok: false; reason: string };

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/** Accepts only finite numbers greater than 0. Rejects blank, hex, NaN, Infinity and overflow. */
export function parseThreshold(raw: unknown): ThresholdResult {
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return { ok: false, reason: 'Enter a size limit in MiB.' };
    if (!DECIMAL.test(text)) return { ok: false, reason: 'The size limit must be a plain number.' };
    value = Number(text);
  } else {
    return { ok: false, reason: 'The size limit must be a number.' };
  }
  if (!Number.isFinite(value)) return { ok: false, reason: 'The size limit must be a finite number.' };
  if (value <= 0) return { ok: false, reason: 'The size limit must be greater than 0.' };
  return { ok: true, value };
}

// ---- budgets: the limits that turn measurements into configurable warnings -----------------------------------------
// Triangle, material and texture defaults follow the Khronos glTF Asset Auditor's default commerce profile
// (100,000 triangles, 5 materials, 2048 px textures). The file-size default stays at the 10 MiB chosen for this project.
export interface Budgets {
  fileSizeMiB: number;
  maxTriangles: number;
  maxMaterials: number;
  maxTextureDimension: number;
}
export type BudgetKey = keyof Budgets;

export const DEFAULT_BUDGETS: Budgets = { fileSizeMiB: DEFAULT_THRESHOLD_MIB, maxTriangles: 100_000, maxMaterials: 5, maxTextureDimension: 2048 };

const BUDGET_STORAGE_KEYS: Record<BudgetKey, string> = {
  fileSizeMiB: STORAGE_KEY,
  maxTriangles: 'glb-inspector.maxTriangles',
  maxMaterials: 'glb-inspector.maxMaterials',
  maxTextureDimension: 'glb-inspector.maxTextureDimension',
};

const WHOLE = /^\+?\d+$/;

/** Budget input rules: the file-size limit may be fractional; the others must be whole numbers above zero. */
export function parseBudget(key: BudgetKey, raw: unknown): ThresholdResult {
  if (key === 'fileSizeMiB') return parseThreshold(raw);
  let value: number;
  if (typeof raw === 'number') value = raw;
  else if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return { ok: false, reason: 'Enter a whole number.' };
    if (!WHOLE.test(text)) return { ok: false, reason: 'Use a whole number without decimals or units.' };
    value = Number(text);
  } else return { ok: false, reason: 'The value must be a number.' };
  if (!Number.isFinite(value) || !Number.isInteger(value)) return { ok: false, reason: 'Use a whole number.' };
  if (value <= 0) return { ok: false, reason: 'The value must be greater than 0.' };
  if (value > Number.MAX_SAFE_INTEGER) return { ok: false, reason: 'The value is too large.' };
  return { ok: true, value };
}

export interface Settings {
  /** Each budget falls back to its default when its stored value is missing, invalid or the read fails. */
  loadBudgets(): Promise<Budgets>;
  /** Resolves false when persistence failed or is unavailable; the in-memory value still applies. */
  saveBudget(key: BudgetKey, value: number): Promise<boolean>;
}

export function createSettings(repo: SettingsRepository = new LocalStorageSettingsRepository()): Settings {
  return {
    async loadBudgets(): Promise<Budgets> {
      const budgets = { ...DEFAULT_BUDGETS };
      for (const key of Object.keys(DEFAULT_BUDGETS) as BudgetKey[]) {
        try {
          const stored = await repo.read(BUDGET_STORAGE_KEYS[key]);
          if (stored != null) {
            const parsed = parseBudget(key, stored);
            if (parsed.ok) budgets[key] = parsed.value;
          }
        } catch {
          /* keep the default for this key */
        }
      }
      return budgets;
    },
    async saveBudget(key: BudgetKey, value: number): Promise<boolean> {
      try {
        return (await repo.write(BUDGET_STORAGE_KEYS[key], String(value))) === true;
      } catch {
        return false;
      }
    },
  };
}
