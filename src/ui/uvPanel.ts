// "Adjust UV mapping" controls for the editor dock (#editor-uv). Pure DOM: the state is a UvEditState (editDetailModel), the
// panel reports edits through callbacks. Values are patched in place while typing so focus and caret are never lost.
import { el } from './dom';
import { uvBlockReason, uvReadouts, uvSetLock, uvSetOffset, uvSetRepeatSize, uvSetRotation, uvSetScale, type AutoMatchResult, type UvEditState } from './editDetailModel';

export interface UvPanelCallbacks {
  /** Both scales after the edit (with Lock proportions the other axis already follows); `axis` names the input that changed. */
  onUvScale?(u: number, v: number, axis?: 'u' | 'v'): void;
  onUvRotation?(deg: number): void;
  onUvOffset?(u: number, v: number, axis?: 'u' | 'v'): void;
  onUvLock?(lock: boolean): void;
  /** Size of one repeat in centimetres per axis. */
  onUvRepeat?(cmU: number, cmV: number, axis?: 'u' | 'v'): void;
  onUvEditAnyway?(): void;
  /** The Auto-match texture scale button: `reference` = the part to match to, null = the median of all textured parts. */
  onAutoMatch?(reference: number | null, targetDensityPxM?: number | null): void;
  /** "Match to a part": start (true) or cancel (false) picking the part to match to in the viewer or the object list. */
  onMatchPick?(on: boolean): void;
  onUvReset?(): void;
}

export const UV_EDIT_ANYWAY_LABEL = 'Edit anyway';
export const UV_RESET_LABEL = 'Reset UV mapping';
export const UV_AUTO_MATCH_LABEL = 'Auto-match texture scale';
export const UV_MATCH_PICK_LABEL = 'Match to a part…';
export const UV_MATCH_PICK_CANCEL = 'Cancel picking';
export const UV_MATCH_PICK_NOTE = 'Click the part to match to, in the viewer or in the Objects list. The part you are editing gets the same scale (texel density when both have a texture, otherwise the same UV checker size).';
export const UV_ADVANCED_LABEL = 'Advanced';
export const UV_DEFAULT_REFERENCE_NOTE = 'default 512 px/m';

/** The readout lines of an Auto-match result: reference, then one line per changed part, then the skipped parts with reasons. */
export function uvMatchLines(r: AutoMatchResult): { reference: string; changed: string[]; skipped: string[]; target: string | null } {
  const d = Math.round(r.reference.densityPxM);
  if (r.reference.mode) {
    const first = r.changed[0];
    const repeat = first ? `; one repeat now ${fmtCm(first.repeatSize.u)} × ${fmtCm(first.repeatSize.v)} cm` : '';
    return {
      reference: r.reference.mode === 'texel' ? `Matched to ${r.reference.sourcePart}: ${d} px/m texel density${repeat}` : `Matched to ${r.reference.sourcePart}: same UV checker size${repeat}`,
      target: null,
      changed: r.changed.map((c) => `${c.name}: scale ${fmt(c.scaleU)} × ${fmt(c.scaleV)}`),
      skipped: r.skipped.map((s) => `${s.name}: ${s.reason}`),
    };
  }
  const src = r.reference.sourcePart === 'your target' ? 'your target' : r.reference.source === 'default' ? UV_DEFAULT_REFERENCE_NOTE
    : 'median of ' + (r.reference.sourceParts?.length ? r.reference.sourceParts : r.reference.sourcePart ? [r.reference.sourcePart] : ['other parts']).join(', ');
  const first = r.changed[0];
  return {
    reference: `Reference density: ${d} px/m (${src})`,
    target: first ? `Target size of one repeat: ${fmtCm(first.repeatSize.u)} × ${fmtCm(first.repeatSize.v)} cm` : null,
    changed: r.changed.map((c) => `${c.name}: scale ${fmt(c.scaleU)} × ${fmt(c.scaleV)} (one repeat ${fmtCm(c.repeatSize.u)} × ${fmtCm(c.repeatSize.v)} cm)`),
    skipped: r.skipped.map((s) => `${s.name}: ${s.reason}`),
  };
}

const fmt = (n: number): string => String(Math.round(n * 1000) / 1000);
const fmtCm = (m: number): string => String(Math.round(m * 1000) / 10);
/** Latest state per panel element, so an input can be applied locally before the owner pushes its own state. */
const current = new WeakMap<HTMLElement, UvEditState>();

export function uvDensityText(uv: UvEditState): string {
  const d = uvReadouts(uv).texelDensity;
  if (!d) return 'Texel density: not known';
  const u = Math.round(d.u); const v = Math.round(d.v);
  return u === v ? `Texel density: ${u} px/m` : `Texel density: ${u} px/m across, ${v} px/m up`;
}

export function uvRepeatText(uv: UvEditState): string {
  const r = uvReadouts(uv).repeatMetres;
  return r ? `One repeat covers ${fmtCm(r.u)} × ${fmtCm(r.v)} cm` : 'Size of one repeat: not known';
}

export function renderUvPanel(uv: UvEditState, cb: UvPanelCallbacks = {}): HTMLElement {
  const root = el('div', { id: 'editor-uv', class: 'editor-uv' });
  current.set(root, uv);
  const read = (id: string): number => {
    const t = root.querySelector<HTMLInputElement>(`#${id}`)!.value.trim();
    return t === '' ? NaN : Number(t);
  };
  const num = (id: string, label: string, aria = label): HTMLElement => el('label', { class: 'editor-uv__field', for: id }, label,
    el('input', { type: 'number', id, step: 'any', inputmode: 'decimal', 'aria-label': aria }));
  const apply = (next: UvEditState): UvEditState => { current.set(root, next); patchUvPanel(root, next); return next; };
  const on = (id: string, fn: (prev: UvEditState) => UvEditState, after: () => void): void => {
    root.querySelector<HTMLInputElement>(`#${id}`)!.addEventListener('input', () => { apply(fn(current.get(root)!)); after(); });
  };

  const lock = el('input', { type: 'checkbox', id: 'uv-lock', checked: true });
  lock.addEventListener('change', () => { apply(uvSetLock(current.get(root)!, lock.checked)); cb.onUvLock?.(lock.checked); });
  const reset = el('button', { type: 'button', class: 'btn', id: 'uv-reset' }, UV_RESET_LABEL);
  reset.addEventListener('click', () => cb.onUvReset?.());
  const anyway = el('button', { type: 'button', class: 'btn', id: 'uv-edit-anyway', hidden: true }, UV_EDIT_ANYWAY_LABEL);
  anyway.addEventListener('click', () => cb.onUvEditAnyway?.());

  const pick = el('button', { type: 'button', class: 'btn btn--primary', id: 'uv-match-pick' }, UV_MATCH_PICK_LABEL);
  pick.addEventListener('click', () => cb.onMatchPick?.(!(current.get(root)?.picking ?? false)));
  const auto = el('button', { type: 'button', class: 'btn', id: 'uv-auto-match' }, UV_AUTO_MATCH_LABEL);
  const target = el('input', { type: 'number', id: 'uv-match-density', min: 1, step: 'any', inputmode: 'decimal', placeholder: 'median', 'aria-label': 'Target texel density in px/m (empty = median of the other textured parts)', title: 'Target texel density (px/m). Empty: the median of the other textured parts.' }) as HTMLInputElement;
  auto.addEventListener('click', () => { const v = Number(target.value); cb.onAutoMatch?.(null, target.value.trim() !== '' && Number.isFinite(v) && v > 0 ? v : null); });
  const matchRow = el('div', { class: 'editor-uv__matchrow' }, pick, auto, el('label', { for: 'uv-match-density', class: 'editor-uv__target' }, 'at ', target, ' px/m'));
  const pickNote = el('p', { class: 'opt-note', id: 'uv-pick-note', role: 'status', 'aria-live': 'polite', hidden: true }, UV_MATCH_PICK_NOTE);
  const autoWhy = el('p', { class: 'opt-note', id: 'uv-auto-why', role: 'status', hidden: true });
  const advanced = el('details', { class: 'editor-uv__advanced', id: 'uv-advanced' }, el('summary', {}, UV_ADVANCED_LABEL),
    el('div', { class: 'editor-uv__grid' }, num('uv-scale-u', 'Scale U (horizontal tiling)', 'Scale U'), num('uv-scale-v', 'Scale V (vertical tiling)', 'Scale V')),
    el('label', { class: 'editor-uv__lock', for: 'uv-lock' }, lock, 'Lock proportions'),
    el('div', { class: 'editor-uv__grid' }, num('uv-rotation', 'Rotation (degrees)', 'Rotation in degrees')),
    el('div', { class: 'editor-uv__grid' }, num('uv-offset-u', 'Offset U (slide across)', 'Offset U'), num('uv-offset-v', 'Offset V (slide up)', 'Offset V')),
    el('div', { class: 'editor-uv__grid' }, num('uv-repeat-u', 'Size of one repeat, across (cm)', 'Size of one repeat across, in centimetres'), num('uv-repeat-v', 'Size of one repeat, up (cm)', 'Size of one repeat up, in centimetres')));

  root.append(
    el('p', { class: 'opt-note opt-status--error', id: 'uv-block', role: 'status', hidden: true }),
    anyway,
    matchRow,
    pickNote,
    autoWhy,
    el('div', { class: 'editor-uv__match', id: 'uv-match', role: 'status', 'aria-live': 'polite', hidden: true }),
    advanced,
    el('p', { class: 'opt-note', id: 'uv-density', role: 'status', 'aria-live': 'polite' }),
    el('p', { class: 'opt-note', id: 'uv-repeat-out' }),
    el('p', { class: 'opt-note opt-status--error', id: 'uv-error', role: 'alert', hidden: true }),
    reset,
  );

  for (const axis of ['u', 'v'] as const) {
    on(`uv-scale-${axis}`, (p) => uvSetScale(p, axis, read(`uv-scale-${axis}`)), () => cb.onUvScale?.(read('uv-scale-u'), read('uv-scale-v'), axis));
    on(`uv-offset-${axis}`, (p) => uvSetOffset(p, axis, read(`uv-offset-${axis}`)), () => cb.onUvOffset?.(read('uv-offset-u'), read('uv-offset-v'), axis));
    on(`uv-repeat-${axis}`, (p) => uvSetRepeatSize(p, axis, read(`uv-repeat-${axis}`) / 100), () => cb.onUvRepeat?.(read('uv-repeat-u'), read('uv-repeat-v'), axis));
  }
  on('uv-rotation', (p) => uvSetRotation(p, read('uv-rotation')), () => cb.onUvRotation?.(read('uv-rotation')));
  patchUvPanel(root, uv);
  return root;
}

/** Updates values, readouts, disabled state and messages in place. The input being edited is never overwritten. */
export function patchUvPanel(root: ParentNode, uv: UvEditState): void {
  const q = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`);
  if (root instanceof HTMLElement) current.set(root, uv);
  const block = uvBlockReason(uv);
  const t = uv.transform;
  const readouts = uvReadouts(uv);
  const set = (id: string, value: number | null): void => {
    const input = q<HTMLInputElement>(id);
    if (!input) return;
    input.disabled = block !== null || value === null;
    if (document.activeElement === input) return;
    input.value = value === null ? '' : fmt(value);
  };
  set('uv-scale-u', t.scaleU); set('uv-scale-v', t.scaleV);
  set('uv-rotation', t.rotationDeg);
  set('uv-offset-u', t.offsetU); set('uv-offset-v', t.offsetV);
  set('uv-repeat-u', readouts.repeatMetres ? Number(fmtCm(readouts.repeatMetres.u)) : null);
  set('uv-repeat-v', readouts.repeatMetres ? Number(fmtCm(readouts.repeatMetres.v)) : null);
  // A repeat size not measured stays off even without a block, so the empty field is explained by the readout text.
  const lock = q<HTMLInputElement>('uv-lock');
  if (lock) { lock.checked = uv.lock; lock.disabled = block !== null; }
  const reset = q<HTMLButtonElement>('uv-reset');
  if (reset) reset.disabled = block !== null;
  const text = q('uv-block');
  if (text) { text.textContent = block ?? ''; text.hidden = block === null; }
  const anyway = q('uv-edit-anyway');
  if (anyway) anyway.hidden = !(uv.baked !== null && !uv.editAnyway && !uv.blockReason);
  const dens = q('uv-density'); if (dens) dens.textContent = uvDensityText(uv);
  const rep = q('uv-repeat-out'); if (rep) rep.textContent = uvRepeatText(uv);
  const auto = q<HTMLButtonElement>('uv-auto-match');
  // Auto-match also works with no part selected (then on every tiled part); only a real refusal of this part turns it off.
  const pick = q<HTMLButtonElement>('uv-match-pick');
  if (pick) {
    pick.textContent = uv.picking ? UV_MATCH_PICK_CANCEL : UV_MATCH_PICK_LABEL;
    pick.disabled = uv.wholeModel === true || (uv.blockReason !== null && !uv.picking);
    pick.title = uv.wholeModel ? 'Select the part to change first, then pick the part to match to.' : '';
  }
  const note = q('uv-pick-note'); if (note) note.hidden = !uv.picking;
  const noTexture = uv.matchChoices && uv.matchChoices.length === 0 ? 'No part of this model has a base-colour texture with a known size.' : null;
  const why = uv.autoSkip ?? noTexture;
  if (auto) auto.disabled = why !== null || uv.picking === true || (uv.blockReason !== null && uv.wholeModel !== true);
  const autoWhy = q('uv-auto-why');
  if (autoWhy) { const t = why ? `Auto-match: ${why} Use "${UV_MATCH_PICK_LABEL}" to give this part the UV scale of another part.` : null; autoWhy.textContent = t ?? ''; autoWhy.hidden = t === null || uv.wholeModel === true; }
  patchMatch(q('uv-match'), uv);
  const err = q('uv-error'); if (err) { err.textContent = uv.error ?? ''; err.hidden = uv.error === null; }
}

function patchMatch(box: HTMLElement | null, uv: UvEditState): void {
  if (!box) return;
  const m = uv.match;
  box.replaceChildren();
  box.hidden = m === null;
  if (!m) return;
  const lines = uvMatchLines(m.result);
  const p = (text: string, id?: string): HTMLElement => el('p', id ? { class: 'opt-note', id } : { class: 'opt-note' }, text);
  const list = (id: string, title: string, items: string[]): void => {
    if (items.length === 0) return;
    box.append(el('p', { class: 'opt-note' }, title), el('ul', { id, class: 'editor-uv__list' }, ...items.map((i) => el('li', {}, i))));
  };
  box.append(p(lines.reference, 'uv-match-reference'));
  if (lines.target) box.append(p(lines.target, 'uv-match-target'));
  list('uv-match-changed', 'Changed:', lines.changed);
  list('uv-match-skipped', 'Left alone:', lines.skipped);
  if (m.result.changed.length === 0 && m.result.skipped.length === 0) box.append(p('Nothing to match.'));
  if (m.manualOverride) box.append(p('You changed the mapping by hand, so your values are kept.', 'uv-match-manual'));
}
