import { DEFAULT_BUDGETS, parseBudget, type BudgetKey, type Budgets } from '../settings';
import { byId } from './dom';

const FIELDS: Array<{ key: BudgetKey; input: string; error: string }> = [
  { key: 'fileSizeMiB', input: 'threshold-input', error: 'threshold-error' },
  { key: 'maxTriangles', input: 'max-triangles-input', error: 'max-triangles-error' },
  { key: 'maxMaterials', input: 'max-materials-input', error: 'max-materials-error' },
  { key: 'maxTextureDimension', input: 'max-texture-input', error: 'max-texture-error' },
];

/**
 * Wires the budgets dialog. Invalid input keeps the last valid value and says so; valid input is applied immediately
 * (the inspection is recomputed from stored measurements, with no re-analysis and no model reload).
 */
export function setupBudgetsDialog(initial: Budgets, onChange: (key: BudgetKey, value: number) => void): { apply(values: Partial<Budgets>): void } {
  const dialog = byId<HTMLDialogElement>('budgets-dialog');
  const current: Budgets = { ...initial };
  const show = (key: BudgetKey) => { byId<HTMLInputElement>(FIELDS.find((f) => f.key === key)!.input).value = String(current[key]); };
  for (const field of FIELDS) {
    const input = byId<HTMLInputElement>(field.input);
    const error = byId(field.error);
    show(field.key);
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
    });
  }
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
    },
  };
}