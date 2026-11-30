import indexHtml from '../index.html?raw';
import css from './style.css?raw';
import { describe, expect, it } from 'vitest';

function rule(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(re)].map((m) => m[1]).join(' ');
}

describe('workspace layout CSS', () => {
  it('places the four regions in named grid areas', () => {
    expect(rule('.app')).toContain('grid-template-areas: "top" "summary" "tabs" "work"');
    expect(rule('.topbar')).toContain('grid-area: top');
    expect(rule('.summary')).toContain('grid-area: summary');
    expect(rule('.mobile-tabs')).toContain('grid-area: tabs');
    expect(rule('.workspace')).toContain('grid-area: work');
  });
  it('gives the work row the remaining height', () => {
    expect(rule('.app')).toContain('minmax(0, 1fr)');
  });
  it('lets every element of the sizing chain shrink', () => {
    for (const s of ['.workspace', '.panel', '.tree', '.tabpanel']) {
      expect(rule(s), s).toContain('min-height: 0');
    }
    for (const s of ['.app', '.workspace', '.panel']) expect(rule(s), s).toContain('min-width: 0');
  });
  it('keeps a bounded minimum for the viewer', () => {
    expect(rule('.viewer-pane')).toContain('min-height: 15rem');
  });
  it('scrolls only the tree and the tab panel', () => {
    expect(rule('.tree')).toContain('overflow: auto');
    expect(rule('.tabpanel')).toContain('overflow: auto');
    expect(rule('.panel')).toContain('overflow: hidden');
  });
});

describe('optimize strip layout', () => {
  it('contains its absolutely positioned descendants (.sr-only labels) in the scrolling strip body, so they never extend the page', () => {
    // Without a positioned ancestor the .sr-only spans of the proof list escaped the strip's scroll box and grew the page by 57 px
    // when the Original was shown, which added a scrollbar and narrowed the viewer canvas.
    expect(rule('.sr-only')).toContain('position: absolute');
    expect(rule('.strip__body')).toContain('overflow: auto');
    expect(rule('.strip__body')).toContain('position: relative');
  });
  it('adds a fifth grid area and an auto row below the workspace, with no leftover optimize row', () => {
    expect(rule('.app')).toContain('grid-template-areas: "top" "summary" "tabs" "work" "strip"');
    expect(rule('.app')).toContain('grid-template-rows: auto auto auto minmax(0, 1fr) auto;');
    expect(rule('.strip')).toContain('grid-area: strip');
    expect(rule('.strip')).toContain('min-width: 0');
  });
  it('caps the strip body at a fixed budget and scrolls inside it, so the viewer is never squeezed', () => {
    const body = rule('.strip__body');
    expect(body).toContain('max-height: var(--strip-max)');
    expect(body).toContain('overflow: auto');
    expect(body).toContain('min-height: 0');
  });
  it('caps the whole strip (borders included) at --strip-max, not just its body', () => {
    expect(rule('.strip')).toContain('max-height: var(--strip-max)');
    expect(rule('.strip')).toContain('display: flex');
  });
  it('keeps the inspector and tree as the only other scroll containers', () => {
    expect(rule('.panel')).toContain('overflow: hidden');
    expect(rule('.tabpanel')).toContain('overflow: auto');
  });
});
describe('viewport overlay clearance', () => {
  it('lifts the axis gizmo and selection label above two rows of viewport actions (6.5rem) so they never cover the Frame buttons when the row wraps', () => {
    expect(rule('.axis-gizmo')).toContain('bottom: 6.5rem');
    expect(rule('.selection-label')).toContain('bottom: 6.5rem');
  });
});

describe('reference visual pass', () => {
  it('defines the strip budget token on .strip', () => {
    expect(rule('.strip')).toContain('--strip-max: calc(2.75rem + clamp(8rem, 28dvh, 18rem))');
  });
  it('keeps the viewer minimum height at 15rem', () => {
    expect(rule('.viewer-pane')).toContain('min-height: 15rem');
  });
  it('defines the amber tokens and uses them for the primary button', () => {
    expect(css).toMatch(/--amber:\s*#f28c28/i);
    expect(css).toContain('--amber-ink:');
    const primary = rule('.btn--primary');
    expect(primary).toContain('background: var(--amber)');
    expect(primary).toContain('color: var(--amber-ink)');
  });
  it('uses a dark header on the top bar', () => {
    expect(rule('.topbar')).toContain('background: var(--header)');
  });
});

describe('editor lives in the Edit tab (no dock)', () => {
  const html = indexHtml;
  it('has no dock in the markup or the styles', () => {
    expect(html).not.toContain('editor-dock');
    expect(css).not.toContain('editor-dock');
    expect(css).not.toContain('data-dock-open');
  });
  it('has no fourth column and no 1405 px rule', () => {
    expect(css).not.toContain('1405');
    expect(css).not.toContain('minmax(801px');
    expect(rule('.workspace')).toMatch(/grid-template-columns:\s*clamp\([^)]*\) minmax\(0, 1fr\) clamp\([^)]*\);/);
  });
  it('keeps the viewer stage shrinking and the viewer minimum unchanged', () => {
    expect(rule('.viewer-stage')).toContain('flex: 1 1 0');
    expect(rule('.viewer-pane')).toContain('min-height: 15rem');
  });
  it('scrolls #panel-edit inside the bounded tab panel and keeps the footer sticky', () => {
    expect(rule('.tabpanel')).toContain('min-height: 0');
    expect(rule('.tabpanel')).toContain('overflow: auto');
    expect(rule('.panel--inspector')).toContain('overflow: hidden');
    expect(rule('#panel-edit')).toContain('overflow-y: auto');
    expect(rule('#panel-edit')).toContain('min-height: 0');
    expect(rule('#panel-edit[hidden]')).toContain('display: none');
    expect(rule('.editor-panel__footer')).toContain('position: sticky');
    expect(rule('.editor-panel__footer')).toContain('bottom: 0');
  });
  it('never changes the page height or the optimize strip budget while editing', () => {
    expect(css).not.toMatch(/:has\(\.viewer-pane\[[^\]]*\]\)/);
    expect(rule('.strip')).toContain('--strip-max: calc(2.75rem + clamp(8rem, 28dvh, 18rem))');
  });
});

describe('layout at 390, 768, 1024 and 1280 px', () => {
  it('390 px: nothing in the header actions or the Edit tab can widen the page (no horizontal scroll)', () => {
    const tabs = css.slice(css.indexOf('@media (max-width: 1024px) {'));
    expect(tabs).toMatch(/\.menu \{[^}]*min-width: 0/);
    expect(tabs).toContain('.topbar__actions > * { min-width: 0; }');
    expect(tabs).toContain('.topbar { max-width: 100%; box-sizing: border-box; }');
    const edit = /#panel-edit \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(edit).toContain('overflow-x: hidden');
    expect(edit).toContain('min-width: 0');
  });
  it('keeps the Export label on one line in the tab layout, so the header does not grow while editing', () => {
    const tabs = css.slice(css.indexOf('@media (max-width: 1024px) {'));
    const r = /\.topbar__actions #export-btn \{([^}]*)\}/.exec(tabs)?.[1] ?? '';
    expect(r).toContain('white-space: nowrap');
    expect(r).toContain('overflow: hidden');
    expect(r).toContain('text-overflow: ellipsis');
    expect(r).toContain('min-width: 0');
  });
  it('390, 768 and 1024 px use the tab layout; the Findings tab shows the inspector with the Edit tab inside', () => {
    const tabs = css.slice(css.indexOf('@media (max-width: 1024px) {'));
    expect(tabs).toContain('.workspace > * { display: none; }');
    expect(tabs).toContain('.workspace[data-mobile-tab="inspector"] > .panel--inspector { display: flex; min-height: 60vh; }');
    expect(tabs).toContain('.workspace[data-mobile-tab="viewer"] > .viewer-pane { display: flex; height: 72dvh; min-height: 26rem; }');
  });
  it('1280 px keeps three columns with the inspector in the right column', () => {
    const cols = /grid-template-columns:\s*([^;]+);/.exec(rule('.workspace'))![1];
    const [left, right] = [...cols.matchAll(/clamp\([^)]*\)/g)].map((m) => m[0]);
    const clampMax = (e: string) => parseFloat(e.split(',')[2]) * 16;
    const clampMin = (e: string) => parseFloat(/clamp\(([^,]*)/.exec(e)![1]) * 16;
    const viewerMin = 1280 - 24 - 24 - clampMax(left) - clampMax(right);
    expect(viewerMin).toBeGreaterThanOrEqual(480);
    expect(1025 - 48 - clampMin(left) - clampMin(right)).toBeGreaterThanOrEqual(480);
  });
});

describe('responsive breakpoint (single 1024 px tier)', () => {
  const clampArgs = (s: string): string[] => {
    const m = /clamp\(([^)]*)\)/.exec(s);
    if (!m) throw new Error('no clamp in ' + s);
    return m[1].split(',').map((p) => p.trim());
  };
  const px = (v: string, vw: number): number =>
    v.endsWith('rem') ? parseFloat(v) * 16 : v.endsWith('vw') ? (parseFloat(v) * vw) / 100 : parseFloat(v);
  const clampPx = (expr: string, vw: number): number => {
    const [lo, mid, hi] = clampArgs(expr).map((v) => px(v, vw));
    return Math.min(Math.max(mid, lo), hi);
  };

  it('uses the tab layout at max-width 1024px and no rule still uses 899px for the workspace tabs', () => {
    expect(css).toContain('@media (max-width: 1024px) {\n  .app { height: auto');
    const tabs = css.slice(css.indexOf('@media (max-width: 1024px) {'));
    expect(tabs).toContain('.mobile-tabs { display: flex;');
    expect(tabs).toContain('.workspace > * { display: none; }');
    for (const m of css.matchAll(/@media[^{]*899px[^{]*\{[^\n]*/g)) {
      expect(m[0]).not.toMatch(/mobile-tabs|\.workspace|\.viewer-pane|\.panel/);
    }
    expect(css).not.toMatch(/\.mobile-tabs[^\n]*\n?[^\n]*899px/);
  });
  it('keeps no 1180 tier', () => {
    expect(css).not.toContain('1180');
  });
  it('has three workspace columns above 1024px that leave the viewer at least 480px at 1025px', () => {
    const cols = /grid-template-columns:\s*([^;]+);/.exec(rule('.workspace'))![1];
    expect(cols).toMatch(/^clamp\([^)]*\) minmax\(0, 1fr\) clamp\([^)]*\)$/);
    const [left, right] = [...cols.matchAll(/clamp\([^)]*\)/g)].map((m) => m[0]);
    const vw = 1025;
    const gaps = 2 * 12;
    const padding = 2 * 12;
    const viewer = vw - padding - gaps - clampPx(left, vw) - clampPx(right, vw);
    expect(viewer).toBeGreaterThanOrEqual(480);
    // even at the clamp minimums the columns never exceed what 1025 px allows
    const minViewer = vw - padding - gaps - clampArgs(left).map((v) => px(v, vw))[0] - clampArgs(right).map((v) => px(v, vw))[0];
    expect(minViewer).toBeGreaterThanOrEqual(480);
  });
  it('keeps the top bar on one line from 1025px', () => {
    expect(css).toMatch(/@media \(min-width: 1025px\) \{[^@]*\.topbar \{ flex-wrap: nowrap; \}/);
  });
  it('has no dock breakpoints: only the tab layout at 1024 px and the three columns above it', () => {
    expect(css).not.toMatch(/@media \(min-width: 1405px\)/);
    expect(css).not.toMatch(/@media \(min-width: 1025px\) \{[^@]*\.summary \{ display: none/);
    expect(css).not.toMatch(/@media \(max-width: 1404px\)|@media \(min-width: 1181px\)/);
  });
  it('keeps the optimize strip in the flow in the narrow layout', () => {
    const narrow = css.slice(css.indexOf('@media (max-width: 1024px) {'), css.indexOf('@media (prefers-reduced-motion'));
    expect(narrow).not.toMatch(/\.strip\s*\{[^}]*display:\s*none/);
    expect(narrow).toContain('.strip, .strip__body { max-height: none; }');
    expect(css).not.toMatch(/> \.strip \{ display: none/);
  });
});
