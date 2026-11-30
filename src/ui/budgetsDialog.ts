import { DEFAULT_BUDGETS, parseBudget, type BudgetKey, type Budgets, type Destination } from '../settings';
import { PROFILES, profileById } from '../profiles/data';
import { afterBudgetEdit, destinationLabel, pickProfile } from '../profiles/destination';
import type { ProfileId, Rule } from '../profiles/types';
import { byId, clear, el } from './dom';

const FIELDS: Array<{ key: BudgetKey; input: string; error: string; origin: string }> = [
  { key: 'fileSizeMiB', input: 'threshold-input', error: 'threshold-error', origin: 'threshold-origin' },
  { key: 'maxTriangles', input: 'max-triangles-input', error: 'max-triangles-error', origin: 'max-triangles-origin' },
  { key: 'maxMaterials', input: 'max-materials-input', error: 'max-materials-error', origin: 'max-materials-origin' },
  { key: 'maxTextureDimension', input: 'max-texture-input', error: 'max-texture-error', origin: 'max-texture-origin' },
];

const RULE_DATE = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const readDate = (iso: string) => { const d = new Date(`${iso}T00:00:00Z`); return Number.isNaN(d.getTime()) ? iso : RULE_DATE.format(d); };

/** The budget a tool-recommendation budget rule stands for. Published platform rules keep their published limit. */
const RULE_BUDGET: Partial<Record<Rule['id'], BudgetKey>> = { 'file-size-max': 'fileSizeMiB', 'triangles-max': 'maxTriangles', 'materials-max': 'maxMaterials', 'texture-max-side': 'maxTextureDimension' };

function ruleItem(rule: Rule, budgets: Budgets): HTMLLIElement {
  const live = rule.source === 'tool-recommendation' ? RULE_BUDGET[rule.id] : undefined;
  const shown = live ? budgets[live] : rule.limit;
  const limit = shown === undefined ? '' : ` \u00b7 limit ${Array.isArray(shown) ? shown.join(', ') : (shown as number).toLocaleString('en-US')}`;
  const item = el('li', {}, el('strong', {}, rule.label), ` (${rule.kind === 'required' ? 'Required' : 'Advisory'}${limit})`);
  if (rule.source === 'tool-recommendation') {
    item.append(el('span', { class: 'rule-list__meta' }, 'Tool recommendation'));
  } else {
    const source = el('span', { class: 'rule-list__meta' }, el('a', { href: rule.source.url, target: '_blank', rel: 'noopener noreferrer' }, rule.source.title), ` \u00b7 read ${readDate(rule.source.read)}`);
    if (rule.source.via) source.append(` \u00b7 via ${rule.source.via}`);
    item.append(source);
  }
  if (rule.note) item.append(el('span', { class: 'rule-list__meta' }, rule.note));
  return item;
}

/**
 * Wires the budgets dialog. Invalid input keeps the last valid value and says so; valid input is applied immediately
 * (the inspection is recomputed from stored measurements, with no re-analysis and no model reload).
 */
export function setupBudgetsDialog(
  initial: Budgets,
  onChange: (key: BudgetKey, value: number) => void,
  destination: { initial: Destination; onChange: (d: Destination) => void } = { initial: { id: 'custom' }, onChange: () => {} },
): { apply(values: Partial<Budgets>): void; setDestination(d: Destination): void } {
  const dialog = byId<HTMLDialogElement>('budgets-dialog');
  const current: Budgets = { ...initial };
  let dest: Destination = destination.initial;
  const select = byId<HTMLSelectElement>('destination-select');
  for (const p of PROFILES) select.append(el('option', { value: p.id }, p.label));
  const custom = el('option', { value: 'custom-based' }, '');
  const renderDestination = () => {
    const basedOn = dest.id === 'custom' && dest.basedOn;
    if (basedOn) {
      custom.textContent = destinationLabel(dest);
      select.insertBefore(custom, select.firstChild);
      select.value = 'custom-based';
    } else {
      custom.remove();
      select.value = dest.id;
    }
    const profile = profileById(dest.id);
    clear(byId('destination-rules'));
    for (const rule of profile.rules) byId('destination-rules').append(ruleItem(rule, current));
    for (const field of FIELDS) {
      byId(field.origin).textContent = dest.id === 'custom' ? '' : profile.budgetOrigin[field.key] === 'published' ? `published by ${profile.label}` : 'tool recommendation';
    }
  };
  const setDest = (d: Destination) => { dest = d; renderDestination(); destination.onChange(d); };
  const show = (key: BudgetKey) => { byId<HTMLInputElement>(FIELDS.find((f) => f.key === key)!.input).value = String(current[key]); };
  for (const field of FIELDS) {
    const input = byId<HTMLInputElement>(field.input);
    const error = byId(field.error);
    show(field.key);
    renderDestination();
    input.addEventListener('input', () => {
      // A number input reports unparsable or overflowing text (e.g. "1e999") as an empty value plus badInput.
      const result = input.validity.badInput ? ({ ok: false, reason: 'That is not a usable number.' } as const) : parseBudget(field.key, input.value);
      if (!result.ok) {
        error.textContent = `${result.reason} Still using ${current[field.key].toLocaleString('en-US')}.`;
        input.setAttribute('aria-invalid', 'true');
        return;
      }
      error.textContent = '';
      input.removeAttribute('aria-invalid');
      current[field.key] = result.value;
      onChange(field.key, result.value);
      setDest(afterBudgetEdit(dest));
    });
  }
  select.addEventListener('change', () => {
    if (select.value === 'custom-based') return; // the transient entry only labels the current state
    const picked = pickProfile(select.value as ProfileId);
    if (picked.budgets) {
      for (const field of FIELDS) {
        const value = picked.budgets[field.key];
        current[field.key] = value;
        show(field.key);
        byId(field.error).textContent = '';
        byId<HTMLInputElement>(field.input).removeAttribute('aria-invalid');
        onChange(field.key, value);
      }
    }
    setDest(picked.destination);
  });
  byId('budgets-open').addEventListener('click', () => dialog.showModal());
  byId('budgets-close').addEventListener('click', () => dialog.close());
  byId('budgets-reset').addEventListener('click', () => {
    for (const field of FIELDS) {
      current[field.key] = DEFAULT_BUDGETS[field.key];
      show(field.key);
      byId(field.error).textContent = '';
      byId<HTMLInputElement>(field.input).removeAttribute('aria-invalid');
      onChange(field.key, DEFAULT_BUDGETS[field.key]);
    }
    setDest({ id: 'custom' });
  });
  return {
    /** Shows values loaded after setup (the initial render used defaults). */
    apply(values) {
      for (const field of FIELDS) {
        const value = values[field.key];
        if (value === undefined) continue;
        current[field.key] = value;
        show(field.key);
      }
      renderDestination();
    },
    /** Shows a destination loaded after setup. */
    setDestination(d) { dest = d; renderDestination(); },
  };
}