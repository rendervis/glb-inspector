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
