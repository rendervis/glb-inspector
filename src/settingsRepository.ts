export type MaybePromise<T> = T | Promise<T>;

export interface SettingsRepository {
  /** Raw stored text for a key, or null when absent. Never rejects for storage problems. */
  read(key: string): MaybePromise<string | null>;
  /** True when the value was persisted. False (never a throw) when persistence is unavailable. */
  write(key: string, value: string): MaybePromise<boolean>;
}

export class InMemorySettingsRepository implements SettingsRepository {
  private readonly map = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.map.set(k, v);
  }

  read(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  write(key: string, value: string): boolean {
    this.map.set(key, value);
    return true;
  }
}
