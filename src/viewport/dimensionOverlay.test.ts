// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DimensionOverlay } from './dimensionOverlay';
import type { Vec3 } from './dimensions';

const BOUNDS = { min: [-0.3, 0, -0.3], max: [0.3, 0.74, 0.3] };
// A simple orthographic-like projection of a tilted view, 1 m = 300 px, centred in an 800x600 viewport.
const project = (p: Vec3) => ({ x: 400 + (p[0] - p[2] * 0.5) * 300, y: 420 - (p[1] + (p[0] + p[2]) * 0.2) * 300, visible: true });
const frame = { project, camera: [3, 2, 3] as Vec3, width: 800, height: 600 };

function mount() {
  const host = document.createElement('div');
  const chip = document.createElement('div');
  document.body.append(host, chip);
  return { host, chip, overlay: new DimensionOverlay(host, chip) };
}

describe('DimensionOverlay', () => {
  it('keeps the layer decorative and non-interactive for assistive technology', () => {
    const { host } = mount();
    expect(host.getAttribute('aria-hidden')).toBe('true');
    expect(host.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
  });
  it('draws five lines and one label per planned axis', () => {
    const { host, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.update(frame);
    const groups = host.querySelectorAll('g.dim');
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) expect(g.querySelectorAll('line')).toHaveLength(5);
    expect([...host.querySelectorAll('.bounds-label')].every((l) => /^[HWD] \d\.\d{3} m$/.test(l.textContent ?? ''))).toBe(true);
  });
  it('writes the DOM only when the plan changes', () => {
    const { host, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.update(frame);
    let mutations = 0;
    const obs = new MutationObserver((records) => { mutations += records.length; });
    obs.observe(host, { attributes: true, childList: true, subtree: true, characterData: true });
    for (let i = 0; i < 5; i++) overlay.update(frame);
    return Promise.resolve().then(() => {
      expect(obs.takeRecords().length + mutations).toBe(0);
      obs.disconnect();
    });
  });
  it('the Bounds toggle state survives new bounds', () => {
    const { host, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.setVisible(false);
    overlay.setBounds({ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] });
    overlay.update(frame);
    expect([...host.querySelectorAll('.bounds-label')].every((l) => (l as HTMLElement).hidden)).toBe(true);
    overlay.setVisible(true);
    overlay.update(frame);
    expect([...host.querySelectorAll('.bounds-label')].some((l) => !(l as HTMLElement).hidden)).toBe(true);
  });
  it('shows omitted axes in the readout chip and keeps the chip in layout when empty', () => {
    const { chip, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.update({ ...frame, project: () => ({ x: NaN, y: NaN, visible: false }) });
    expect(chip.textContent).toContain('H 0.740 m');
    expect(chip.style.visibility).toBe('visible');
    overlay.update(frame);
    overlay.setBounds(null);
    expect(chip.textContent).toBe('');
    expect(chip.style.display).not.toBe('none');
    expect(chip.style.visibility).toBe('hidden');
  });
  const shown = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.bounds-label')].filter((l) => !l.hidden).map((l) => l.textContent![0]).sort();
  it('defaults to the height label only', () => {
    const { host, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.update(frame);
    expect(shown(host)).toEqual(['H']);
  });
  it('setMode switches between all three labels and none', () => {
    const { host, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.setMode('all');
    overlay.update(frame);
    expect(shown(host)).toEqual(['D', 'H', 'W']);
    overlay.setMode('off');
    overlay.update(frame);
    expect(shown(host)).toEqual([]);
    overlay.setMode('height');
    overlay.update(frame);
    expect(shown(host)).toEqual(['H']);
  });
  it('lists only visible axes in the readout chip', () => {
    const { chip, overlay } = mount();
    const hidden = { ...frame, project: () => ({ x: NaN, y: NaN, visible: false }) };
    overlay.setBounds(BOUNDS);
    overlay.update(hidden);
    expect(chip.textContent).toContain('H 0.740 m');
    expect(chip.textContent).not.toMatch(/[WD] \d/);
    overlay.setMode('all');
    overlay.update(hidden);
    expect(chip.textContent).toMatch(/W \d/);
    expect(chip.textContent).toMatch(/D \d/);
  });
  it('removes everything on dispose', () => {
    const { host, overlay } = mount();
    overlay.setBounds(BOUNDS);
    overlay.update(frame);
    overlay.dispose();
    expect(host.querySelector('svg')).toBeNull();
    expect(host.querySelector('.bounds-label')).toBeNull();
  });
});