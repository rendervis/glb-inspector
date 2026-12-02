// The "Reduce file size" strip, rendered as a pure function of a StripModel. Native controls only, in reading order. This
// module imports no session, controller or analysis code: it shows what the model says and forwards events. Whether
// Download or the toggle is enabled was decided in optimizeStripModel.ts; nothing here re-derives it.
import type { PreviewVariant } from '../controller';
import type { CompressionChoice } from '../optimize/runPlan';
import type { PlacementChoice } from '../optimize/placement';
import type { CleanupPreset, ResizePreset } from '../optimize/stripOptions';
import { formatBytes } from '../sizeCheck';
import { clear, el } from './dom';
import { DOWNLOAD_LABEL, type FocusTarget, type StripModel } from './optimizeStripModel';

export interface OptimizeStripCallbacks {
  /** The entry button: open the editor for the current view mode. */
  onEditDetail?(): void;
  /** Undo the last verified change (one level). */
  onUndo?(): void;
  /** Advanced: remove the Edit mode levels of detail. */
  onClearEdited?(): void;
  /** Kept for callers; the cleanup preset is no longer a main-strip control (cleanup is automatic, see Advanced). */
  onCleanup?(preset: Exclude<CleanupPreset, 'custom'>): void;
  onPreview(): void;
  onCancel(): void;
  onDownload(): void;
  onVariant(variant: PreviewVariant): void;
  onAdvancedToggle(open: boolean): void;
  /** Advanced: the two cleanup checkboxes. */
  onOptions(options: { dedup: boolean; prune: boolean }): void;
  /** Advanced: "Compress geometry" (only the choices the profile allows are listed). */
  onCompression?(compression: CompressionChoice): void;
  /** Advanced: "Largest shape change (mm)"; the wiring clamps it to 0.1 to 10. */
  onMaxDeviation?(mm: number): void;
  /** Advanced: "Store textures in a smaller format". */
  onEncode?(encode: boolean): void;
  onMax(textureIndex: number, raw: string): void;
  onDiscard(): void;
  /** "Lowest allowed texture resolution" changed. */
  onBudgetFloor?(floor: ResizePreset): void;
  /** "Edit budgets": open the Budgets dialog. */
  onEditBudgets?(): void;
  /** Advanced: placement and unit fix. */
  onPlacement?(choice: PlacementChoice): void;
  /** The strip line's button: open Advanced and focus the placement control. */
  onRevealPlacement?(): void;
  /** The floor hint's button: open the editor's pivot group. It never applies anything. */
  onRevealPivot?(): void;
}

export const CLEANUP_LABELS: ReadonlyArray<readonly [Exclude<CleanupPreset, 'custom'>, string]> = [
  ['prune+dedup', 'Remove ghost data + share duplicates'],
  ['prune', 'Remove ghost data only'],
  ['none', 'None'],
];
export const FLOOR_LABELS: ReadonlyArray<readonly [ResizePreset, string]> = [
  ['keep', 'Do not resize textures'],
  [4096, '4096 px'],
  [2048, '2048 px'],
  [1024, '1024 px'],
  [512, '512 px'],
];

const FLOOR_TIP = 'The file-size target and the largest texture side come from Budgets. If the copy is still too large and resizing is allowed, up to three smaller resolutions are tried down to this one, each made from the original, and the first verified copy under the target is kept.';
export const FLOOR_EXPLAIN = 'The Budgets texture limit is always applied first. This value allows extra, larger reductions only when the copy is still above the file-size target, and never below this value.';
const FOCUS_ID: Record<FocusTarget, string> = { preview: 'opt-preview', cancel: 'opt-cancel', status: 'opt-status', 'resize-select': 'opt-budget-floor', 'placement-units': 'opt-place-units' };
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

function floorHintLine(text: string, cb: OptimizeStripCallbacks): HTMLElement {
  const b = el('button', { type: 'button', class: 'btn', id: 'opt-floor-hint-reveal' }, 'Show pivot options');
  b.addEventListener('click', () => cb.onRevealPivot?.());
  return el('p', { class: 'opt-note', id: 'opt-floor-hint' }, text, ' ', b);
}

function revealButton(cb: OptimizeStripCallbacks): HTMLElement {
  const b = el('button', { type: 'button', class: 'btn', id: 'opt-placement-reveal' }, 'Show Fix units');
  b.addEventListener('click', () => cb.onRevealPlacement?.());
  return b;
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

  // ---- left: what to do -------------------------------------------------------------------------------------------------
  const edit = el('button', { type: 'button', class: 'btn', id: 'opt-edit-budgets' }, 'Edit budgets');
  edit.addEventListener('click', () => cb.onEditBudgets?.());
  const fields: HTMLElement[] = [
    el('p', { class: 'opt-note', id: 'opt-target-line' }, model.target.text, ' ', edit),
    el('p', { class: 'opt-note', id: 'opt-texture-limit-line' }, model.target.limitText),
    ...(model.target.capText ? [el('p', { class: 'opt-note', id: 'opt-cap-line' }, model.target.capText)] : []),
    ...(model.floorHint ? [floorHintLine(model.floorHint, cb)] : []),
    ...(model.placementLine ? [el('p', { class: 'opt-note', id: 'opt-placement-line' }, model.placementLine, ' ', revealButton(cb))] : []),
    ...(model.compressionNote ? [el('p', { class: 'opt-note', id: 'opt-compression-note' }, model.compressionNote)] : []),
    el('p', { class: 'opt-note', id: 'opt-budget-note' }, 'Lowering texture resolution loses detail. The target is not guaranteed: the smallest verified copy is shown if it cannot be reached.'),
  ];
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
    if (r.verdictLine) middle.append(el('p', { class: 'strip__verdict', id: 'opt-verdict' }, r.verdictLine));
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
  const describedBy = [actions.preview.enabled ? null : 'opt-preview-why', model.replaceNote ? 'opt-replace-note' : null, model.overrideNote ? 'opt-override-note' : null].filter(Boolean).join(' ');
  const preview = el('button', { type: 'button', class: `btn${createIsMain ? ' btn--primary' : ''}`, id: 'opt-preview', ...(actions.preview.enabled ? {} : { disabled: true, title: actions.preview.why ?? undefined }), ...(describedBy ? { 'aria-describedby': describedBy } : {}) }, actions.previewLabel);
  preview.addEventListener('click', () => cb.onPreview());
  const download = el('button', { type: 'button', class: `btn${createIsMain ? '' : ' btn--primary'}`, id: 'opt-download', ...(actions.download.enabled ? {} : { disabled: true, 'aria-describedby': 'opt-download-why', title: actions.download.why ?? undefined }) }, DOWNLOAD_LABEL);
  download.addEventListener('click', () => cb.onDownload());
  const buttons = el('div', { class: 'strip__buttons' }, preview);
  const previewWhy = why('opt-preview-why', actions.preview.enabled ? null : actions.preview.why);
  if (previewWhy) buttons.append(previewWhy);
  if (model.replaceNote) buttons.append(el('span', { class: 'opt-note', id: 'opt-replace-note' }, model.replaceNote));
  if (model.overrideNote) buttons.append(el('span', { class: 'opt-note opt-note--warn', id: 'opt-override-note', role: 'note' }, model.overrideNote));
  if (model.canUndo) {
    const undoButton = el('button', { type: 'button', class: 'btn', id: 'opt-undo', title: 'Bring back the copy from before the last change' }, 'Undo last change');
    undoButton.addEventListener('click', () => cb.onUndo?.());
    buttons.append(undoButton);
  }
  const editButton = el('button', { type: 'button', class: 'btn', id: 'opt-edit-detail', ...(actions.edit.enabled ? {} : { disabled: true, ...(actions.edit.why ? { 'aria-describedby': 'opt-edit-why', title: actions.edit.why } : {}) }) }, actions.edit.label);
  editButton.addEventListener('click', () => cb.onEditDetail?.());
  // Edit detail is a secondary action: it sits below the result, so Create, Download and the result stay visible in a
  // short strip (1024 x 600) without scrolling it.
  const editRow = el('div', { class: 'strip__buttons strip__buttons--secondary' }, editButton);
  const editWhy = why('opt-edit-why', actions.edit.enabled ? null : actions.edit.why);
  if (editWhy) editRow.append(editWhy);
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
    buttons, status, proof, editRow);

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

/** "Lowest allowed texture resolution" (Advanced): only the options Budgets allows, its explanation, and the clamp note. */
function floorControl(model: StripModel, cb: OptimizeStripCallbacks): HTMLElement {
  const f = model.floor;
  const select = el('select', { id: 'opt-budget-floor', 'aria-describedby': ['opt-floor-explain', f.note ? 'opt-floor-note' : '', f.unavailableReason ? 'opt-resize-note' : ''].filter(Boolean).join(' '), ...(f.disabled ? { disabled: true } : {}) });
  for (const value of f.options) select.append(option(String(value), FLOOR_LABELS.find(([v]) => v === value)?.[1] ?? `${value} px`, f.value === value));
  select.value = String(f.value);
  select.addEventListener('change', () => cb.onBudgetFloor?.(presetOf(select.value)));
  const extra = el('div', {},
    el('p', { class: 'opt-note', id: 'opt-floor-explain' }, FLOOR_EXPLAIN),
    f.note ? el('p', { class: 'opt-note', id: 'opt-floor-note', role: 'status' }, f.note) : null,
    f.unavailableReason ? el('p', { class: 'opt-note opt-status--error', id: 'opt-resize-note' }, `Resizing is unavailable: ${f.unavailableReason}`) : null);
  return field('opt-budget-floor', 'Lowest allowed texture resolution', FLOOR_TIP, select, extra);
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
    check('opt-encode', 'Store textures in a smaller format', 'Re-encodes a texture as JPEG (or WebP where the destination allows it) only when the result stays within a measured tolerance for how the texture is used. Otherwise it is kept as it is.', adv.encode.checked, (encode) => cb.onEncode?.(encode)),
  ];
  if (adv.compression.choices.length > 0) {
    const select = el('select', { id: 'opt-compression', ...(locked ? { disabled: true } : {}) });
    for (const c of adv.compression.choices) select.append(option(c.value, c.label, adv.compression.value === c.value));
    select.value = adv.compression.value;
    select.addEventListener('change', () => cb.onCompression?.(select.value as CompressionChoice));
    out.push(field('opt-compression', 'Compress geometry', 'Stores geometry in a compressed form (Draco or Meshopt) that only some viewers can open. Only the compressions the destination allows are listed. The copy is decoded again and checked against the original before it can be downloaded.', select));
  }
  {
    const input = el('input', { type: 'number', id: 'opt-max-deviation', min: 0.1, max: 10, step: 0.1, inputmode: 'decimal', value: String(adv.maxDeviationMm), ...(locked ? { disabled: true } : {}) });
    input.addEventListener('change', () => { const mm = Number(input.value); if (Number.isFinite(mm)) cb.onMaxDeviation?.(mm); });
    out.push(field('opt-max-deviation', 'Largest shape change (mm)', 'How far simplification may move the surface of any part, measured on the finished copy in both directions. Simplification only runs when the model has more triangles than the budget. If the budget cannot be reached within this limit the copy keeps the reductions and says so. 0.1 to 10 mm.', input));
  }
  out.push(floorControl(model, cb));
  if (adv.encode.note) out.push(el('p', { class: 'opt-note', id: 'opt-webp-note' }, adv.encode.note));
  if (adv.textures.length === 0) out.push(el('p', { class: 'opt-note' }, 'This file has no textures.'));
  else {
    const body = el('tbody');
    for (const row of adv.textures) {
      const inputId = `opt-max-${row.textureIndex}`;
      const off = model.floor.disabled || !row.resizable;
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
  const pl = model.placement;
  if (pl.kind === 'text') out.push(el('p', { class: 'opt-note', id: 'opt-placement-note' }, pl.text));
  else if (pl.kind === 'controls') {
    const fire = (unitFactor: number | null) => cb.onPlacement?.({ anchor: pl.anchor, move: pl.move, unitFactor });
    const box: Node[] = [el('p', { class: 'opt-note' }, el('strong', {}, 'Placement'))];
    if (pl.units) {
      const select = el('select', { id: 'opt-place-units', ...(locked ? { disabled: true } : {}) });
      for (const c of pl.units.choices) select.append(option(c.value, c.label, pl.units.value === c.value));
      select.value = pl.units.value;
      select.addEventListener('change', () => fire(select.value === 'none' ? null : Number(select.value)));
      box.push(field('opt-place-units', 'Fix units', 'Scales the whole model about its base centre by the chosen factor. Only the top-level transforms change; nothing is chosen unless you pick it.', select));
    }
    out.push(el('div', { class: 'strip__placement', id: 'opt-placement' }, ...box));
  }
  if (adv.editedParts > 0) {
    const clearEdits = el('button', { type: 'button', class: 'btn', id: 'opt-edit-clear', ...(locked || model.actions.edit.active ? { disabled: true } : {}) }, 'Clear');
    clearEdits.addEventListener('click', () => cb.onClearEdited?.());
    out.push(el('p', { class: 'opt-note', id: 'opt-edited' }, `Edited detail: ${adv.editedParts} part${adv.editedParts === 1 ? '' : 's'} `, clearEdits));
  }
  const discard = el('button', { type: 'button', class: 'btn', id: 'opt-discard', ...(model.actions.discard.enabled ? {} : { disabled: true }) }, 'Discard copy');
  discard.addEventListener('click', () => cb.onDiscard());
  out.push(el('div', { class: 'opt-actions' }, discard));
  return out;
}