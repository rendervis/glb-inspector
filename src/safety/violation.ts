import { formatLimit, HARD_LIMITS, type LimitName } from './limits';

/** A hard limit that was exceeded, or an estimate that cannot be made (and is therefore refused). */
export interface Violation {
  kind: 'exceeds' | 'indeterminate';
  limit: LimitName;
  /** The measured or declared value; null when it could not be determined. */
  value: number | null;
  max: number;
  detail: string;
}

export class LimitExceededError extends Error {
  constructor(readonly violation: Violation) {
    super(formatViolation(violation));
    this.name = 'LimitExceededError';
  }
}

export function formatViolation(v: Violation): string {
  const max = formatLimit(v.limit, v.max);
  const head = v.kind === 'exceeds'
    ? `${v.limit}: ${v.value === null ? 'unknown' : formatLimit(v.limit, v.value)} exceeds the hard limit of ${max}`
    : `${v.limit}: cannot be estimated (limit ${max})`;
  return `${head}. ${v.detail} This is a fixed safety limit, separate from the Budgets.`;
}

/** One-line reason used for checks that were skipped because of a violation. */
export function rejectionReason(violations: readonly Violation[]): string {
  const first = violations[0];
  if (!first) return 'Rejected by a safety limit.';
  const more = violations.length > 1 ? ` (and ${violations.length - 1} more)` : '';
  return `Not run: rejected by safety limit ${first.limit}${more}. ${first.detail}`;
}

export function limitRationale(name: LimitName): string {
  return HARD_LIMITS[name].rationale;
}