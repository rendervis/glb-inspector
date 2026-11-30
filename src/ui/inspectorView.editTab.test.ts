// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { InspectorView } from './inspectorView';

function mount() {
  const root = document.createElement('aside');
  document.body.append(root);
  const view = new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
  const opener = document.createElement('button');
  document.body.append(opener);
  return { root, view, opener };
}
const content = () => { const d = document.createElement('div'); d.textContent = 'editor'; return d; };
const key = (root: HTMLElement, k: string) => root.querySelector('[role="tablist"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const selected = (root: HTMLElement) => [...root.querySelectorAll('[role="tab"]')].filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.id);

describe('inspector Edit tab', () => {
  it('opening appends the tab and panel with roles and selects Edit', () => {
    const { root, view, opener } = mount();
    view.setEditTab(true, content, opener);
    const tab = root.querySelector('#tab-edit')!;
    const panel = root.querySelector('#panel-edit') as HTMLElement;
    expect(tab.getAttribute('role')).toBe('tab');
    expect(tab.textContent).toBe('Edit');
    expect(tab.getAttribute('aria-controls')).toBe('panel-edit');
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe('tab-edit');
    expect(panel.textContent).toBe('editor');
    expect(panel.hidden).toBe(false);
    expect(selected(root)).toEqual(['tab-edit']);
    expect((root.querySelector('#panel-issues') as HTMLElement).hidden).toBe(true);
  });

  it('closing removes both, reselects the previous tab and refocuses the opener', () => {
    const { root, view, opener } = mount();
    view.activate('materials');
    view.setEditTab(true, content, opener);
    expect(view.previousTab).toBe('materials');
    view.setEditTab(false, content);
    expect(root.querySelector('#tab-edit')).toBeNull();
    expect(root.querySelector('#panel-edit')).toBeNull();
    expect(selected(root)).toEqual(['tab-materials']);
    expect((root.querySelector('#panel-materials') as HTMLElement).hidden).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('opening twice is idempotent', () => {
    const { root, view, opener } = mount();
    const build = vi.fn(content);
    view.setEditTab(true, build, opener);
    view.setEditTab(true, build, opener);
    expect(root.querySelectorAll('#tab-edit')).toHaveLength(1);
    expect(root.querySelectorAll('#panel-edit')).toHaveLength(1);
    expect(build).toHaveBeenCalledTimes(1);
    expect(view.previousTab).toBe('issues');
  });

  it('arrows, Home and End include the Edit tab', () => {
    const { root, view, opener } = mount();
    view.setEditTab(true, content, opener);
    key(root, 'ArrowRight');
    expect(selected(root)).toEqual(['tab-issues']);
    key(root, 'ArrowLeft');
    expect(selected(root)).toEqual(['tab-edit']);
    key(root, 'Home');
    expect(selected(root)).toEqual(['tab-issues']);
    key(root, 'End');
    expect(selected(root)).toEqual(['tab-edit']);
    expect(root.querySelector<HTMLElement>('#tab-edit')!.tabIndex).toBe(0);
    expect(root.querySelector<HTMLElement>('#tab-issues')!.tabIndex).toBe(-1);
  });
});
