// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { buildLoungeChairGlb } from '../scripts/fixtures.mjs';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { decodePng } from '../scripts/pngTools.mjs';
import { measureGlb } from './analysis/measure';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import { runKhronosValidator } from './analysis/validatorAdapter';
import type { InspectorState } from './controller';
import { buildInspection, type AnalysisState, type Inspection } from './inspection';
import { destinationForInspection } from './inspectionContext';
import { profileById } from './profiles/data';
import { verdictHeadline, scopeNote } from './profiles/verdictFor';
import { emptySceneIndex } from './sceneIndex';
import { DEFAULT_BUDGETS } from './settings';
import { parsedOf } from './testUtils';
import { InspectorView } from './ui/inspectorView';
import { deriveStripModel } from './ui/optimizeStripModel';
import { renderOptimizeStrip } from './ui/optimizeStrip';
import { done, stripState, verification, KEY } from './ui/stripTestKit';
import { DEFAULT_STRIP_OPTIONS, optionsKey } from './optimize/stripOptions';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };
async function setup(kind: 'done' | 'running' = 'done') {
  const buffer = toArrayBuffer(buildLoungeChairGlb());
  const scene = new Group();
  const state: InspectorState = { status: 'ready', fileName: 'chair.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index: emptySceneIndex() }, buffer };
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  const analysis: AnalysisState = kind === 'done' ? { status: 'done', measurements } : { status: 'running', stage: 'x', fraction: 0.1 };
  const inspect = (id: 'amazon' | 'custom') => buildInspection({ state, analysis, budgets: DEFAULT_BUDGETS, source: sourceModelFor(buffer), ...(id === 'custom' ? {} : { destination: { profile: profileById(id), label: 'Amazon' } }) })!;
  return { inspect, analysis };
}
const groupOf = (i: Inspection) => i.checks.filter((c) => c.group.startsWith('Destination'));

describe('destination checks in the inspection', () => {
  it('Amazon on the lounge chair is not accepted and the failing rules are warnings or review items', async () => {
    const { inspect } = await setup();
    const i = inspect('amazon');
    expect(i.verdict?.status).toBe('not-accepted');
    const group = groupOf(i);
    expect(group).toHaveLength(profileById('amazon').rules.length);
    expect(group.every((c) => c.group === 'Destination: Amazon' && c.id.startsWith('destination:'))).toBe(true);
    const failed = i.verdict!.results.filter((r) => r.status === 'fail');
    expect(failed.length).toBeGreaterThan(0);
    for (const r of failed) {
      const c = group.find((x) => x.id === `destination:${r.ruleId}`)!;
      expect(c.status).toBe('issues');
      expect(c.findings[0]).toMatchObject({ severity: r.kind === 'required' ? 'warning' : 'review', title: r.label });
      expect(c.findings[0]!.evidence).toMatchObject({ value: r.value, limit: r.limit, kind: r.kind });
    }
    for (const r of i.verdict!.results.filter((x) => x.status === 'unknown')) expect(group.find((x) => x.id === `destination:${r.ruleId}`)).toMatchObject({ status: 'not-checked', reason: r.reason });
  });
  it('Custom has no destination group and no verdict', async () => {
    const { inspect } = await setup();
    const i = inspect('custom');
    expect(groupOf(i)).toHaveLength(0);
    expect(i.verdict).toBeUndefined();
  });
  it('Custom based on Amazon keeps the Amazon rules, with the edited live budgets', async () => {
    const { inspect } = await setup();
    const base = inspect('amazon');
    const edited = { ...DEFAULT_BUDGETS, maxMaterials: 1, maxTriangles: 50 };
    const dest = destinationForInspection({ id: 'custom', basedOn: 'amazon' })!;
    const buffer = toArrayBuffer(buildLoungeChairGlb());
    const scene = new Group();
    const state: InspectorState = { status: 'ready', fileName: 'chair.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index: emptySceneIndex() }, buffer };
    const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
    const i = buildInspection({ state, analysis: { status: 'done', measurements }, budgets: edited, source: sourceModelFor(buffer), destination: dest })!;
    const group = groupOf(i);
    expect(group).toHaveLength(profileById('amazon').rules.length);
    expect(group.every((c) => c.group === 'Destination: Custom (based on Amazon)')).toBe(true);
    const limitOf = (insp: Inspection, id: string) => insp.verdict!.results.find((r) => r.ruleId === id)!.limit;
    const toolRules = profileById('amazon').rules.filter((r) => r.source === 'tool-recommendation' && (r.id === 'materials-max' || r.id === 'triangles-max'));
    expect(toolRules.length).toBeGreaterThan(0);
    for (const r of toolRules) expect(limitOf(i, r.id)).not.toBe(limitOf(base, r.id));
    if (toolRules.some((r) => r.id === 'materials-max')) expect(limitOf(i, 'materials-max')).toBe('1 material');
  });
  it('is pending while the analysis runs', async () => {
    const { inspect } = await setup('running');
    const i = inspect('amazon');
    expect(groupOf(i).every((c) => c.status === 'pending')).toBe(true);
    expect(i.verdict).toBeUndefined();
  });
});

describe('verdict wording and display', () => {
  it('words each state', async () => {
    const { inspect } = await setup();
    const v = inspect('amazon').verdict!;
    expect(verdictHeadline(v, 'Amazon')).toMatch(/^Amazon: Not accepted \(\d+ required rules? failed\)$/);
    expect(verdictHeadline({ ...v, status: 'accepted-with-warnings' }, 'Amazon')).toBe('Amazon: Accepted with warnings');
    expect(verdictHeadline({ ...v, status: 'accepted' }, 'Amazon')).toBe('Amazon: Accepted');
    expect(scopeNote(v)).toBe(`This result covers only the requirements checked here, from the published rules read on ${v.rulesRead}.`);
    expect(scopeNote({ ...v, rulesRead: null })).toContain('this tool\u2019s recommendations');
  });
  it('the Issues tab starts with the result label, destination, reasons and scope note', async () => {
    const { inspect, analysis } = await setup();
    const root = document.createElement('aside');
    document.body.append(root);
    const view = new InspectorView(root, { onSelect: vi.fn(), onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
    const inspection = inspect('amazon');
    view.update({ inspection, source: null, selected: null, analysis, previewAvailable: true });
    const box = root.querySelector('[data-verdict]')!;
    expect(box.getAttribute('data-verdict')).toBe('not-accepted');
    expect(box.getAttribute('data-result')).toBe('needs-corrections');
    expect(box.querySelector('.verdict__line')?.textContent).toBe('Needs corrections');
    expect(box.textContent).toContain('Destination: Amazon');
    expect(box.querySelectorAll('.verdict__reasons li').length).toBeGreaterThan(0);
    expect(box.textContent).toContain('This result covers only the requirements checked here');
    expect(box.querySelector('.badge--pass')).toBeNull();
    view.update({ inspection: inspect('custom'), source: null, selected: null, analysis, previewAvailable: true });
    expect(root.querySelector('[data-verdict]')).toBeNull();
  });
  const render = async (patch: (i: Inspection) => Inspection, onSelect = vi.fn()) => {
    const { inspect, analysis } = await setup();
    const root = document.createElement('aside');
    document.body.append(root);
    const view = new InspectorView(root, { onSelect, onCancelAnalysis: vi.fn(), onRetryAnalysis: vi.fn() });
    view.update({ inspection: patch(inspect('amazon')), source: null, selected: null, analysis, previewAvailable: true });
    return root;
  };
  it('shows all three labels with their keys and tones', async () => {
    const meets = await render((i) => ({ ...i, verdict: { ...i.verdict!, status: 'accepted', results: i.verdict!.results.filter((r) => r.status === 'pass') } }));
    expect(meets.querySelector('[data-result]')?.getAttribute('data-result')).toBe('meets');
    expect(meets.querySelector('.verdict__line')?.textContent).toBe('Meets the checked requirements');
    expect(meets.querySelector('.verdict__line .badge--pass')).not.toBeNull();
    const incomplete = await render((i) => ({ ...i, verdict: { ...i.verdict!, status: 'cannot-tell', results: i.verdict!.results.filter((r) => r.status !== 'fail').map((r, n) => (n === 0 ? { ...r, status: 'unknown' as const, reason: 'No data.' } : r)) } }));
    expect(incomplete.querySelector('[data-result]')?.getAttribute('data-result')).toBe('incomplete');
    expect(incomplete.querySelector('.verdict__line')?.textContent).toBe('Incomplete check');
    expect(incomplete.querySelector('.verdict__line .badge--pass')).toBeNull();
    expect(incomplete.querySelector('.verdict__reasons')?.textContent).toContain('could not be checked');
  });
  it('lists each failed rule with value, limit and source, and marks advice', async () => {
    const root = await render((i) => i);
    const texts = [...root.querySelectorAll('.verdict__reasons li')].map((li) => li.textContent ?? '');
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((t) => /\[.+\]$/.test(t))).toBe(true);
    for (const li of root.querySelectorAll('.verdict__reasons li[data-advisory="true"]')) expect(li.textContent).toMatch(/^Advice: /);
  });
  it('never shows a success style when the validator reports errors', async () => {
    const root = await render((i) => ({ ...i, verdict: { ...i.verdict!, status: 'accepted', results: [] }, validator: { ...i.validator!, numErrors: 2, errorOccurrences: ['ACCESSOR_X@/a', 'ACCESSOR_X@/b'] } }));
    expect(root.querySelector('[data-result]')?.getAttribute('data-result')).toBe('needs-corrections');
    expect(root.querySelector('.badge--pass')).toBeNull();
    expect(root.querySelector('.verdict__reasons')?.textContent).toContain('ACCESSOR_X: 2 errors');
  });
  it('makes a reason with an object target a button that opens the card and locates', async () => {
    const onSelect = vi.fn();
    const target = { kind: 'node' as const, node: 0, label: 'Node 0' };
    const root = await render((i) => ({ ...i, checks: i.checks.map((ch) => ({ ...ch, findings: ch.findings.map((f, n) => (f.id.startsWith('destination:') && n === 0 ? { ...f, targets: [target] } : f)) })) }), onSelect);
    const btn = root.querySelector<HTMLButtonElement>('.verdict__reasons button[data-reason-for]')!;
    expect(btn).not.toBeNull();
    btn.click();
    expect(onSelect).toHaveBeenCalledWith(target, true);
    const card = root.querySelector(`[data-finding-id="${btn.dataset.reasonFor}"]`)!;
    expect(card.classList.contains('finding--open')).toBe(true);
    expect(root.querySelectorAll('.verdict__reasons li').length).toBeGreaterThan(root.querySelectorAll('.verdict__reasons button').length - 1);
  });
  it('keeps a reason as text when no object target exists', async () => {
    const root = await render((i) => ({ ...i, checks: i.checks.map((ch) => ({ ...ch, findings: ch.findings.map((f) => (f.id.startsWith('destination:') ? { ...f, targets: [{ kind: 'file' as const, label: 'Whole file' }] } : f)) })) }));
    expect(root.querySelector('.verdict__reasons button')).toBeNull();
  });
});

describe('verdicts in the strip result', () => {
  it('shows Original and Copy status for a profile, and nothing without verdicts', async () => {
    const { inspect } = await setup();
    const original = inspect('amazon').verdict!;
    const copy = { ...original, status: 'accepted' as const };
    const key = optionsKey(DEFAULT_STRIP_OPTIONS, KEY);
    const model = (verdicts?: { original: typeof original; copy: typeof original | null }) => deriveStripModel(stripState({ state: done(verification(2000, 1000)), copyKey: key, ...(verdicts ? { verdicts } : {}) }));
    expect(model({ original, copy }).result?.verdictLine).toBe('Original: Needs corrections \u2192 Copy: Meets the checked requirements');
    expect(model({ original, copy: null }).result?.verdictLine).toBe('Original: Needs corrections \u2192 Copy: not checked');
    expect(model().result?.verdictLine).toBeNull();
    const root = document.createElement('div');
    renderOptimizeStrip(root, model({ original, copy }), { onCleanup: vi.fn(), onBudgetFloor: vi.fn(), onEditBudgets: vi.fn(), onPreview: vi.fn(), onCancel: vi.fn(), onDownload: vi.fn(), onVariant: vi.fn(), onAdvancedToggle: vi.fn(), onOptions: vi.fn(), onMax: vi.fn(), onDiscard: vi.fn() });
    expect(root.querySelector('#opt-verdict')?.textContent).toBe('Original: Needs corrections \u2192 Copy: Meets the checked requirements');
  });
});