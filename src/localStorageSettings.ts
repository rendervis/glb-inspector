import type { SettingsRepository } from './settingsRepository';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/** Guarded lookup: absent or blocked storage (e.g. a SecurityError on access) yields undefined. */
function defaultStorage(): StorageLike | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Browser-backed settings repository. The storage accessor is injectable so tests
 * can supply absent or throwing storage without touching the global.
 */
export class LocalStorageSettingsRepository implements SettingsRepository {
  constructor(private readonly storage: () => StorageLike | undefined = defaultStorage) {}

  read(key: string): string | null {
    try {
      return this.storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  write(key: string, value: string): boolean {
    try {
      const s = this.storage();
      if (!s) return false;
      s.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
}
