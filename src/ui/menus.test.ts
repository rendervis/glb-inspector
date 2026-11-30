// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { wireMenus, type MenuController } from './menus';

const HTML = `
<details class="menu" id="samples-menu"><summary class="btn">Samples</summary>
  <div class="menu__panel">
    <button type="button" class="menu__item" data-sample="a.glb">A<span>first</span></button>
    <button type="button" class="menu__item" data-sample="b.glb">B<span>second</span></button>
  </div></details>
<details class="menu" id="export-menu"><summary id="export-btn" class="btn">Export</summary>
  <div class="menu__panel"><button type="button" class="menu__item" data-export="json">JSON</button></div></details>
<div id="outside">elsewhere</div>`;

let ctl: MenuController;
const samples = () => document.getElementById('samples-menu') as HTMLDetailsElement;
const exp = () => document.getElementById('export-menu') as HTMLDetailsElement;
const panel = (m: HTMLElement) => m.querySelector('.menu__panel') as HTMLElement;
const openMenu = (m: HTMLDetailsElement) => { m.open = true; m.dispatchEvent(new Event('toggle')); };

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} } as DOMRect;
}

beforeEach(() => {
  document.body.innerHTML = HTML;
  Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
  Object.defineProperty(document.documentElement, 'clientWidth', { value: 1000, configurable: true });
  document.querySelectorAll('summary').forEach((s) => { s.getBoundingClientRect = () => rect(900, 10, 80, 30); });
  document.querySelectorAll<HTMLElement>('.menu__panel').forEach((p) => { p.getBoundingClientRect = () => rect(0, 0, 300, 200); });
  ctl = wireMenus([samples(), exp()]);
});
afterEach(() => ctl.dispose());

describe('menus', () => {
  it('applies fixed placement, max-height and max-width inline when opened', () => {
    openMenu(samples());
    const s = panel(samples()).style;
    expect(s.position).toBe('fixed');
    expect(s.left).toBe('680px'); // right-aligned to the trigger: 900 + 80 - 300
    expect(s.top).toBe('46px');
    expect(s.maxHeight).not.toBe('');
    expect(s.maxWidth).toBe('984px');
  });

  it('re-places an open menu on resize', () => {
    openMenu(samples());
    document.querySelector('#samples-menu summary')!.getBoundingClientRect = () => rect(500, 10, 80, 30);
    window.dispatchEvent(new Event('resize'));
    expect(panel(samples()).style.left).toBe('280px');
  });

  it('closes on Escape and returns focus to the trigger', () => {
    openMenu(exp());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(exp().open).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('export-btn'));
  });

  it('Escape with no menu open is left to other handlers', () => {
    let seen = false;
    document.addEventListener('keydown', () => { seen = true; });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(seen).toBe(true);
  });

  it('Escape that closes a menu does not reach later handlers', () => {
    let seen = false;
    document.addEventListener('keydown', () => { seen = true; });
    openMenu(samples());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(seen).toBe(false);
  });

  it('closes on an outside click but not on a click inside', () => {
    openMenu(samples());
    panel(samples()).click();
    expect(samples().open).toBe(true);
    document.getElementById('outside')!.click();
    expect(samples().open).toBe(false);
  });

  it('closes after choosing an item', () => {
    openMenu(exp());
    (exp().querySelector('[data-export]') as HTMLElement).click();
    expect(exp().open).toBe(false);
  });

  it('opening one menu closes the other', () => {
    openMenu(samples());
    openMenu(exp());
    expect(samples().open).toBe(false);
  });

  it('marks exactly the current sample with aria-current and a visible mark', () => {
    ctl.setCurrentSample('b.glb');
    const [a, b] = [...document.querySelectorAll<HTMLElement>('[data-sample]')];
    expect(a.hasAttribute('aria-current')).toBe(false);
    expect(b.getAttribute('aria-current')).toBe('true');
    expect(b.querySelector('.menu__mark')?.textContent).toContain('\u2713');
    ctl.setCurrentSample(null);
    expect(document.querySelectorAll('[aria-current]').length).toBe(0);
    expect(document.querySelectorAll('.menu__mark').length).toBe(0);
  });

  it('property: after any sequence of selections only the last is current', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom('a.glb', 'b.glb', null, 'zzz.glb'), { minLength: 1 }), (seq) => {
      for (const n of seq) ctl.setCurrentSample(n);
      const last = seq[seq.length - 1];
      const marked = [...document.querySelectorAll<HTMLElement>('[aria-current="true"]')].map((e) => e.dataset.sample);
      expect(marked).toEqual(last === 'a.glb' || last === 'b.glb' ? [last] : []);
    }));
  });
});
