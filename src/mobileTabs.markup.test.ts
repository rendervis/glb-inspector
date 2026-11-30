// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import indexHtml from '../index.html?raw';

const doc = new DOMParser().parseFromString(indexHtml, 'text/html');

describe('mobile tab markup', () => {
  const tabs = [...doc.querySelectorAll<HTMLElement>('[role="tablist"] > [role="tab"][data-mtab]')];

  it('has objects, viewer and inspector tabs in one tablist', () => {
    expect(tabs.map((t) => t.dataset.mtab)).toEqual(['objects', 'viewer', 'inspector']);
    expect(tabs.map((t) => t.id)).toEqual(['mtab-objects', 'mtab-viewer', 'mtab-inspector']);
    expect(tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.dataset.mtab)).toEqual(['viewer']);
  });

  it('links every tab to a tabpanel that points back at it or is named', () => {
    for (const tab of tabs) {
      const panel = doc.getElementById(tab.getAttribute('aria-controls') ?? '');
      expect(panel, tab.id).not.toBeNull();
      expect(panel!.getAttribute('role')).toBe('tabpanel');
      expect(panel!.getAttribute('aria-labelledby') ?? panel!.getAttribute('aria-label')).toBeTruthy();
    }
    expect(tabs.map((t) => t.getAttribute('aria-controls'))).toEqual(['panel-objects', 'viewer-pane', 'inspector']);
  });

  it('has no editor dock; the editor opens as the inspector Edit tab', () => {
    expect(doc.getElementById('editor-dock')).toBeNull();
    expect(doc.getElementById('inspector')).not.toBeNull();
  });
});
