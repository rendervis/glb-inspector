// The destination result: one of three labels plus the concrete reasons behind it. Pure; no DOM.
import type { Finding, ValidatorSummary } from '../analysis/types';
import type { RuleResult, Verdict, VerdictStatus } from './evaluate';

export type ResultLabel = 'Meets the checked requirements' | 'Needs corrections' | 'Incomplete check';
export type ShownVersionLabel = 'Original' | 'Work-in-progress preview' | 'Verified copy';

export interface VerdictReason { text: string; advisory: boolean; ruleId?: string; target?: Finding['targets'][number] }
export interface DestinationResult {
  label: ResultLabel;
  destinationLabel: string;
  reasons: VerdictReason[];
  shownVersion: ShownVersionLabel;
  sourceNote: string;
}

/** Any validator error forces "Needs corrections"; a required 'unknown' gives "Incomplete check" only when nothing failed. */
export function resultLabelFor(status: VerdictStatus, validatorErrors: number): ResultLabel {
  if (status === 'not-accepted' || validatorErrors > 0) return 'Needs corrections';
  if (status === 'cannot-tell') return 'Incomplete check';
  return 'Meets the checked requirements';
}

const sourceOf = (r: RuleResult): string => (r.source === 'tool-recommendation' ? 'tool recommendation' : `${r.source.title}, read ${r.source.read}`);

function ruleText(r: RuleResult): string {
  const limit = r.limit ? `, limit ${r.limit}` : '';
  if (r.status === 'unknown') return `${r.label}: could not be checked${r.reason ? ` (${r.reason.replace(/\.$/, '')})` : ''}${limit} [${sourceOf(r)}]`;
  return `${r.label}: ${r.value ?? 'not met'}${limit} [${sourceOf(r)}]`;
}

/** Validator error codes with their counts, from the occurrence keys ("CODE@location"). */
function validatorGroups(v: ValidatorSummary): VerdictReason[] {
  const counts = new Map<string, number>();
  for (const key of v.errorOccurrences ?? []) {
    const code = key.split('@')[0] || 'UNKNOWN';
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  if (counts.size === 0) return [{ text: `The glTF validator reported ${v.numErrors} ${v.numErrors === 1 ? 'error' : 'errors'}.`, advisory: false }];
  return [...counts].map(([code, n]) => ({ text: `The glTF validator reported ${code}: ${n} ${n === 1 ? 'error' : 'errors'}.`, advisory: false }));
}

/** Every failed or unchecked rule, with its measured value, limit and source. Advisory rules are marked as advice. */
export function reasonsFor(v: Verdict, label: ResultLabel, validator: ValidatorSummary | null = null): VerdictReason[] {
  const out: VerdictReason[] = [];
  if (label === 'Needs corrections' && validator && validator.numErrors > 0) out.push(...validatorGroups(validator));
  for (const r of v.results) {
    if (r.status === 'pass') continue;
    out.push({ text: r.kind === 'advisory' ? `Advice: ${ruleText(r)}` : ruleText(r), advisory: r.kind === 'advisory', ruleId: r.ruleId });
  }
  return out;
}

/** One sentence: the result covers only the requirements that were checked. Keeps the date the rules were read. */
export function scopeNote(v: Verdict): string {
  return v.rulesRead ? `This result covers only the requirements checked here, from the published rules read on ${v.rulesRead}.` : 'This result covers only the requirements checked here, from this tool\u2019s recommendations.';
}

export function destinationResultFor(v: Verdict, destinationLabel: string, shownVersion: ShownVersionLabel, validator: ValidatorSummary | null): DestinationResult {
  const label = resultLabelFor(v.status, validator?.numErrors ?? 0);
  return { label, destinationLabel, reasons: reasonsFor(v, label, validator), shownVersion, sourceNote: scopeNote(v) };
}
