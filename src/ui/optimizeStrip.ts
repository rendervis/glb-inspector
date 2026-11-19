// The "Reduce file size" strip, rendered as a pure function of a StripModel. Native controls only, in reading order. This
// module imports no session, controller or analysis code: it shows what the model says and forwards events. Whether
// Download or the toggle is enabled was decided in optimizeStripModel.ts; nothing here re-derives it.
import type { PreviewVariant } from '../controller';
import type { CleanupPreset, ResizePreset } from '../optimize/stripOptions';
import { formatBytes } from '../sizeCheck';
import { clear, el } from './dom';
import { CREATE_LABEL, DOWNLOAD_LABEL, type FocusTarget, type StripModel } from './optimizeStripModel';

export interface OptimizeStripCallbacks {
  /** Kept for callers; the cleanup preset is no longer a main-strip control (cleanup is automatic, see Advanced). */
  onCleanup?(preset: Exclude<CleanupPreset, 'custom'>): void;
  onResize(preset: ResizePreset): void;
  onPreview(): void;
  onCancel(): void;
  onDownload(): void;
  onVariant(variant: PreviewVariant): void;
  onAdvancedToggle(open: boolean): void;
  /** Advanced: the two cleanup checkboxes. */
  onOptions(options: { dedup: boolean; prune: boolean }): void;
  onMax(textureIndex: number, raw: string): void;
  onDiscard(): void;
  onBudgetToggle?(enabled: boolean): void;
  onBudgetMax?(raw: string): void;
  onBudgetFloor?(floor: ResizePreset): void;
}

export const CLEANUP_LABELS: ReadonlyArray<readonly [Exclude<CleanupPreset, 'custom'>, string]> = [
  ['prune+dedup', 'Remove ghost data + share duplicates'],
  ['prune', 'Remove ghost data only'],
  ['none', 'None'],
];
export const RESIZE_LABELS: ReadonlyArray<readonly [ResizePreset, string]> = [
  ['keep', 'Keep texture resolution'],
  [4096, 'Allow resizing to 4096 px'],
  [2048, 'Allow resizing to 2048 px'],
  [1024, 'Allow resizing to 1024 px'],
  [512, 'Allow resizing to 512 px'],
];
export const FLOOR_LABELS: ReadonlyArray<readonly [ResizePreset, string]> = [
  ['keep', 'Do not resize textures'],
  [2048, '2048 px'],
  [1024, '1024 px'],
  [512, '512 px'],
];

const RESIZE_TIP = 'Limits the longest side of each texture, in pixels. Smaller images are never enlarged. Lower resolution loses detail in the copy.';
const BUDGET_TIP = 'Cleanup is tried first. If the copy is still too large and resizing is allowed, up to three smaller resolutions are tried, each made from the original, and the first verified copy under the limit is kept.';
const FOCUS_ID: Record<FocusTarget, string> = { preview: 'opt-preview', cancel: 'opt-cancel', status: 'opt-status', 'resize-select': 'opt-resize' };
const times = '\u00d7';

const FLASK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M9 3h6M10 3v6.2L4.6 18a2 2 0 0 0 1.7 3h11.4a2 2 0 0 0 1.7-3L14 9.200V3M7.500 14h9"/></svg>';

function icon(): HTMLElement {
  const span = el('span', { class: 'strip__icon', 'aria-hidden': 'true' });
  span.innerHTML = FLASK; // a constant, never user text
  return span;
}

/** A labelled control with an info button. The tooltip is shown on hover and focus and dismissed with Escape. */
function field(id: string, label: string, tip: string | null, control: HTMLElement, extra?: HTMLElement | null): HTMLElement {
  const row = el('div', { class: 'strip__fieldrow' }, control);
  if (tip) {
    const tipId = `${id}-tip`;
    const info = el('button', { type: 'button', class: 'strip__info', id: `${id}-info`, 'aria-label': `About ${label}`, 'aria-describedby': tipId }, 'i');
    const tooltip = el('span', { class: 'strip__tip', id: tipId, role: 'tooltip' }, tip);
    const wrap = el('span', { class: 'strip__tipwrap' }, info, tooltip);
    wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape' && wrap.dataset.dismissed !== 'true') { wrap.dataset.dismissed = 'true'; e.stopPropagation(); } });
    const reset = () => { delete wrap.dataset.dismissed; };
    wrap.addEventListener('focusout', reset);
    wrap.addEventListener('mouseleave', reset);
    row.append(wrap);
  }
  return el('div', { class: 'strip__field' }, el('label', { for: id }, label), row, extra ?? null);
}

function option(value: string, text: string, selected: boolean, disabled = false): HTMLOptionElement {
  return el('option', { value, ...(selected ? { selected: true } : {}), ...(disabled ? { disabled: true } : {}) }, text);
}
const presetOf = (v: string): ResizePreset => (v === 'keep' ? 'keep' : (Number(v) as ResizePreset));

export function renderOptimizeStrip(root: HTMLElement, model: StripModel, cb: OptimizeStripCallbacks): void {
  const activeId = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement.id : '';
  const scrollTop = root.scrollTop;
  clear(root);
  const { actions } = model;
  const locked = model.budget.disabled;

  // ---- left: what to do -------------------------------------------------------------------------------------------------
  const resize = el('select', { id: 'opt-resize', ...(model.resize.disabled ? { disabled: true } : {}), ...(model.resize.unavailableReason ? { 'aria-describedby': 'opt-resize-note' } : {}) });
  for (const [value, text] of RESIZE_LABELS) resize.append(option(String(value), text, model.resize.value === value));
  resize.value = String(model.resize.value);
  resize.addEventListener('change', () => cb.onResize(presetOf(resize.value)));
  const resizeNote = model.resize.unavailableReason ? el('p', { class: 'opt-note opt-status--error', id: 'opt-resize-note' }, `Resizing is unavailable: ${model.resize.unavailableReason}`) : null;

  const budgetBox = el('input', { type: 'checkbox', id: 'opt-budget', ...(locked ? { disabled: true } : {}) });
  budgetBox.checked = model.budget.enabled;
  budgetBox.addEventListener('change', () => cb.onBudgetToggle?.(budgetBox.checked));
  const fields: HTMLElement[] = [];
  if (!model.budget.enabled) fields.push(field('opt-resize', 'Texture resolution', RESIZE_TIP, resize, resizeNote));
  fields.push(el('div', { class: 'opt-check strip__budgetbox' }, budgetBox, el('label', { for: 'opt-budget' }, 'Fit to a file-size budget')));
  if (model.budget.enabled) {
    const max = el('input', { type: 'text', inputmode: 'decimal', id: 'opt-budget-max', value: model.budget.raw, placeholder: 'e.g. 0.5', autocomplete: 'off', ...(locked ? { disabled: true } : {}), ...(model.budget.error ? { 'aria-invalid': 'true', 'aria-describedby': 'opt-budget-error' } : {}) });
    max.addEventListener('input', () => cb.onBudgetMax?.(max.value));
    const floor = el('select', { id: 'opt-budget-floor', ...(locked || model.resize.disabled ? { disabled: true } : {}) });
    for (const [value, text] of FLOOR_LABELS) floor.append(option(String(value), text, model.budget.floor === value));
    floor.value = String(model.budget.floor);
    floor.addEventListener('change', () => cb.onBudgetFloor?.(presetOf(floor.value)));
    fields.push(
      field('opt-budget-max', 'Maximum file size (MiB)', BUDGET_TIP, max, model.budget.error ? el('p', { class: 'opt-note opt-status--error', id: 'opt-budget-error' }, model.budget.error) : null),
      field('opt-budget-floor', 'Lowest allowed texture resolution', null, floor, resizeNote),
      el('p', { class: 'opt-note', id: 'opt-budget-note' }, 'Lowering texture resolution loses detail. The target is not guaranteed: the smallest verified copy is shown if it cannot be reached.'),
    );
  }
  const left = el('div', { class: 'strip__col strip__col--controls' },
    el('p', { class: 'strip__eyebrow' }, model.eyebrow),
    el('h2', { id: 'strip-title', class: 'strip__title' }, icon(), model.title),
    el('p', { class: 'strip__sub' }, model.cleanupText),
    el('div', { class: 'strip__fields' }, ...fields));

  // ---- middle: what the file is made of, or the measured result ------------------------------------------------------------
  const middle = el('div', { class: 'strip__col strip__col--table' });
  if (model.result) {
    const r = model.result;
    middle.append(el('p', { class: `strip__result${r.smaller ? ' strip__result--smaller' : ' strip__result--flat'}`, id: 'opt-result' }, r.headline));
    if (r.target) middle.append(el('p', { class: `strip__target${r.target.met ? ' strip__target--met' : ' strip__target--missed'}`, id: 'opt-target' }, r.target.text));
    if (model.column.source === 'measured') {
      const body = el('tbody');
      for (const row of model.rows) body.append(el('tr', { 'data-row': row.id }, el('th', { scope: 'row' }, row.label), el('td', { class: 'strip__num' }, row.original), el('td', { class: 'strip__arrow', 'aria-hidden': 'true' }, '\u2192'),
        el('td', { class: 'strip__num' }, row.optimized, row.change ? el('span', { class: 'strip__change' }, ` ${row.change}`) : null)));
      middle.append(el('table', { class: 'strip__table', id: 'opt-comparison' },
        el('caption', { class: 'sr-only' }, 'Original and measured optimized values'),
        el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, 'Measure')), el('th', { scope: 'col' }, 'Original'), el('th', { scope: 'col', 'aria-hidden': 'true' }, '\u2192'), el('th', { scope: 'col', id: 'opt-column' }, model.column.label))),
        body));
    }
  } else {
    const b = model.breakdown;
    if (b) middle.append(el('dl', { class: 'strip__breakdown', id: 'opt-breakdown' },
      el('div', { 'data-part': 'total' }, el('dt', {}, 'File size'), el('dd', {}, b.total)),
      el('div', { 'data-part': 'images' }, el('dt', {}, 'Embedded images'), el('dd', {}, b.images)),
      el('div', { 'data-part': 'other' }, el('dt', {}, 'Other model data', el('small', {}, ' geometry, animation, JSON and the GLB container')), el('dd', {}, b.other))));
    if (b?.note) middle.append(el('p', { class: 'opt-note', id: 'opt-breakdown-note' }, b.note));
    if (model.ghost) middle.append(el('p', { class: 'opt-note strip__ghost', id: 'opt-ghost' }, el('strong', {}, 'Ghost data: '), model.ghost));
    const est = model.rows.filter((r) => r.id === 'fileBytes' || r.id === 'textureBytes');
    if (est.length > 0 && model.column.source === 'estimate') {
      middle.append(el('dl', { class: 'strip__estimate', id: 'opt-estimate', 'aria-describedby': 'opt-estimate-note' },
        ...est.map((r) => el('div', { 'data-row': r.id }, el('dt', {}, r.id === 'fileBytes' ? 'Estimated file size' : 'Estimated texture data'),
          el('dd', { 'data-estimate': 'true' }, r.optimized, r.change ? el('span', { class: 'strip__change' }, ` ${r.change}`) : null)))));
      middle.append(el('p', { class: 'opt-note strip__estnote', id: 'opt-estimate-note' }, model.estimateNote ?? ''));
    }
  }

  // ---- right: toggle, badge, buttons, status, proof ------------------------------------------------------------------------
  const group = el('div', { class: 'opt-variants strip__toggle', role: 'radiogroup', 'aria-label': 'Model shown in the viewer' });
  for (const [value, label] of [['original', 'Original'], ['optimized', 'Optimized']] as const) {
    const id = `opt-variant-${value}`;
    const off = !actions.variantToggle.enabled || (value === 'optimized' && !actions.variantToggle.optimizedEnabled);
    const input = el('input', { type: 'radio', name: 'opt-variant', id, value, ...(off ? { disabled: true } : {}) });
    input.checked = actions.variantToggle.value === value;
    input.addEventListener('change', () => { if (input.checked) cb.onVariant(value); });
    group.append(el('label', { for: id }, input, label));
  }
  // The main action is amber: Create before there is a usable copy, Download once there is one.
  const createIsMain = !actions.download.enabled;
  const why = (id: string, text: string | null) => (text ? el('span', { class: 'sr-only', id }, text) : null);
  const preview = el('button', { type: 'button', class: `btn${createIsMain ? ' btn--primary' : ''}`, id: 'opt-preview', ...(actions.preview.enabled ? {} : { disabled: true, 'aria-describedby': 'opt-preview-why', title: actions.preview.why ?? undefined }) }, CREATE_LABEL);
  preview.addEventListener('click', () => cb.onPreview());
  const download = el('button', { type: 'button', class: `btn${createIsMain ? '' : ' btn--primary'}`, id: 'opt-download', ...(actions.download.enabled ? {} : { disabled: true, 'aria-describedby': 'opt-download-why', title: actions.download.why ?? undefined }) }, DOWNLOAD_LABEL);
  download.addEventListener('click', () => cb.onDownload());
  const buttons = el('div', { class: 'strip__buttons' }, preview);
  const previewWhy = why('opt-preview-why', actions.preview.enabled ? null : actions.preview.why);
  if (previewWhy) buttons.append(previewWhy);
  if (actions.cancel.visible) {
    const cancel = el('button', { type: 'button', class: 'btn', id: 'opt-cancel' }, 'Cancel');
    cancel.addEventListener('click', () => cb.onCancel());
    buttons.append(cancel);
  }
  buttons.append(download);
  const downloadWhy = why('opt-download-why', actions.download.enabled ? null : actions.download.why);
  if (downloadWhy) buttons.append(downloadWhy);

  const status = el('div', { class: 'strip__status' },
    el('p', { class: `opt-status${model.status.tone === 'error' ? ' opt-status--error' : model.status.tone === 'ok' ? ' opt-status--ok' : ''}`, id: 'opt-status', role: 'status', 'aria-live': 'polite', tabindex: -1 }, model.status.text),
    model.status.reasons.length > 0 ? el('ul', { class: 'opt-note', id: 'opt-reasons' }, ...model.status.reasons.slice(0, 6).map((r) => el('li', {}, r))) : null,
    model.progress ? el('progress', { class: 'opt-progress', id: 'opt-progress', max: 100, value: Math.round(model.progress.fraction * 100), 'aria-label': 'Optimization progress' }) : null,
    model.progress ? el('p', { class: 'opt-note', id: 'opt-progress-text' }, model.progress.text) : null);

  const proof = model.result && model.result.proof.length > 0
    ? el('ul', { class: 'strip__proof', id: 'opt-proof', 'aria-label': 'What the verification checked' },
      ...model.result.proof.map((p) => el('li', { class: `proof proof--${p.status}`, 'data-proof': p.id, 'data-status': p.status, ...(p.detail ? { title: p.detail } : {}) },
        el('span', { class: 'proof__mark', 'aria-hidden': 'true' }, p.status === 'preserved' ? '\u2713' : p.status === 'changed' ? '\u2715' : p.status === 'not-applicable' ? '\u2013' : '?'),
        el('span', {}, p.label), el('span', { class: 'sr-only' }, ` (${p.status.replace('-', ' ')})`))))
    : null;

  const right = el('div', { class: 'strip__col strip__col--actions' },
    el('div', { class: 'strip__togglerow' }, group, model.originalPreserved ? el('span', { class: 'strip__badge', id: 'opt-preserved' }, 'Original preserved') : null),
    buttons, status, proof);

  // ---- explanation of the result, then the advanced disclosure (collapsed by default) ------------------------------------
  const explain = model.result && model.result.explain.length > 0
    ? el('details', { class: 'strip__explain', id: 'opt-explain', open: true }, el('summary', {}, 'What was done'), el('ul', { class: 'opt-note' }, ...model.result.explain.map((t) => el('li', {}, t))))
    : null;
  const adv = model.advanced;
  const toggle = el('button', { type: 'button', class: 'strip__advanced', id: 'opt-advanced', 'aria-expanded': adv.open ? 'true' : 'false', 'aria-controls': 'opt-advanced-body' }, 'Advanced');
  toggle.addEventListener('click', () => cb.onAdvancedToggle(!adv.open));
  const advBody = el('div', { class: 'strip__advbody', id: 'opt-advanced-body', ...(adv.open ? {} : { hidden: true }) });
  if (adv.open) advBody.append(...advancedContent(model, cb));

  root.append(el('div', { class: 'strip__main' }, left, middle, right));
  if (explain) root.append(explain);
  root.append(el('div', { class: 'strip__adv' }, toggle, advBody));

  const target = model.focus ? FOCUS_ID[model.focus] : activeId;
  if (target) [...root.querySelectorAll<HTMLElement>('[id]')].find((e) => e.id === target)?.focus();
  root.scrollTop = scrollTop;
}

function advancedContent(model: StripModel, cb: OptimizeStripCallbacks): Node[] {
  const adv = model.advanced;
  const locked = model.cleanup.disabled;
  const check = (id: string, label: string, note: string, checked: boolean, change: (v: boolean) => void) => {
    const input = el('input', { type: 'checkbox', id, ...(locked ? { disabled: true } : {}) });
    input.checked = checked;
    input.addEventListener('change', () => change(input.checked));
    return el('div', { class: 'opt-check' }, input, el('label', { for: id }, label, el('small', {}, note)));
  };
  const out: Node[] = [
    check('opt-dedup', 'Share exact duplicate data', 'Identical vertex data and image files are stored once. Materials, meshes, names and parts always stay separate.', adv.dedup, (dedup) => cb.onOptions({ dedup, prune: adv.prune })),
    check('opt-prune', 'Remove ghost data', 'Only meshes, materials, textures and data that no node, material, variant or animation refers to.', adv.prune, (prune) => cb.onOptions({ dedup: adv.dedup, prune })),
  ];
  if (model.budget.enabled) out.push(el('p', { class: 'opt-note' }, 'With the file-size budget on, texture sizes are chosen by the budget; the per-texture sizes below are not used.'));
  if (adv.textures.length === 0) out.push(el('p', { class: 'opt-note' }, 'This file has no textures.'));
  else {
    const body = el('tbody');
    for (const row of adv.textures) {
      const inputId = `opt-max-${row.textureIndex}`;
      const off = model.resize.disabled || !row.resizable || model.budget.enabled;
      const err = adv.errors.get(row.textureIndex);
      const input = el('input', { type: 'number', id: inputId, min: 1, step: 1, inputmode: 'numeric', value: adv.inputs.get(row.textureIndex) ?? '', 'aria-label': `Largest side in pixels for ${row.name}`, ...(off ? { disabled: true } : {}), ...(err ? { 'aria-invalid': 'true', 'aria-describedby': `${inputId}-error` } : {}) });
      input.addEventListener('input', () => cb.onMax(row.textureIndex, input.value));
      body.append(el('tr', { 'data-texture': row.textureIndex },
        el('th', { scope: 'row' }, row.name, !row.resizable && row.reason ? el('div', { class: 'opt-note' }, row.reason) : null),
        el('td', {}, row.width && row.height ? `${row.width} ${times} ${row.height}` : 'unknown', el('div', { class: 'opt-note' }, row.byteLength !== null ? formatBytes(row.byteLength) : '')),
        el('td', {}, input, err ? el('div', { class: 'opt-note opt-status--error', id: `${inputId}-error` }, err) : null),
        el('td', { class: 'opt-result' }, adv.results.get(row.textureIndex) ?? '')));
    }
    out.push(el('table', { class: 'opt-table', id: 'opt-textures' }, el('caption', { class: 'opt-note' }, 'Textures'),
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Texture'), el('th', { scope: 'col' }, 'Size'), el('th', { scope: 'col' }, 'Largest side (px)'), el('th', { scope: 'col' }, 'Result'))), body));
  }
  const discard = el('button', { type: 'button', class: 'btn', id: 'opt-discard', ...(model.actions.discard.enabled ? {} : { disabled: true }) }, 'Discard copy');
  discard.addEventListener('click', () => cb.onDiscard());
  out.push(el('div', { class: 'opt-actions' }, discard));
  return out;
}