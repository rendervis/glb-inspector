/** The tab layout (Narrow_Layout): one panel at a time at this width and narrower. Keep in step with the media query in style.css. */
export const NARROW_MAX_WIDTH_PX = 1024;
export const NARROW_QUERY = `(max-width: ${NARROW_MAX_WIDTH_PX}px)`;

export type MobileTabName = 'objects' | 'viewer' | 'inspector';

export interface MobileTabsOptions {
  workspace: HTMLElement;
  /** The inspector root: the editor is open while it holds the Edit tab (`#tab-edit`). */
  inspector: HTMLElement;
  /** Defaults to window.matchMedia(NARROW_QUERY). */
  media?: MediaQueryList;
  /** Defaults to every [data-mtab] button in the document. */
  tabs?: HTMLElement[];
}

export interface MobileTabs {
  show(name: MobileTabName, focus?: boolean): void;
  current(): MobileTabName;
  isNarrow(): boolean;
  /** True while the Edit tab is open. */
  editorOpen(): boolean;
  dispose(): void;
}

/**
 * Tab logic of the narrow layout: aria-selected and roving tabindex on the tabs, arrow keys, `hidden` on the panels that are not
 * shown, the Findings tab (holding the Edit tab) when the editor opens, and a clean desktop layout (no hidden panels) when the window grows past the breakpoint.
 */
export function createMobileTabs(o: MobileTabsOptions): MobileTabs {
  const media = o.media ?? window.matchMedia(NARROW_QUERY);
  const tabs = o.tabs ?? [...document.querySelectorAll<HTMLElement>('[data-mtab]')];
  const names = tabs.map((t) => t.dataset.mtab as MobileTabName);
  const panelOf = (tab: HTMLElement): HTMLElement | null => {
    const id = tab.getAttribute('aria-controls');
    return id ? document.getElementById(id) : null;
  };
  let active: MobileTabName = (names.find((_, i) => tabs[i]!.getAttribute('aria-selected') === 'true') ?? 'viewer');
  const narrow = (): boolean => media.matches;
  const editorOpen = (): boolean => !!o.inspector.querySelector('#tab-edit');

  function sync(): void {
    o.workspace.dataset.mobileTab = active;
    tabs.forEach((tab, i) => {
      const on = names[i] === active;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      const panel = panelOf(tab);
      if (panel) panel.hidden = narrow() ? !on : false;
    });
  }
  function show(name: MobileTabName, focus = false): void {
    if (!names.includes(name)) return;
    active = name;
    sync();
    if (focus) tabs[names.indexOf(name)]?.focus();
  }

  const listeners: Array<[HTMLElement, (e: Event) => void]> = [];
  tabs.forEach((tab, i) => {
    const click = () => show(names[i]!);
    const key = (e: Event) => {
      const k = (e as KeyboardEvent).key;
      const to = k === 'ArrowRight' ? (i + 1) % tabs.length : k === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length : k === 'Home' ? 0 : k === 'End' ? tabs.length - 1 : -1;
      if (to < 0) return;
      e.preventDefault();
      show(names[to]!, true);
    };
    tab.addEventListener('click', click);
    tab.addEventListener('keydown', key);
    listeners.push([tab, click], [tab, key]);
  });

  const onMedia = () => sync();
  media.addEventListener?.('change', onMedia);
  let wasOpen = editorOpen();
  const observer = new MutationObserver(() => { const now = editorOpen(); if (now && !wasOpen && narrow()) show('inspector'); wasOpen = now; });
  observer.observe(o.inspector, { childList: true });

  sync();
  return {
    show,
    current: () => active,
    isNarrow: narrow,
    editorOpen,
    dispose() {
      observer.disconnect();
      media.removeEventListener?.('change', onMedia);
      tabs.forEach((tab, i) => { tab.removeEventListener('click', listeners[i * 2]![1]); tab.removeEventListener('keydown', listeners[i * 2 + 1]![1]); });
    },
  };
}
