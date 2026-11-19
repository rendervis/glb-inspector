import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { LocalStorageSettingsRepository } from './localStorageSettings';
import { DEFAULT_BUDGETS, DEFAULT_THRESHOLD_MIB, STORAGE_KEY, createSettings, parseBudget, parseThreshold } from './settings';
import { InMemorySettingsRepository } from './settingsRepository';
import { BYTES_PER_MIB, checkFileSize, formatBytes } from './sizeCheck';

describe('checkFileSize', () => {
  const limit = 10 * BYTES_PER_MIB;

  it('uses 10 MiB as the default limit', () => {
    expect(DEFAULT_THRESHOLD_MIB).toBe(10);
  });

  it('passes at exactly the limit and warns one byte above it', () => {
    expect(checkFileSize(limit, 10).status).toBe('pass');
    const over = checkFileSize(limit + 1, 10);
    expect(over.status).toBe('warning');
    expect(over.message).toContain('exceeds the limit of 10 MiB');
  });

  it('states the size in the message', () => {
    expect(checkFileSize(2372, 10).message).toContain('2.3 KiB');
    expect(checkFileSize(12_957_300, 10).message).toContain('12.36 MiB');
  });

  it('recalculates from the same bytes when the threshold changes', () => {
    const bytes = 3 * BYTES_PER_MIB;
    expect(checkFileSize(bytes, 10).status).toBe('pass');
    expect(checkFileSize(bytes, 2.5).status).toBe('warning');
    expect(checkFileSize(bytes, 3).status).toBe('pass');
  });

  it('refuses non-finite or non-positive limits', () => {
    for (const bad of [0, -1, Number.NaN, Infinity, -Infinity]) {
      expect(() => checkFileSize(1, bad)).toThrow(RangeError);
    }
  });

  it('warns exactly when the byte count exceeds the limit', () => {
    fc.assert(
      fc.property(fc.nat(100 * BYTES_PER_MIB), fc.double({ min: 0.001, max: 200, noNaN: true }), (bytes, mib) => {
        expect(checkFileSize(bytes, mib).status).toBe(bytes > mib * BYTES_PER_MIB ? 'warning' : 'pass');
      }),
    );
  });
});

describe('formatBytes', () => {
  it('chooses a readable unit', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KiB');
    expect(formatBytes(BYTES_PER_MIB)).toBe('1.00 MiB');
  });
});

describe('parseThreshold', () => {
  it('accepts positive finite decimals', () => {
    for (const [raw, value] of [['10', 10], [' 2.5 ', 2.5], ['.5', 0.5], ['1e2', 100], [7, 7]] as const) {
      expect(parseThreshold(raw)).toEqual({ ok: true, value });
    }
  });

  it('rejects blank, zero, negative, non-finite, overflowing and non-decimal input', () => {
    for (const raw of ['', '   ', '0', '-3', '0.0', 'abc', 'NaN', 'Infinity', '-Infinity', '1e999', '0x10', '1,5', Number.NaN, Infinity, 0, -1, null, undefined, {}]) {
      expect(parseThreshold(raw).ok, String(raw)).toBe(false);
    }
  });

  it('explains negative numbers as not greater than zero', () => {
    expect(parseThreshold('-3')).toEqual({ ok: false, reason: 'The size limit must be greater than 0.' });
  });

  it('accepts exactly the finite numbers above zero', () => {
    fc.assert(fc.property(fc.double({ noNaN: false }), (n) => {
      expect(parseThreshold(n).ok).toBe(Number.isFinite(n) && n > 0);
    }));
  });
});

const fakeStorage = (initial: Record<string, string> = {}) => {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value; },
  };
};
const brokenStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };

describe('threshold persistence', () => {
  it('round-trips a saved threshold', async () => {
    const settings = createSettings(new LocalStorageSettingsRepository(() => fakeStorage()));
    const storage = fakeStorage();
    const withStorage = createSettings(new LocalStorageSettingsRepository(() => storage));
    expect(await withStorage.saveBudget('fileSizeMiB', 4.5)).toBe(true);
    expect(storage.data[STORAGE_KEY]).toBe('4.5');
    expect((await withStorage.loadBudgets()).fileSizeMiB).toBe(4.5);
    expect((await settings.loadBudgets()).fileSizeMiB).toBe(10);
  });

  it('falls back to the default for missing or invalid stored values', async () => {
    for (const bad of ['0', '-5', 'abc', 'Infinity', '']) {
      const settings = createSettings(new LocalStorageSettingsRepository(() => fakeStorage({ [STORAGE_KEY]: bad })));
      expect((await settings.loadBudgets()).fileSizeMiB, bad).toBe(10);
    }
  });

  it('survives storage that throws', async () => {
    const settings = createSettings(new LocalStorageSettingsRepository(() => brokenStorage));
    expect((await settings.loadBudgets()).fileSizeMiB).toBe(10);
    expect(await settings.saveBudget('fileSizeMiB', 3)).toBe(false);
  });
});

describe('budgets', () => {
  it('defaults follow the documented profile', () => {
    expect(DEFAULT_BUDGETS).toEqual({ fileSizeMiB: 10, maxTriangles: 100_000, maxMaterials: 5, maxTextureDimension: 2048 });
  });

  it('whole-number budgets reject decimals, units, zero, negatives and overflow', () => {
    for (const bad of ['', ' ', '1.5', '10k', '1e5', '0', '-4', 'abc', 'Infinity', '99999999999999999999', Number.NaN, 2.5, -1, 0]) {
      expect(parseBudget('maxTriangles', bad).ok, String(bad)).toBe(false);
    }
    expect(parseBudget('maxTriangles', ' 5000 ')).toEqual({ ok: true, value: 5000 });
    expect(parseBudget('maxTextureDimension', 4096)).toEqual({ ok: true, value: 4096 });
  });

  it('the file-size budget still accepts decimals', () => {
    expect(parseBudget('fileSizeMiB', '2.5')).toEqual({ ok: true, value: 2.5 });
    expect(parseBudget('fileSizeMiB', '0').ok).toBe(false);
  });

  it('persists each budget and falls back to defaults for missing or invalid values', async () => {
    const repo = new InMemorySettingsRepository();
    const settings = createSettings(repo);
    expect(await settings.saveBudget('maxTriangles', 50_000)).toBe(true);
    expect(await settings.saveBudget('maxMaterials', 8)).toBe(true);
    await repo.write('glb-inspector.maxTextureDimension', '12.5');
    expect(await settings.loadBudgets()).toEqual({ ...DEFAULT_BUDGETS, maxTriangles: 50_000, maxMaterials: 8 });
  });

  it('survives unavailable storage', async () => {
    const settings = createSettings(new LocalStorageSettingsRepository(() => brokenStorage));
    expect(await settings.loadBudgets()).toEqual(DEFAULT_BUDGETS);
    expect(await settings.saveBudget('maxTriangles', 5)).toBe(false);
  });
});