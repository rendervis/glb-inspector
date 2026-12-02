import type { AnalysisState, Inspection } from '../inspection';
import { clear, el } from './dom';

const CHIPS: Array<{ key: 'errors' | 'warnings' | 'review' | 'passed' | 'partial' | 'notChecked' | 'notApplicable'; one: string; many: string; tone: string; hideZero?: boolean }> = [
  { key: 'errors', one: 'Error', many: 'Errors', tone: 'error' },
  { key: 'warnings', one: 'Warning', many: 'Warnings', tone: 'warning' },
  { key: 'review', one: 'To review', many: 'To review', tone: 'review' },
  { key: 'passed', one: 'Check passed', many: 'Checks passed', tone: 'pass' },
  { key: 'partial', one: 'Partly checked', many: 'Partly checked', tone: 'partial', hideZero: true },
  { key: 'notChecked', one: 'Not checked', many: 'Not checked', tone: 'muted' },
  { key: 'notApplicable', one: 'Not applicable', many: 'Not applicable', tone: 'muted', hideZero: true },
];

/** Every number comes from the inspection result; nothing is hard-coded or estimated. */
export function renderSummary(root: HTMLElement, inspection: Inspection | null, analysis: AnalysisState): void {
  clear(root);
  if (!inspection) {
    root.append(el('p', { class: 'summary__empty' }, 'Open a GLB to see the results of the checks.'));
    return;
  }
  const s = inspection.summary;
  for (const chip of CHIPS) {
    if (chip.hideZero && s[chip.key] === 0) continue;
    const opens = ['errors', 'warnings', 'review'].includes(chip.key) && s[chip.key] > 0; // click: the list of these findings
    root.append(el('div', { class: `chip-stat chip-stat--${chip.tone}${opens ? ' chip-stat--active chip-stat--link' : ''}`, 'data-stat': chip.key, ...(opens ? { role: 'button', tabindex: 0, title: `Show the ${chip.many.toLowerCase()} in Issues` } : {}) },
      el('span', { class: 'chip-stat__dot', 'aria-hidden': 'true' }),
      el('strong', { class: 'chip-stat__value' }, String(s[chip.key])),
      el('span', { class: 'chip-stat__label' }, s[chip.key] === 1 ? chip.one : chip.many)));
  }
  if (s.pending > 0) {
    const percent = analysis.status === 'running' ? Math.round(analysis.fraction * 100) : 0;
    root.append(el('div', { class: 'chip-stat chip-stat--busy', 'data-stat': 'pending' }, el('span', { class: 'chip-stat__dot', 'aria-hidden': 'true' }), el('strong', { class: 'chip-stat__value' }, `${s.pending}`), el('span', { class: 'chip-stat__label' }, `Analysing\u2026 ${percent}%`)));
  }
  root.append(el('span', { class: 'sr-only', role: 'status' },
    `${s.errors} errors, ${s.warnings} warnings, ${s.review} to review, ${s.passed} checks passed, ${s.partial} partly checked, ${s.notChecked} not checked, ${s.notApplicable} not applicable${s.pending ? `, ${s.pending} waiting for the analysis` : ''}.`));
}