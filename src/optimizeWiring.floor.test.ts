// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import { AnalysisSession } from './analysisSession';
import { InspectorController } from './controller';
import { setupOptimize } from './optimizeWiring';
import { DEFAULT_BUDGETS, type Budgets } from './settings';

const parser = { parse: async () => { throw new Error('no model in this test'); } } as unknown as ConstructorParameters<typeof InspectorController>[0];

function mount(budgets: { current: Budgets }) {
  document.body.innerHTML = new DOMParser().parseFromString(indexHtml, 'text/html').body.innerHTML;
  (document.getElementById('optimize-strip') as HTMLElement).scrollIntoView = vi.fn();
  const controller = new InspectorController(parser);
  const analysis = new AnalysisSession(() => { throw new Error('no workers'); });
  return setupOptimize({ controller, analysis, budgets: () => budgets.current, toast: vi.fn(), onVariantChange: vi.fn() });
}
const floorSelect = () => document.getElementById('opt-budget-floor') as HTMLSelectElement | null;

describe('the optimize wiring and the lowest allowed resolution', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('revealResize opens Advanced and focuses the floor select', () => {
    const budgets = { current: { ...DEFAULT_BUDGETS, maxTextureDimension: 4096 } };
    const wiring = mount(budgets);
    expect(floorSelect()).toBeNull(); // Advanced is closed
    wiring.revealResize();
    const select = floorSelect();
    expect(select).not.toBeNull();
    // The select is disabled before a model is open, so focus falls back to the status line.
    expect(document.activeElement === select || document.activeElement?.id === 'opt-status').toBe(true);
  });

  it('lowers a stored floor that the Budgets side falls below, keeps it lowered, and shows the note', () => {
    const budgets = { current: { ...DEFAULT_BUDGETS, maxTextureDimension: 4096 } };
    const wiring = mount(budgets);
    wiring.revealResize();
    expect(floorSelect()!.value).toBe('1024'); // the default profile's floor
    expect(document.getElementById('opt-floor-note')).toBeNull();
    budgets.current = { ...budgets.current, maxTextureDimension: 512 };
    wiring.render();
    expect(floorSelect()!.value).toBe('512');
    expect([...floorSelect()!.options].map((o) => o.value)).not.toContain('1024');
    expect(document.getElementById('opt-floor-note')?.textContent).toContain('lowered to 512 px');
    // The lowered value was stored: raising the limit again does not bring 1024 back.
    budgets.current = { ...budgets.current, maxTextureDimension: 4096 };
    wiring.render();
    expect(floorSelect()!.value).toBe('512');
  });

  it('does not touch a floor that already fits the Budgets side', () => {
    const budgets = { current: { ...DEFAULT_BUDGETS, maxTextureDimension: 4096 } };
    const wiring = mount(budgets);
    wiring.revealResize();
    budgets.current = { ...budgets.current, maxTextureDimension: 1024 };
    wiring.render();
    expect(floorSelect()!.value).toBe('1024');
    expect(document.getElementById('opt-floor-note')).toBeNull();
  });
});
