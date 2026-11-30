// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMobileTabs, NARROW_MAX_WIDTH_PX, NARROW_QUERY, type MobileTabs } from './mobileTabs';

/** A matchMedia stand-in whose width can change, firing 'change' like a real MediaQueryList. */
function fakeMedia(initial: boolean) {
  const listeners = new Set<() => void>();
  const mql = {
    matches: initial,
    media: NARROW_QUERY,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  return { mql: mql as unknown as MediaQueryList, set(v: boolean) { mql.matches = v; listeners.forEach((l) => l()); } };
}

const key = (el: HTMLElement, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const openEditTab = () => { const b = document.createElement('button'); b.id = 'tab-edit'; document.getElementById('inspector')!.append(b); };
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('mobile tabs', () => {
  let tabs: MobileTabs;
  let media: ReturnType<typeof fakeMedia>;
  let buttons: HTMLElement[];
  const panel = (id: string) => document.getElementById(id) as HTMLElement;

  function setup(narrow: boolean): void {
    document.body.innerHTML = `
      <div role="tablist">
        <button role="tab" data-mtab="objects" aria-controls="panel-objects" aria-selected="false">Objects</button>
        <button role="tab" data-mtab="viewer" aria-controls="viewer-pane" aria-selected="true">Viewer</button>
        <button role="tab" data-mtab="inspector" aria-controls="inspector" aria-selected="false">Findings</button>
      </div>
      <main id="workspace" data-mobile-tab="viewer">
        <aside id="panel-objects" role="tabpanel"></aside>
        <section id="viewer-pane" role="tabpanel"></section>
        <aside id="inspector" role="tabpanel"></aside>
      </main>`;
    media = fakeMedia(narrow);
    buttons = [...document.querySelectorAll<HTMLElement>('[data-mtab]')];
    tabs = createMobileTabs({ workspace: panel('workspace'), inspector: panel('inspector'), media: media.mql, tabs: buttons });
  }
  beforeEach(() => setup(true));
  afterEach(() => { tabs.dispose(); document.body.innerHTML = ''; });

  it('uses one breakpoint of 1024 px', () => {
    expect(NARROW_MAX_WIDTH_PX).toBe(1024);
    expect(NARROW_QUERY).toBe('(max-width: 1024px)');
  });

  it('keeps aria-selected and a roving tabindex in step with the shown tab', () => {
    tabs.show('inspector');
    expect(buttons.map((b) => b.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true']);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(panel('workspace').dataset.mobileTab).toBe('inspector');
  });

  it('hides the other panels in the narrow layout', () => {
    tabs.show('objects');
    expect([panel('panel-objects').hidden, panel('viewer-pane').hidden, panel('inspector').hidden]).toEqual([false, true, true]);
  });

  it('moves with the arrow keys, wraps, and supports Home and End', () => {
    key(buttons[1]!, 'ArrowRight');
    expect(tabs.current()).toBe('inspector');
    expect(document.activeElement).toBe(buttons[2]);
    key(buttons[2]!, 'ArrowRight');
    expect(tabs.current()).toBe('objects');
    key(buttons[0]!, 'ArrowLeft');
    expect(tabs.current()).toBe('inspector');
    key(buttons[2]!, 'Home');
    expect(tabs.current()).toBe('objects');
    key(buttons[0]!, 'End');
    expect(tabs.current()).toBe('inspector');
  });

  it('switches to the Findings tab when the Edit tab opens', async () => {
    tabs.show('viewer');
    openEditTab();
    await tick();
    expect(tabs.current()).toBe('inspector');
    expect(buttons[2]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs.editorOpen()).toBe(true);
  });

  it('does not change tabs when the Edit tab opens in the wide layout', async () => {
    tabs.dispose();
    setup(false);
    tabs.show('viewer');
    openEditTab();
    await tick();
    expect(tabs.current()).toBe('viewer');
  });

  it('leaves no hidden panel after the window grows past the breakpoint', () => {
    tabs.show('objects');
    media.set(false);
    expect([panel('panel-objects').hidden, panel('viewer-pane').hidden, panel('inspector').hidden]).toEqual([false, false, false]);
    media.set(true);
    expect([panel('panel-objects').hidden, panel('viewer-pane').hidden, panel('inspector').hidden]).toEqual([false, true, true]);
  });
});
