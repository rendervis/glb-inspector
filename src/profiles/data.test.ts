import { describe, expect, it } from 'vitest';
import { PROFILES, profileById } from './data';
import type { BudgetKey } from '../settings';
import type { RuleId, Source } from './types';

const COVERING: Record<BudgetKey, RuleId[]> = {
  fileSizeMiB: ['file-size-max', 'file-size-recommended'],
  maxTriangles: ['triangles-max'],
  maxMaterials: ['materials-max'],
  maxTextureDimension: ['texture-max-side'],
};

const sources = PROFILES.flatMap((p) => p.rules.map((r) => r.source)).filter((s): s is Source => s !== 'tool-recommendation');

describe('profile data', () => {
  it('has unique profile ids in display order', () => {
    expect(PROFILES.map((p) => p.id)).toEqual(['custom', 'amazon', 'shopify', 'web-ar']);
    expect(profileById('shopify').label).toBe('Shopify');
  });

  it('gives every rule a source object or tool-recommendation', () => {
    for (const p of PROFILES) for (const r of p.rules) {
      expect(r.source === 'tool-recommendation' || typeof r.source.url === 'string').toBe(true);
    }
  });

  it('covers every published budget with a rule that has a real source', () => {
    for (const p of PROFILES) for (const key of Object.keys(p.budgetOrigin) as BudgetKey[]) {
      if (p.budgetOrigin[key] !== 'published') continue;
      const rule = p.rules.find((r) => COVERING[key].includes(r.id) && r.source !== 'tool-recommendation');
      expect(rule, `${p.id} ${key}`).toBeDefined();
    }
  });

  it('uses https URLs and ISO dates in every source', () => {
    expect(sources.length).toBeGreaterThan(0);
    for (const s of sources) {
      expect(s.url.startsWith('https://')).toBe(true);
      expect(s.read).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(s.read))).toBe(false);
    }
  });

  it('keeps rule ids unique within a profile', () => {
    for (const p of PROFILES) {
      const ids = p.rules.map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('sets the Amazon texture sides to 2048 minimum and 4096 maximum', () => {
    const amazon = profileById('amazon');
    expect(amazon.rules.find((r) => r.id === 'texture-min-side')?.limit).toBe(2048);
    expect(amazon.rules.find((r) => r.id === 'texture-max-side')?.limit).toBe(4096);
    expect(amazon.budgets.maxTextureDimension).toBe(4096);
  });
});
