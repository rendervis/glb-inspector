/** Wiring of the Samples and Export dropdown menus (Requirements 1.3, 1.4, 1.6): placement, closing, current mark. */
import { placeMenu } from './menuPosition';

export interface MenuController {
  /** Marks the sample button whose `data-sample` equals `name` as current; null clears the mark. */
  setCurrentSample(name: string | null): void;
  /** Re-places every open menu. */
  reposition(): void;
  /** Closes every open menu; returns true when one was open. */
  closeAll(): boolean;
  dispose(): void;
}

function panelOf(menu: HTMLDetailsElement): HTMLElement | null {
  return menu.querySelector<HTMLElement>('.menu__panel');
}

function place(menu: HTMLDetailsElement): void {
  const panel = panelOf(menu);
  const trigger = menu.querySelector<HTMLElement>('summary');
  if (!panel || !trigger) return;
  panel.style.position = 'fixed';
  panel.style.right = 'auto';
  panel.style.bottom = 'auto';
  panel.style.maxHeight = '';
  panel.style.maxWidth = '';
  const t = trigger.getBoundingClientRect();
  const p = panel.getBoundingClientRect();
  const viewport = { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight };
  const placed = placeMenu({ left: t.left, top: t.top, width: t.width, height: t.height }, { width: p.width, height: p.height }, viewport);
  panel.style.left = `${placed.left}px`;
  panel.style.top = `${placed.top}px`;
  panel.style.maxHeight = `${placed.maxHeight}px`;
  panel.style.maxWidth = `${placed.maxWidth}px`;
}

/** `menus` are the `<details class="menu">` elements; call once after the DOM exists. */
export function wireMenus(menus: HTMLDetailsElement[], root: Document = document): MenuController {
  const open = () => menus.filter((m) => m.open);
  const listeners: Array<() => void> = [];
  const on = <T extends EventTarget>(target: T, type: string, handler: (event: any) => void, options?: boolean | AddEventListenerOptions) => {
    target.addEventListener(type, handler, options);
    listeners.push(() => target.removeEventListener(type, handler, options));
  };

  const reposition = () => open().forEach(place);
  const closeAll = () => {
    const was = open();
    was.forEach((m) => { m.open = false; });
    return was.length > 0;
  };

  for (const menu of menus) {
    on(menu, 'toggle', () => {
      if (!menu.open) return;
      // One menu at a time.
      menus.filter((m) => m !== menu && m.open).forEach((m) => { m.open = false; });
      place(menu);
    });
    for (const item of menu.querySelectorAll<HTMLElement>('.menu__item')) on(item, 'click', () => { menu.open = false; });
  }

  on(root, 'keydown', (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    const opened = open();
    if (opened.length === 0) return;
    closeAll();
    opened[0].querySelector<HTMLElement>('summary')?.focus();
    event.stopImmediatePropagation(); // Escape closes the menu first; it must not also clear the selection
    event.preventDefault();
  });
  on(root, 'click', (event: MouseEvent) => {
    const target = event.target as Node | null;
    for (const menu of open()) if (!target || !menu.contains(target)) menu.open = false;
  });
  on(window, 'resize', reposition);
  on(window, 'scroll', (event: Event) => {
    const target = event.target as Node | null;
    if (target && target.nodeType === 1 && menus.some((m) => m.open && panelOf(m)?.contains(target))) return;
    reposition();
  }, true);

  return {
    setCurrentSample(name) {
      for (const menu of menus) {
        for (const button of menu.querySelectorAll<HTMLElement>('[data-sample]')) {
          const current = name !== null && button.dataset.sample === name;
          if (current) button.setAttribute('aria-current', 'true');
          else button.removeAttribute('aria-current');
          button.classList.toggle('is-current', current);
          const mark = button.querySelector('.menu__mark');
          if (current && !mark) {
            const m = button.ownerDocument.createElement('b');
            m.className = 'menu__mark';
            m.setAttribute('aria-hidden', 'true');
            m.textContent = '\u2713 ';
            button.prepend(m);
          } else if (!current && mark) mark.remove();
        }
      }
    },
    reposition,
    closeAll,
    dispose() { listeners.forEach((off) => off()); listeners.length = 0; },
  };
}
