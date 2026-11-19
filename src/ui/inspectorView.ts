// The right-hand inspector: Issues / Materials / Textures. Errors and warnings come first; passed checks are collapsed.
import type { SourceModel } from '../analysis/source';
import { targetKey } from '../analysis/targets';
import type { CheckResult, Finding, Severity, Target, TextureMetric } from '../analysis/types';
import type { AnalysisState, Inspection } from '../inspection';
import { formatBytes } from '../sizeCheck';
import { clear, el } from './dom';
import { buildCardModel, formatEvidence } from './issueActions';

export interface InspectorContext {
  inspection: Inspection | null;
  source: SourceModel | null;
  selected: Target | null;
  analysis: AnalysisState;
  /** False when no 3D preview exists (blocked, invalid or failed load): locating an object is then not possible. */
  previewAvailable: boolean;
  /** True while the optimized copy is on screen: every panel here still describes the original file, and says so. */
  showingCopy?: boolean;
}

export const ORIGINAL_CONTEXT_NOTE = 'Findings for the original file. The optimized copy is not described here; its measured results are in Reduce file size, and Export saves the original\u2019s report.';

export interface InspectorCallbacks {
  onSelect(target: Target, frame: boolean): void;
  onCancelAnalysis(): void;
  onRetryAnalysis(): void;
  /** Reveal the resize settings in the optimize strip. */
  onRevealResize?(): void;
  /** Select the target and switch to the Normals view. */
  onInspectNormals?(target: Target): void;
}

type Tab = 'issues' | 'materials' | 'textures';
const TABS: Array<{ id: Tab; label: string }> = [{ id: 'issues', label: 'Issues' }, { id: 'materials', label: 'Materials' }, { id: 'textures', label: 'Textures' }];
const SEVERITIES: Array<{ id: Severity; heading: string }> = [
  { id: 'error', heading: 'Errors' },
  { id: 'warning', heading: 'Warnings' },
  { id: 'review', heading: 'To review' },
];

export { formatEvidence };

export class InspectorView {
  private tab: Tab = 'issues';
  private readonly expanded = new Set<string>();
  private readonly openFolds = new Set<string>();
  private readonly tabButtons = new Map<Tab, HTMLButtonElement>();
  private readonly panels = new Map<Tab, HTMLElement>();
  private readonly progress: HTMLElement;
  private readonly callbacks: InspectorCallbacks;

  constructor(root: HTMLElement, callbacks: InspectorCallbacks) {
    this.callbacks = callbacks;
    const list = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Inspector sections' });
    for (const t of TABS) {
      const button = el('button', { type: 'button', class: 'tab', role: 'tab', id: `tab-${t.id}`, 'aria-controls': `panel-${t.id}`, 'aria-selected': t.id === this.tab ? 'true' : 'false', tabindex: t.id === this.tab ? 0 : -1 });
      button.addEventListener('click', () => this.activate(t.id));
      this.tabButtons.set(t.id, button);
      list.append(button);
    }
    list.addEventListener('keydown', (event) => {
      const index = TABS.findIndex((t) => t.id === this.tab);
      const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : null;
      if (next === null) return;
      event.preventDefault();
      this.activate(TABS[(next + TABS.length) % TABS.length]!.id, true);
    });
    this.progress = el('div', { class: 'analysis', role: 'status' });
    root.append(list, this.progress);
    for (const t of TABS) {
      const panel = el('div', { class: 'tabpanel', role: 'tabpanel', id: `panel-${t.id}`, 'aria-labelledby': `tab-${t.id}`, tabindex: 0 });
      panel.hidden = t.id !== this.tab;
      this.panels.set(t.id, panel);
      root.append(panel);
    }
    root.append(el('p', { class: 'disclaimer' }, 'Automated checks only. They do not show that a model looks correct, is AR-compatible or is ready for a catalog.'));
  }

  activate(tab: Tab, focus = false): void {
    this.tab = tab;
    for (const t of TABS) {
      const button = this.tabButtons.get(t.id)!;
      button.setAttribute('aria-selected', String(t.id === tab));
      button.tabIndex = t.id === tab ? 0 : -1;
      this.panels.get(t.id)!.hidden = t.id !== tab;
    }
    if (focus) this.tabButtons.get(tab)!.focus();
  }

  /** Cheap update for analysis progress ticks: does not rebuild the lists, so scroll and open cards are kept. */
  setProgress(analysis: AnalysisState): void {
    clear(this.progress);
    this.progress.hidden = analysis.status === 'idle' || analysis.status === 'done';
    if (analysis.status === 'running') {
      const percent = Math.round(analysis.fraction * 100);
      const cancel = el('button', { type: 'button', class: 'btn btn--small', id: 'cancel-analysis' }, 'Cancel analysis');
      cancel.addEventListener('click', () => this.callbacks.onCancelAnalysis());
      this.progress.append(
        el('div', { class: 'analysis__row' }, el('span', {}, `Analysing: ${analysis.stage}`), el('span', { class: 'analysis__percent' }, `${percent}%`), cancel),
        el('progress', { max: 100, value: percent, 'aria-label': 'Analysis progress' }),
      );
    } else if (analysis.status === 'cancelled') {
      this.progress.append(el('p', {}, 'Analysis cancelled. The checks that need it are listed under Not checked.'), this.retryButton());
    } else if (analysis.status === 'timed-out') {
      this.progress.append(el('p', { class: 'analysis__failed' }, `The analysis timed out after ${Math.round(analysis.deadlineMs / 100) / 10} s and was stopped. The checks that need it are listed under Not checked; nothing from the unfinished run is shown.`), this.retryButton());
    } else if (analysis.status === 'failed') {
      this.progress.append(el('p', { class: 'analysis__failed' }, `The analysis failed: ${analysis.message}. The checks that need it are listed under Not checked.`), this.retryButton());
    }
  }
  private retryButton(): HTMLElement {
    const retry = el('button', { type: 'button', class: 'btn btn--small', id: 'retry-analysis' }, 'Run analysis again');
    retry.addEventListener('click', () => this.callbacks.onRetryAnalysis());
    return retry;
  }

  update(ctx: InspectorContext): void {
    const s = ctx.inspection?.summary;
    const counts: Record<Tab, number | null> = {
      issues: s ? s.errors + s.warnings + s.review : null,
      materials: ctx.source ? ctx.source.materials.length : null,
      textures: ctx.source ? ctx.source.images.length : null,
    };
    for (const t of TABS) this.tabButtons.get(t.id)!.replaceChildren(t.label, counts[t.id] === null ? '' : el('span', { class: 'count' }, String(counts[t.id])));
    this.setProgress(ctx.analysis);
    this.renderIssues(this.panels.get('issues')!, ctx);
    this.renderMaterials(this.panels.get('materials')!, ctx);
    this.renderTextures(this.panels.get('textures')!, ctx);
    if (ctx.showingCopy) for (const panel of this.panels.values()) panel.prepend(el('p', { class: 'note note--context', 'data-context': 'original' }, el('strong', {}, 'Original file. '), ORIGINAL_CONTEXT_NOTE));
  }

  // ---- Issues -------------------------------------------------------------------------------------------------------------
  private renderIssues(panel: HTMLElement, ctx: InspectorContext): void {
    clear(panel);
    const inspection = ctx.inspection;
    if (!inspection) {
      panel.append(el('p', { class: 'empty' }, 'Findings appear here once a GLB is open.'));
      return;
    }
    const withCheck = inspection.checks.flatMap((c) => c.findings.map((f) => ({ f, check: c })));
    const actionable = withCheck.filter(({ f }) => f.severity !== 'info');
    for (const sev of SEVERITIES) {
      const items = withCheck.filter(({ f }) => f.severity === sev.id);
      if (items.length === 0) continue;
      panel.append(el('section', { class: 'group', 'aria-label': sev.heading, 'data-group': sev.id },
        el('h3', { class: 'group__title' }, sev.heading, el('span', { class: 'count' }, String(items.length))),
        ...items.map(({ f, check }) => this.card(f, check, ctx))));
    }
    if (actionable.length === 0 && inspection.analysis === 'complete') {
      panel.append(el('p', { class: 'note note--calm' }, `No errors, warnings or review items from the checks that ran. This does not show that the model looks right: ${inspection.summary.notChecked} check${inspection.summary.notChecked === 1 ? ' was' : 's were'} not performed (see Not checked below).`));
    } else if (actionable.length === 0 && inspection.analysis === 'pending') {
      panel.append(el('p', { class: 'note' }, 'No problems found so far. The analysis is still running.'));
    }
    const info = withCheck.filter(({ f }) => f.severity === 'info');
    if (info.length > 0) panel.append(this.fold('info', `Information (${info.length})`, el('div', { class: 'stack' }, ...info.map(({ f, check }) => this.card(f, check, ctx)))));
    const passed = inspection.checks.filter((c) => c.status === 'passed');
    panel.append(this.fold('passed', `Passed checks (${passed.length})`, passed.length === 0 ? el('p', { class: 'empty' }, 'No check has passed yet.') : el('ul', { class: 'check-list' }, ...passed.map((c) => el('li', { 'data-check-id': c.id }, el('span', { class: 'tick', 'aria-hidden': 'true' }), c.title)))));
    // Coverage is shown in three separate lists, so a subset is never read as a full check and "does not apply" is
    // never read as "could not be tested". A partly checked item keeps its findings above; none of these is a pass.
    const reasons = (list: CheckResult[], fallback: string) => el('ul', { class: 'check-list check-list--reasons' }, ...list.map((c) => el('li', { 'data-check-id': c.id }, el('strong', {}, c.title), el('span', {}, c.reason ?? fallback))));
    const partial = inspection.checks.filter((c) => c.coverage === 'partial');
    if (partial.length > 0) panel.append(this.fold('partial', `Partly checked (${partial.length})`, el('div', {}, el('p', { class: 'note' }, 'These checks tested only some of what they apply to. Their findings are listed above; the parts named here were not tested.'), reasons(partial, 'Partly checked.'))));
    const notChecked = inspection.checks.filter((c) => c.status === 'not-checked' && c.coverage !== 'partial' && c.coverage !== 'not-applicable');
    panel.append(this.fold('notchecked', `Not checked (${notChecked.length})`, notChecked.length === 0 ? el('p', { class: 'empty' }, 'Every check that applies ran.') : reasons(notChecked, 'Not checked.')));
    const notApplicable = inspection.checks.filter((c) => c.coverage === 'not-applicable');
    if (notApplicable.length > 0) panel.append(this.fold('notapplicable', `Not applicable (${notApplicable.length})`, reasons(notApplicable, 'This check does not apply to this model.')));
    const pending = inspection.checks.filter((c) => c.status === 'pending');
    if (pending.length > 0) panel.append(el('p', { class: 'note' }, `${pending.length} check${pending.length === 1 ? ' is' : 's are'} waiting for the analysis and ${pending.length === 1 ? 'is' : 'are'} not counted as passed.`));
    if (inspection.limitations.length > 0) panel.append(this.fold('limits', 'Limitations', el('ul', { class: 'check-list check-list--reasons' }, ...inspection.limitations.map((l) => el('li', {}, el('span', {}, l))))));
  }

  private fold(id: string, title: string, body: Node): HTMLElement {
    const details = el('details', { class: 'fold', 'data-fold': id }, el('summary', {}, title), body);
    details.open = this.openFolds.has(id);
    details.addEventListener('toggle', () => { if (details.open) this.openFolds.add(id); else this.openFolds.delete(id); });
    return details;
  }

  private card(f: Finding, check: CheckResult, ctx: InspectorContext): HTMLElement {
    const model = buildCardModel(f, check);
    const isOpen = this.expanded.has(f.id);
    const selectedKey = ctx.selected ? targetKey(ctx.selected) : null;
    const related = selectedKey !== null && f.targets.some((t) => targetKey(t) === selectedKey);
    const bodyId = `body-${f.id.replace(/[^\w-]/g, '_')}`;

    const header = el('div', { class: 'finding__head' }, el('span', { class: `badge badge--${model.severity}` }, model.badge), el('span', { class: 'finding__title' }, model.title));

    const chips = model.objects.map((o) => {
      if (!o.locatable) return el('span', { class: 'chip chip--static' }, o.label);
      const key = targetKey(o.target);
      const chip = el('button', { type: 'button', class: 'chip', 'aria-pressed': String(selectedKey === key), 'data-target': key }, o.label);
      chip.addEventListener('click', () => this.callbacks.onSelect(o.target, false));
      return chip;
    });
    const rows = el('dl', { class: 'finding__rows' },
      chips.length > 0 ? el('div', { class: 'finding__row', 'data-row': 'object' }, el('dt', {}, 'Object'), el('dd', { class: 'chips' }, ...chips)) : null,
      el('div', { class: 'finding__row', 'data-row': 'text' }, el('dt', {}, model.rowLabel), el('dd', { class: 'finding__summary' }, model.rowText)));

    const buttons: HTMLElement[] = [];
    for (const action of model.actions) {
      if (action.kind === 'locate') {
        const b = el('button', { type: 'button', class: 'btn btn--small btn--outline', 'data-act': 'locate', disabled: !ctx.previewAvailable }, el('span', { class: 'ico ico--locate', 'aria-hidden': 'true' }), 'Locate object');
        b.title = ctx.previewAvailable ? 'Select and frame the affected object' : 'No 3D preview is available for this file';
        b.addEventListener('click', () => this.callbacks.onSelect(action.target, true));
        buttons.push(b);
      } else if (action.kind === 'resize-options') {
        const b = el('button', { type: 'button', class: 'btn btn--small btn--outline', 'data-act': 'resize-options', disabled: !this.callbacks.onRevealResize }, el('span', { class: 'ico ico--resize', 'aria-hidden': 'true' }), 'Resize options');
        b.title = 'Show the resize settings in the optimize strip';
        b.addEventListener('click', () => this.callbacks.onRevealResize?.());
        buttons.push(b);
      } else {
        const b = el('button', { type: 'button', class: 'btn btn--small btn--outline', 'data-act': 'inspect-normals', disabled: !ctx.previewAvailable || !this.callbacks.onInspectNormals }, el('span', { class: 'ico ico--normals', 'aria-hidden': 'true' }), 'Inspect normals');
        b.title = ctx.previewAvailable ? 'Select the object and switch to the Normals view' : 'No 3D preview is available for this file';
        b.addEventListener('click', () => this.callbacks.onInspectNormals?.(action.target));
        buttons.push(b);
      }
    }

    const toggle = el('button', { type: 'button', class: 'finding__toggle', 'data-act': 'details', 'aria-expanded': String(isOpen), 'aria-controls': bodyId }, 'Details', el('span', { class: 'chevron', 'aria-hidden': 'true' }));
    const body = el('div', { class: 'finding__body', id: bodyId });
    body.hidden = !isOpen;
    body.append(el('dl', { class: 'facts' },
      model.evidence.length > 0 ? el('div', {}, el('dt', {}, 'Evidence'), el('dd', {}, el('ul', { class: 'evidence' }, ...model.evidence.map((e) => el('li', {}, el('span', { class: 'evidence__key' }, e.key), e.value))))) : null,
      el('div', {}, el('dt', {}, 'Recommended action'), el('dd', {}, model.recommended)),
      el('div', {}, el('dt', {}, 'Source'), el('dd', {}, model.source))));
    const article = el('article', { class: `finding finding--${f.severity}${related ? ' finding--related' : ''}${isOpen ? ' finding--open' : ''}`, 'data-finding-id': f.id, 'data-severity': f.severity },
      header, rows, el('div', { class: 'finding__actions' }, toggle, el('span', { class: 'finding__buttons' }, ...buttons)), body);
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
      article.classList.toggle('finding--open', open);
      if (open) this.expanded.add(f.id); else this.expanded.delete(f.id);
    });
    return article;
  }

  // ---- Materials / Textures ---------------------------------------------------------------------------------------------
  private findingsFor(inspection: Inspection | null, match: (t: Target) => boolean): { errors: number; warnings: number } {
    const all = (inspection?.checks ?? []).flatMap((c) => c.findings).filter((f) => f.targets.some(match));
    return { errors: all.filter((f) => f.severity === 'error').length, warnings: all.filter((f) => f.severity === 'warning').length };
  }

  private flags(c: { errors: number; warnings: number }): Node[] {
    return [c.errors > 0 ? el('span', { class: 'badge badge--error' }, `${c.errors} error${c.errors === 1 ? '' : 's'}`) : null, c.warnings > 0 ? el('span', { class: 'badge badge--warning' }, `${c.warnings} warning${c.warnings === 1 ? '' : 's'}`) : null].filter((n): n is HTMLElement => n !== null);
  }

  private renderMaterials(panel: HTMLElement, ctx: InspectorContext): void {
    clear(panel);
    if (!ctx.source) { panel.append(el('p', { class: 'empty' }, 'Materials appear here once a GLB is open.')); return; }
    if (ctx.source.materials.length === 0) { panel.append(el('p', { class: 'empty' }, 'This file has no materials; viewers will use a default grey material.')); return; }
    const metrics = ctx.inspection?.metrics?.materials ?? [];
    const selectedKey = ctx.selected ? targetKey(ctx.selected) : null;
    const list = el('ul', { class: 'rows' });
    for (const m of ctx.source.materials) {
      const metric = metrics.find((x) => x.material === m.index);
      const target: Target = { kind: 'material', material: m.index, label: `Material ${m.index}${m.name ? ` \u201c${m.name}\u201d` : ''}` };
      const meta = [`${m.textureRefs.length} texture slot${m.textureRefs.length === 1 ? '' : 's'}`, metric ? `${metric.primitives} primitive${metric.primitives === 1 ? '' : 's'}` : null,
        metric && metric.triangles !== null ? `${metric.triangles.toLocaleString('en-US')} triangles` : metric ? null : 'measuring\u2026', `alpha ${m.alphaMode.toLowerCase()}`, m.doubleSided ? 'double-sided' : null].filter(Boolean).join(' \u00b7 ');
      const row = el('button', { type: 'button', class: 'row', 'aria-pressed': String(selectedKey === targetKey(target)), 'data-material': m.index },
        el('span', { class: 'row__title' }, m.name ?? `Material ${m.index} (unnamed)`), el('span', { class: 'row__meta' }, meta), el('span', { class: 'row__flags' }, ...this.flags(this.findingsFor(ctx.inspection, (t) => t.kind === 'material' && t.material === m.index))));
      row.addEventListener('click', () => this.callbacks.onSelect(target, false));
      list.append(el('li', {}, row));
    }
    panel.append(list);
  }

  private renderTextures(panel: HTMLElement, ctx: InspectorContext): void {
    clear(panel);
    if (!ctx.source) { panel.append(el('p', { class: 'empty' }, 'Textures appear here once a GLB is open.')); return; }
    if (ctx.source.images.length === 0) { panel.append(el('p', { class: 'empty' }, 'This file has no texture images.')); return; }
    const metrics = ctx.inspection?.metrics?.textures ?? [];
    const selectedKey = ctx.selected ? targetKey(ctx.selected) : null;
    const list = el('ul', { class: 'rows' });
    for (const image of ctx.source.images) {
      const metric: TextureMetric | undefined = metrics.find((x) => x.image === image.index);
      const owner = ctx.source.textures.find((t) => t.images.includes(image.index));
      const target: Target = owner ? { kind: 'texture', texture: owner.index, label: `Texture ${owner.index}` } : { kind: 'image', image: image.index, label: `Image ${image.index}` };
      const size = metric?.width && metric.height ? `${metric.width} \u00d7 ${metric.height} px${metric.sizeSource === 'header' ? ' (from file header)' : ''}` : metric ? 'size unknown' : 'measuring\u2026';
      const used = (ctx.source.materialsByImage.get(image.index) ?? []).map((m) => ctx.source!.materials[m]?.name ?? `Material ${m}`);
      const decode = metric ? { ok: ['pass', 'Decodes'], failed: ['error', 'Cannot decode'], unsupported: ['muted', 'Not decoded'], 'not-attempted': ['muted', 'Not decoded'], 'no-bytes': ['muted', 'No data'] }[metric.decode] : null;
      const meta = [size, metric?.encodedBytes != null ? `${formatBytes(metric.encodedBytes)} encoded` : null, metric?.sniffedMimeType ?? image.mimeType, used.length ? `used by ${used.join(', ')}` : 'not used by any material'].filter(Boolean).join(' \u00b7 ');
      const row = el('button', { type: 'button', class: 'row', 'aria-pressed': String(selectedKey === targetKey(target)), 'data-image': image.index },
        el('span', { class: 'row__title' }, image.name ?? metric?.name ?? `Image ${image.index}`), el('span', { class: 'row__meta' }, meta),
        el('span', { class: 'row__flags' }, ...(decode ? [el('span', { class: `badge badge--${decode[0]}` }, decode[1]!)] : []), ...this.flags(this.findingsFor(ctx.inspection, (t) => (t.kind === 'image' && t.image === image.index) || (owner !== undefined && t.kind === 'texture' && t.texture === owner.index)))));
      row.addEventListener('click', () => this.callbacks.onSelect(target, false));
      list.append(el('li', {}, row));
    }
    panel.append(list);
  }
}