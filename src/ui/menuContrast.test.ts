import { describe, expect, it } from 'vitest';

import raw from '../style.css?raw';

const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

const vars = new Map<string, string>();
for (const m of css.slice(0, css.indexOf('}')).matchAll(/(--[\w-]+):\s*([^;]+);/g)) vars.set(m[1]!, m[2]!.trim());

/** Declarations of the single rule whose selector is exactly `selector`. */
function declarations(selector: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = m[1]!.split(',').map((s: string) => s.trim());
    if (!selectors.includes(selector)) continue;
    for (const d of m[2]!.matchAll(/([\w-]+):\s*([^;]+);?/g)) out.set(d[1]!, d[2]!.trim());
  }
  return out;
}

function colour(value: string): [number, number, number] {
  const v = /^var\((--[\w-]+)\)$/.exec(value);
  if (v) return colour(vars.get(v[1]!) ?? '');
  let hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1];
  if (!hex) throw new Error(`Unresolvable colour: ${value}`);
  if (hex.length === 3) hex = [...hex].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(hex!.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(fg: string, bg: string): number {
  const a = luminance(colour(fg));
  const b = luminance(colour(bg));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const base = declarations('.menu__item');
const pick = (sel: string, prop: string, fallback: string): string => declarations(sel).get(prop) ?? fallback;

const states: Array<[string, string, string]> = [
  ['panel', pick('.menu__panel', 'color', ''), pick('.menu__panel', 'background', '')],
  ['normal', base.get('color') ?? '', base.get('background') ?? ''],
  ['normal description', pick('.menu__item span', 'color', ''), base.get('background') ?? ''],
  ['hover', pick('.menu__item:hover', 'color', ''), pick('.menu__item:hover', 'background', '')],
  ['hover description', pick('.menu__item:hover span', 'color', ''), pick('.menu__item:hover', 'background', '')],
  ['focus-visible', pick('.menu__item:focus-visible', 'color', ''), pick('.menu__item:focus-visible', 'background', '')],
  ['focus-visible description', pick('.menu__item:focus-visible span', 'color', ''), pick('.menu__item:focus-visible', 'background', '')],
  ['current', pick('.menu__item[aria-current="true"]', 'color', ''), pick('.menu__item[aria-current="true"]', 'background', '')],
  ['current description', pick('.menu__item[aria-current="true"] span', 'color', ''), pick('.menu__item[aria-current="true"]', 'background', '')],
  ['current (.is-current)', pick('.menu__item.is-current', 'color', ''), pick('.menu__item.is-current', 'background', '')],
  // The mark inherits the current item's text colour (asserted below), so it is measured with that colour.
  ['current mark', declarations('.menu__mark').get('color') === 'inherit' ? pick('.menu__item[aria-current="true"]', 'color', '') : '', pick('.menu__item[aria-current="true"]', 'background', '')],
  ['disabled', pick('.menu__item:disabled', 'color', ''), pick('.menu__item:disabled', 'background', '')],
];

describe('menu colours', () => {
  it.each(states)('%s text/background pair has contrast of at least 4.5:1', (_name, fg, bg) => {
    expect(fg, 'explicit text colour').not.toBe('');
    expect(bg, 'explicit background colour').not.toBe('');
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('panel is fixed, scrolls vertically and caps its height', () => {
    const panel = declarations('.menu__panel');
    expect(panel.get('position')).toBe('fixed');
    expect(panel.get('overflow-y')).toBe('auto');
    expect(panel.has('max-height')).toBe(true);
  });

  it('keeps the stylesheet LF-only, BOM-free and starting with :root', () => {
    expect(raw.startsWith(':root')).toBe(true);
    expect(raw).not.toContain('\r');
  });
});
