// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BUDGETS, type BudgetKey, type Destination } from '../settings';
import html from '../../index.html?raw';
import { setupBudgetsDialog } from './budgetsDialog';

const dialogHtml = html.slice(html.indexOf('<dialog id="budgets-dialog"'), html.indexOf('</dialog>', html.indexOf('<dialog id="budgets-dialog"')) + 9);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const IDS: Record<BudgetKey, string> = { fileSizeMiB: 'threshold-input', maxTriangles: 'max-triangles-input', maxMaterials: 'max-materials-input', maxTextureDimension: 'max-texture-input' };

function mount() {
  document.body.innerHTML = `<button id="budgets-open"></button>${dialogHtml}`;
  (HTMLDialogElement.prototype as { showModal?: () => void }).showModal ??= function () {};
  const onChange = vi.fn();
  const destinations: Destination[] = [];
  const api = setupBudgetsDialog(DEFAULT_BUDGETS, onChange, { initial: { id: 'custom' }, onChange: (d) => destinations.push(d) });
  return { onChange, destinations, api };
}
const pick = (id: string) => { const s = $<HTMLSelectElement>('destination-select'); s.value = id; s.dispatchEvent(new Event('change')); };

describe('budgets dialog destination', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('lists the four destinations', () => {
    mount();
    expect(Array.from($<HTMLSelectElement>('destination-select').options).map((o) => o.textContent)).toEqual(['Custom', 'Amazon', 'Shopify', 'Web and mobile AR']);
  });

  it('picking Amazon fills the fields and reports all four budgets, then the destination', () => {
    const { onChange, destinations } = mount();
    pick('amazon');
    expect(Object.values(IDS).map((id) => $<HTMLInputElement>(id).value)).toEqual(['5', '200000', '5', '4096']);
    expect(onChange.mock.calls.map((c) => c[0]).sort()).toEqual(['fileSizeMiB', 'maxMaterials', 'maxTextureDimension', 'maxTriangles']);
    expect(onChange).toHaveBeenCalledWith('maxTriangles', 200_000);
    expect(destinations).toEqual([{ id: 'amazon' }]);
  });

  it('editing a field afterwards shows Custom (based on Amazon)', () => {
    const { destinations } = mount();
    pick('amazon');
    const input = $<HTMLInputElement>('max-materials-input');
    input.value = '7';
    input.dispatchEvent(new Event('input'));
    expect(destinations.at(-1)).toEqual({ id: 'custom', basedOn: 'amazon' });
    const select = $<HTMLSelectElement>('destination-select');
    expect(select.options[select.selectedIndex]!.textContent).toBe('Custom (based on Amazon)');
  });

  it('invalid input keeps the last value and does not change the destination', () => {
    const { destinations } = mount();
    pick('shopify');
    const input = $<HTMLInputElement>('max-triangles-input');
    input.value = '-3';
    input.dispatchEvent(new Event('input'));
    expect($('max-triangles-error').textContent).toContain('Still using 100,000');
    expect(destinations).toEqual([{ id: 'shopify' }]);
  });

  it('shows rules with https source links, read dates, kinds and tool recommendations', () => {
    mount();
    pick('amazon');
    const items = Array.from(document.querySelectorAll('#destination-rules li'));
    expect(items.length).toBeGreaterThan(5);
    const link = document.querySelector<HTMLAnchorElement>('#destination-rules a')!;
    expect(link.href.startsWith('https://')).toBe(true);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    const text = $('destination-rules').textContent!;
    expect(text).toContain('Required');
    expect(text).toContain('Advisory');
    expect(text).toContain('read Sep 18, 2026');
    expect(text).toContain('via ModelReady');
    expect(text).toContain('Tool recommendation');
  });

  it('labels the origin of each budget', () => {
    mount();
    pick('shopify');
    expect($('threshold-origin').textContent).toBe('published by Shopify');
    expect($('max-triangles-origin').textContent).toBe('tool recommendation');
    pick('custom');
    expect($('threshold-origin').textContent).toBe('');
  });

  it('Reset to defaults restores the defaults and sets Custom', () => {
    const { destinations, onChange } = mount();
    pick('amazon');
    onChange.mockClear();
    $('budgets-reset').click();
    expect($<HTMLInputElement>('threshold-input').value).toBe('10');
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(destinations.at(-1)).toEqual({ id: 'custom' });
    expect($<HTMLSelectElement>('destination-select').value).toBe('custom');
  });

  it('D7: a tool-recommendation budget rule shows the live budget value', () => {
    mount();
    const rules = () => $('destination-rules').textContent ?? '';
    expect(rules()).toMatch(/Largest texture side within the budget \(Advisory \u00b7 limit 2,048\)/);
    const input = $<HTMLInputElement>('max-texture-input');
    input.value = '512';
    input.dispatchEvent(new Event('input'));
    expect(rules()).toMatch(/Largest texture side within the budget \(Advisory \u00b7 limit 512\)/);
    expect(rules()).not.toMatch(/limit 2,048/);
  });
});
