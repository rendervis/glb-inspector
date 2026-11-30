import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { InMemorySettingsRepository } from '../settingsRepository';
import { DESTINATION_KEY, createSettings, type BudgetKey, type Budgets, type Destination } from '../settings';
import { afterBudgetEdit, destinationLabel, pickProfile } from './destination';
import { profileById } from './data';
import type { ProfileId } from './types';

const ids = fc.constantFrom<ProfileId>('custom', 'amazon', 'shopify', 'web-ar');
const keys = fc.constantFrom<BudgetKey>('fileSizeMiB', 'maxTriangles', 'maxMaterials', 'maxTextureDimension');
const edits = fc.array(fc.tuple(keys, fc.integer({ min: 1, max: 1_000_000 })), { minLength: 1, maxLength: 6 });

describe('destination', () => {
  // **Validates: Requirements 1.2, 1.3, 1.4**
  it('any profile then any budget edits gives Custom based on that profile, with the edited budgets stored', async () => {
    await fc.assert(
      fc.asyncProperty(ids.filter((i) => i !== 'custom'), edits, async (id, list) => {
        const repo = new InMemorySettingsRepository();
        const settings = createSettings(repo);
        const picked = pickProfile(id);
        let dest: Destination = picked.destination;
        const budgets: Budgets = { ...picked.budgets! };
        expect(budgets).toEqual(profileById(id).budgets);
        for (const k of Object.keys(budgets) as BudgetKey[]) await settings.saveBudget(k, budgets[k]);
        await settings.saveDestination(dest);
        for (const [k, v] of list) {
          dest = afterBudgetEdit(dest);
          budgets[k] = v;
          await settings.saveBudget(k, v);
          await settings.saveDestination(dest);
        }
        expect(dest).toEqual({ id: 'custom', basedOn: id });
        expect(await settings.loadDestination()).toEqual(dest);
        expect(await settings.loadBudgets()).toEqual(budgets);
        expect(destinationLabel(dest)).toBe('Custom (based on ' + profileById(id).label + ')');
      }),
    );
  });

  it('round-trips every valid destination', async () => {
    const valid: Destination[] = [{ id: 'custom' }, { id: 'amazon' }, { id: 'shopify' }, { id: 'web-ar' }, { id: 'custom', basedOn: 'shopify' }];
    for (const d of valid) {
      const settings = createSettings(new InMemorySettingsRepository());
      expect(await settings.saveDestination(d)).toBe(true);
      expect(await settings.loadDestination()).toEqual(d);
    }
  });

  it('invalid stored values fall back to Custom', async () => {
    const bad = ['', 'nope', '{', 'null', '[]', '{"id":"zzz"}', '{"id":"amazon","basedOn":"shopify"}', '{"id":"custom","basedOn":"custom"}', '{"id":"custom","basedOn":"zzz"}', '{"id":1}'];
    for (const raw of bad) {
      const repo = new InMemorySettingsRepository();
      await repo.write(DESTINATION_KEY, raw);
      expect(await createSettings(repo).loadDestination(), raw).toEqual({ id: 'custom' });
    }
    expect(await createSettings(new InMemorySettingsRepository()).loadDestination()).toEqual({ id: 'custom' });
  });

  it('labels and Custom pick', () => {
    expect(pickProfile('custom')).toEqual({ destination: { id: 'custom' }, budgets: null });
    expect(destinationLabel({ id: 'custom' })).toBe('Custom');
    expect(destinationLabel({ id: 'amazon' })).toBe('Amazon');
    expect(afterBudgetEdit({ id: 'custom' })).toEqual({ id: 'custom' });
  });
});