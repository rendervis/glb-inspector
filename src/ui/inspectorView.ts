// The right-hand inspector: Issues / Materials / Textures. Errors and warnings come first; passed checks are collapsed.
import type { SourceModel } from '../analysis/source';
import { targetKey } from '../analysis/targets';
import type { CheckResult, Finding, Severity, Target, TextureMetric } from '../analysis/types';
import type { AnalysisState, Inspection } from '../inspection';
import { formatBytes } from '../sizeCheck';
import { destinationResultFor, type ResultLabel, type ShownVersionLabel, type VerdictReason } from '../profiles/verdictResult';
import { profileById } from '../profiles/data';
import { objectInfoFor, wholeFileTotals, NOT_IN_VERSION } from '../objectInfo';
import { clear, el } from './dom';
import { buildCardModel, formatEvidence, issueActions } from './issueActions';

const RESULT_KEY: Record<ResultLabel, string> = { 'Meets the checked requirements': 'meets', 'Needs corrections': 'needs-corrections', 'Incomplete check': 'incomplete' };
const RESULT_TONE: Record<ResultLabel, string> = { 'Meets the checked requirements': 'pass', 'Needs corrections': 'error', 'Incomplete check': 'info' };

export interface InspectorContext {
  inspection: Inspection | null;
  source: SourceModel | null;
  selected: Target | null;
  analysis: AnalysisState;
  /** False when no 3D preview exists (blocked, invalid or failed load): locating an object is then not possible. */
  previewAvailable: boolean;
  /** "Showing data for: ..." line; set only when an optimized copy exists. */
  contextLine?: string | null;
  /** Which model the panels describe. */
  shown?: 'original' | 'copy' | 'preview';
  /** Label of the shown version; used for the destination result. A preview is never labelled verified or original. */
  shownVersion?: ShownVersionLabel;
  /** Full version text, e.g. "Work-in-progress preview (not verified)". */
  versionLabel?: string;
  /** Numbers measured on the working preview; null until measured. */
  previewNumbers?: { triangles: number; materials: number; textures: number; issues?: number } | null;
  /** True while the preview's numbers are not measured yet. */
  numbersBeingMeasured?: boolean;
  /** False for the preview: its issues are checked only when the verified copy is created. */
  issuesChecked?: boolean;
}

export const NUMBERS_BEING_MEASURED = 'Numbers are being measured\u2026';
export const ISSUES_CHECKED_AT_COPY = 'Issues are checked when the copy is created.';
export const NOT_MEASURED_FOR_PREVIEW = 'not measured for the preview';
export const OBJECT_NOT_IN_VERSION = 'This object is not in this version.';

export interface InspectorCallbacks {
  onSelect(target: Target, frame: boolean): void;
  onCancelAnalysis(): void;
  onRetryAnalysis(): void;
  /** Reveal the resize settings in the optimize strip. */
  onRevealResize?(): void;
  /** Select the target and switch to the Normals view. */
  onInspectNormals?(target: Target): void;
}

type Tab = 'issues' | 'materials' | 'textures' | 'edit';
const TABS: Array<{ id: Exclude<Tab, 'edit'>; label: string }> = [{ id: 'issues', label: 'Issues' }, { id: 'materials', label: 'Materials' }, { id: 'textures', label: 'Textures' }];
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
  private readonly tabButtons = new Map<Exclude<Tab, 'edit'>, HTMLButtonElement>();
  private readonly panels = new Map<Exclude<Tab, 'edit'>, HTMLElement>();
  private readonly progress: HTMLElement;
  private readonly callbacks: InspectorCallbacks;
  private lastCtx: InspectorContext | null = null;
  private filterKey: string | null = null;
  /** False: while an object is selected the Issues tab lists only its issues. */
  private showAllIssues = false;
  /** The tab that was selected when the Edit tab opened; reselected when it closes. */
  previousTab: Tab = 'issues';
  private editButton: HTMLButtonElement | null = null;
  private editPanel: HTMLElement | null = null;
  private editOpener: HTMLElement | null = null;
  private readonly list: HTMLElement;
  private readonly root: HTMLElement;
  private readonly disclaimer: HTMLElement;

  constructor(root: HTMLElement, callbacks: InspectorCallbacks) {
    this.callbacks = callbacks;
    this.root = root;
    const list = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Inspector sections' });
    for (const t of TABS) {
      const button = el('button', { type: 'button', class: 'tab', role: 'tab', id: `tab-${t.id}`, 'aria-controls': `panel-${t.id}`, 'aria-selected': t.id === this.tab ? 'true' : 'false', tabindex: t.id === this.tab ? 0 : -1 });
      button.addEventListener('click', () => this.activate(t.id));
      this.tabButtons.set(t.id, button);
      list.append(button);
    }
    list.addEventListener('keydown', (event) => {
      const order = this.tabOrder();
      const index = order.indexOf(this.tab);
      const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : null;
      if (next === null) return;
      event.preventDefault();
      this.activate(order[(next + order.length) % order.length]!, true);
    });
    this.list = list;
    this.progress = el('div', { class: 'analysis', role: 'status' });
    root.append(list, this.progress);
    for (const t of TABS) {
      const panel = el('div', { class: 'tabpanel', role: 'tabpanel', id: `panel-${t.id}`, 'aria-labelledby': `tab-${t.id}`, tabindex: 0 });
      panel.hidden = t.id !== this.tab;
      this.panels.set(t.id, panel);
      root.append(panel);
    }
    this.disclaimer = el('p', { class: 'disclaimer' }, 'Automated checks only. They do not show that a model looks correct, is AR-compatible or is ready for a catalog.');
    root.append(this.disclaimer);
  }

  private tabOrder(): Tab[] {
    const base: Tab[] = TABS.map((t) => t.id);
    return this.editButton ? [...base, 'edit'] : base;
  }

  /** Opens or closes the Edit tab. Opening appends the tab and `#panel-edit` and selects it; closing removes both, reselects `previousTab` and refocuses the opener. */
  setEditTab(open: boolean, content: () => HTMLElement, opener?: HTMLElement | null): void {
    if (open) {
      if (this.editButton) return;
      this.previousTab = this.tab;
      this.editOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      const button = el('button', { type: 'button', class: 'tab', role: 'tab', id: 'tab-edit', 'aria-controls': 'panel-edit', 'aria-selected': 'false', tabindex: -1 }, 'Edit');
      button.addEventListener('click', () => this.activate('edit'));
      const panel = el('div', { class: 'tabpanel', role: 'tabpanel', id: 'panel-edit', 'aria-labelledby': 'tab-edit', tabindex: 0 });
      panel.hidden = true;
      panel.append(content());
      this.editButton = button;
      this.editPanel = panel;
      this.list.append(button);
      this.root.insertBefore(panel, this.disclaimer);
      this.activate('edit');
    } else {
      if (!this.editButton) return;
      this.editButton.remove();
      this.editPanel?.remove();
      this.editButton = null;
      this.editPanel = null;
      this.activate(this.previousTab);
      const opener = this.editOpener;
      this.editOpener = null;
      // The opener may have been re-rendered while the tab was open: find its replacement by id.
      const target = opener && !opener.isConnected && opener.id ? document.getElementById(opener.id) : opener;
      if (target && target.isConnected) target.focus();
    }
  }

  activate(tab: Tab, focus = false): void {
    this.tab = tab;
    for (const t of TABS) {
      const button = this.tabButtons.get(t.id)!;
      button.setAttribute('aria-selected', String(t.id === tab));
      button.tabIndex = t.id === tab ? 0 : -1;
      this.panels.get(t.id)!.hidden = t.id !== tab;
    }
    if (this.editButton && this.editPanel) {
      this.editButton.setAttribute('aria-selected', String(tab === 'edit'));
      this.editButton.tabIndex = tab === 'edit' ? 0 : -1;
      this.editPanel.hidden = tab !== 'edit';
    }
    if (focus) (tab === 'edit' ? this.editButton : this.tabButtons.get(tab))?.focus();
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
    this.lastCtx = ctx;
    const selectionKey = ctx.selected ? targetKey(ctx.selected) : null;
    if (selectionKey !== this.filterKey) { this.filterKey = selectionKey; this.showAllIssues = false; }
    const s = ctx.inspection?.summary;
    const counts: Record<Exclude<Tab, 'edit'>, number | null> = {
      issues: s ? s.errors + s.warnings + s.review : null,
      materials: ctx.source ? ctx.source.materials.length : null,
      textures: ctx.source ? ctx.source.images.length : null,
    };
    for (const t of TABS) this.tabButtons.get(t.id)!.replaceChildren(t.label, counts[t.id] === null ? '' : el('span', { class: 'count' }, String(counts[t.id])));
    this.setProgress(ctx.analysis);
    this.renderIssues(this.panels.get('issues')!, ctx);
    this.renderMaterials(this.panels.get('materials')!, ctx);
    this.renderTextures(this.panels.get('textures')!, ctx);
    if (ctx.contextLine) for (const panel of this.panels.values()) panel.prepend(el('p', { class: 'note note--context', 'data-context': ctx.shown ?? 'original' }, ctx.contextLine));
  }

  // ---- Issues -------------------------------------------------------------------------------------------------------------
  private renderIssues(panel: HTMLElement, ctx: InspectorContext): void {
    clear(panel);
    const inspection = ctx.inspection;
    if (!inspection) {
      panel.append(el('p', { class: 'empty' }, 'Findings appear here once a GLB is open.'));
      return;
    }
    const scope = this.scopeSections(inspection, ctx);
    panel.append(...scope.nodes);
    if (inspection.verdict) {
      panel.append(this.resultBlock(inspection, ctx));
    }
    const all = inspection.checks.flatMap((c) => c.findings.map((f) => ({ f, check: c })));
    const filtering = scope.issueIds !== null && !this.showAllIssues;
    const withCheck = filtering ? all.filter(({ f }) => scope.issueIds!.has(f.id)) : all;
    if (filtering && withCheck.length === 0) panel.append(el('p', { class: 'note', 'data-note': 'no-object-issues' }, 'No issues target the selected object.'));
    const actionable = withCheck.filter(({ f }) => f.severity !== 'info');
    for (const sev of SEVERITIES) {
      const items = withCheck.filter(({ f }) => f.severity === sev.id);
      if (items.length === 0) continue;
      panel.append(el('section', { class: 'group', 'aria-label': sev.heading, 'data-group': sev.id },
        el('h3', { class: 'group__title' }, sev.heading, el('span', { class: 'count' }, String(items.length))),
        ...items.map(({ f, check }) => this.card(f, check, ctx))));
    }
    if (filtering) { /* the whole-file notes below would describe the other objects */ } else if (actionable.length === 0 && inspection.analysis === 'complete') {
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

  /** The version label, the "Selected object" section (only with a selection) and the separately labelled "Whole file" section. */
  private scopeSections(inspection: Inspection, ctx: InspectorContext): { nodes: HTMLElement[]; issueIds: Set<string> | null } {
    const rows = (...pairs: Array<[string, Node | string]>) => el('dl', { class: 'scope__rows' }, ...pairs.map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v))));
    const count = (n: number | null) => (n === null ? 'not measured' : n.toLocaleString('en-US'));
    const preview = ctx.shown === 'preview';
    const nodes: HTMLElement[] = [];
    const version = ctx.versionLabel ?? ctx.shownVersion;
    if (version) nodes.push(el('p', { class: 'scope__version', 'data-version': ctx.shownVersion ?? ctx.shown ?? 'original' }, `Version: ${version}`));

    let issueIds: Set<string> | null = null;
    if (ctx.selected) {
      const section = el('section', { class: 'scope scope--object', 'data-scope': 'object', 'aria-label': 'Selected object' }, el('h3', { class: 'scope__title' }, 'Selected object'));
      if (preview) {
        section.append(el('p', { class: 'scope__name' }, ctx.selected.label), el('p', { class: 'note', 'data-note': 'object-not-measured' }, ctx.numbersBeingMeasured ? NUMBERS_BEING_MEASURED : `Object numbers are ${NOT_MEASURED_FOR_PREVIEW}.`));
      } else {
        const { info, reason } = objectInfoFor(ctx.selected, ctx.source, inspection.metrics ?? null, inspection);
        if (!info) {
          section.append(el('p', { class: 'scope__name' }, ctx.selected.label), el('p', { class: 'note', 'data-note': 'object-reason' }, reason === NOT_IN_VERSION ? OBJECT_NOT_IN_VERSION : reason ?? OBJECT_NOT_IN_VERSION));
        } else {
          issueIds = new Set(info.issues);
          const tris = info.triangles === null ? null : count(info.triangles) + (info.trianglesWithChildren !== null && info.trianglesWithChildren !== info.triangles ? ` (${count(info.trianglesWithChildren)} including children)` : '');
          const textureText = (t: { name: string; width: number | null; height: number | null }) => (t.width && t.height ? `${t.name} (${t.width} \u00d7 ${t.height} px)` : `${t.name} (size unknown)`);
          section.append(el('p', { class: 'scope__name' }, info.label), rows(
            ...(tris === null ? [] : [['Triangles', tris] as [string, string]]),
            ['Materials', info.materials.length ? info.materials.map((m) => m.name).join(', ') : 'none'],
            ['Textures', info.textures.length ? info.textures.map(textureText).join('; ') : 'none'],
            ['Issues', String(info.issueCount)]));
          const toggle = el('button', { type: 'button', class: 'btn btn--small btn--outline', 'data-act': 'toggle-issue-filter', 'aria-pressed': String(this.showAllIssues) }, this.showAllIssues ? 'Show only this object\u2019s issues' : 'Show all issues');
          toggle.addEventListener('click', () => { this.showAllIssues = !this.showAllIssues; if (this.lastCtx) this.update(this.lastCtx); });
          section.append(toggle);
        }
      }
      nodes.push(section);
    }

    const file = el('section', { class: 'scope scope--file', 'data-scope': 'file', 'aria-label': 'Whole file' }, el('h3', { class: 'scope__title' }, 'Whole file'));
    if (preview) {
      const n = ctx.previewNumbers;
      file.append(n ? rows(['Triangles', count(n.triangles)], ['Materials', String(n.materials)], ['Textures', String(n.textures)], ...(n.issues === undefined ? [] : [['Issues', String(n.issues)] as [string, string]]))
        : el('p', { class: 'note', 'data-note': 'preview-pending' }, ctx.numbersBeingMeasured ? NUMBERS_BEING_MEASURED : `Numbers are ${NOT_MEASURED_FOR_PREVIEW}.`));
      if (ctx.issuesChecked === false) file.append(el('p', { class: 'note', 'data-note': 'issues-unchecked' }, ISSUES_CHECKED_AT_COPY));
    } else {
      const t = wholeFileTotals(inspection.metrics ?? null, inspection);
      file.append(rows(['Triangles', count(t.triangles)], ['Materials', String(t.materials)], ['Textures', String(t.textures)],
        ['Issues', `${t.issues.errors} errors, ${t.issues.warnings} warnings, ${t.issues.review} to review`]));
    }
    nodes.push(file);
    return { nodes, issueIds };
  }

  /** The destination result: label, destination, shown version, reasons (a control when an object can be framed) and the scope note. */
  private resultBlock(inspection: Inspection, ctx: InspectorContext): HTMLElement {
    const v = inspection.verdict!;
    const shown: ShownVersionLabel = ctx.shownVersion ?? (ctx.shown === 'copy' ? 'Verified copy' : ctx.shown === 'preview' ? 'Work-in-progress preview' : 'Original');
    const result = destinationResultFor(v, profileById(v.profile).label, shown, inspection.validator);
    const findings = inspection.checks.flatMap((c) => c.findings);
    const items = result.reasons.map((reason) => this.reasonItem(reason, findings.find((f) => reason.ruleId !== undefined && f.id === `destination:${reason.ruleId}`), ctx));
    return el('div', { class: `verdict verdict--${RESULT_KEY[result.label]}`, 'data-verdict': v.status, 'data-result': RESULT_KEY[result.label] },
      el('p', { class: 'verdict__line' }, el('span', { class: `badge badge--${RESULT_TONE[result.label]}` }, result.label)),
      el('p', { class: 'verdict__dest' }, `Destination: ${result.destinationLabel} \u00b7 ${result.shownVersion}`),
      items.length > 0 ? el('ul', { class: 'verdict__reasons' }, ...items) : null,
      el('p', { class: 'note verdict__note' }, result.sourceNote));
  }

  private reasonItem(reason: VerdictReason, f: Finding | undefined, ctx: InspectorContext): HTMLElement {
    const li = el('li', { class: `verdict__reason${reason.advisory ? ' verdict__reason--advice' : ''}`, 'data-advisory': String(reason.advisory) });
    const locate = f ? issueActions(f).find((a) => a.kind === 'locate') : undefined;
    const target = reason.target ?? (locate && locate.kind === 'locate' ? locate.target : undefined);
    if (!f || !target) { li.append(reason.text); return li; }
    const b = el('button', { type: 'button', class: 'verdict__reason-btn', 'data-reason-for': f.id, disabled: !ctx.previewAvailable }, reason.text);
    b.title = ctx.previewAvailable ? 'Select and frame the affected object' : 'No 3D preview is available for this file';
    b.addEventListener('click', () => {
      this.expanded.add(f.id);
      const card = b.closest('.tabpanel')?.querySelector(`[data-finding-id="${f.id}"]`) as HTMLElement | null;
      if (card) {
        card.classList.add('finding--open');
        card.querySelector('.finding__body')?.removeAttribute('hidden');
        card.querySelector('[data-act="details"]')?.setAttribute('aria-expanded', 'true');
        card.scrollIntoView?.({ block: 'nearest' });
      }
      this.callbacks.onSelect(target, true);
    });
    li.append(b);
    return li;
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