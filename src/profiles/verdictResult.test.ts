import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ValidatorSummary } from '../analysis/types';
import { verdictOf, type RuleResult, type RuleStatus, type Verdict } from './evaluate';
import type { RuleKind } from './types';
import { destinationResultFor, reasonsFor, resultLabelFor, scopeNote } from './verdictResult';

const SRC = { title: 'Spec', url: 'https://example.com', read: '2026-01-02' };
const rule = (i: number, kind: RuleKind, status: RuleStatus): RuleResult => ({
  ruleId: 'triangles-max', kind, label: `Rule ${i}`, status, value: `value ${i}`, limit: `limit ${i}`, ...(status === 'unknown' ? { reason: 'Not measured.' } : {}), source: i % 2 ? SRC : 'tool-recommendation',
});
const verdictOfRules = (results: RuleResult[]): Verdict => ({ profile: 'amazon', status: verdictOf(results), results, rulesRead: '2026-01-02' });
const validator = (numErrors: number, errorOccurrences?: string[]): ValidatorSummary => ({ version: '2', numErrors, numWarnings: 0, numInfos: 0, numHints: 0, truncated: false, externalResourceRequestsRefused: 0, duplicatesSuppressed: [], ...(errorOccurrences ? { errorOccurrences } : {}), info: {} });

const statusArb = fc.constantFrom<RuleStatus>('pass', 'fail', 'unknown');
const kindArb = fc.constantFrom<RuleKind>('required', 'advisory');
const rulesArb = fc.array(fc.tuple(kindArb, statusArb), { maxLength: 12 }).map((xs) => xs.map(([k, s], i) => rule(i, k, s)));

describe('resultLabelFor', () => {
  it('maps each status', () => {
    expect(resultLabelFor('accepted', 0)).toBe('Meets the checked requirements');
    expect(resultLabelFor('accepted-with-warnings', 0)).toBe('Meets the checked requirements');
    expect(resultLabelFor('not-accepted', 0)).toBe('Needs corrections');
    expect(resultLabelFor('cannot-tell', 0)).toBe('Incomplete check');
  });
  it('a validator error always gives Needs corrections', () => {
    for (const s of ['accepted', 'accepted-with-warnings', 'not-accepted', 'cannot-tell'] as const) expect(resultLabelFor(s, 1)).toBe('Needs corrections');
  });
});

describe('result properties', () => {
  // **Validates: Requirements 3.2, 3.3, 3.4, 3.10**
  it('a validator error always gives Needs corrections', () => {
    fc.assert(fc.property(rulesArb, fc.integer({ min: 1, max: 50 }), (rs, n) => destinationResultFor(verdictOfRules(rs), 'X', 'Original', validator(n)).label === 'Needs corrections'));
  });
  it('a required unknown with no required fail and no validator error gives Incomplete check', () => {
    fc.assert(fc.property(rulesArb, (rs) => {
      const hasUnknown = rs.some((r) => r.kind === 'required' && r.status === 'unknown');
      const hasFail = rs.some((r) => r.kind === 'required' && r.status === 'fail');
      fc.pre(hasUnknown && !hasFail);
      return destinationResultFor(verdictOfRules(rs), 'X', 'Original', validator(0)).label === 'Incomplete check';
    }));
  });
  it('success only when every required rule passes and there is no validator error', () => {
    fc.assert(fc.property(rulesArb, fc.nat({ max: 3 }), (rs, n) => {
      const label = destinationResultFor(verdictOfRules(rs), 'X', 'Original', validator(n)).label;
      const allRequiredPass = rs.every((r) => r.kind !== 'required' || r.status === 'pass');
      return (label === 'Meets the checked requirements') === (allRequiredPass && n === 0);
    }));
  });
  it('the reasons list names every failed or unknown rule', () => {
    fc.assert(fc.property(rulesArb, (rs) => {
      const v = verdictOfRules(rs);
      const res = destinationResultFor(v, 'X', 'Original', null);
      return rs.filter((r) => r.status !== 'pass').every((r) => res.reasons.some((x) => x.text.includes(`${r.label}:`) && x.advisory === (r.kind === 'advisory')));
    }));
  });
});

describe('reasonsFor', () => {
  it('states value, limit and source date for a failed rule', () => {
    const v = verdictOfRules([rule(1, 'required', 'fail')]);
    const [r] = reasonsFor(v, 'Needs corrections');
    expect(r.text).toBe('Rule 1: value 1, limit limit 1 [Spec, read 2026-01-02]');
    expect(r.advisory).toBe(false);
  });
  it('explains an unchecked rule', () => {
    const [r] = reasonsFor(verdictOfRules([rule(2, 'required', 'unknown')]), 'Incomplete check');
    expect(r.text).toContain('could not be checked (Not measured)');
    expect(r.text).toContain('tool recommendation');
  });
  it('lists advisory rules as advice under Meets', () => {
    const v = verdictOfRules([rule(1, 'required', 'pass'), rule(2, 'advisory', 'fail')]);
    const res = destinationResultFor(v, 'Amazon', 'Original', validator(0));
    expect(res.label).toBe('Meets the checked requirements');
    expect(res.reasons).toHaveLength(1);
    expect(res.reasons[0].text.startsWith('Advice: ')).toBe(true);
  });
  it('groups validator errors by code with counts', () => {
    const v = verdictOfRules([rule(1, 'required', 'pass')]);
    const res = destinationResultFor(v, 'Amazon', 'Verified copy', validator(3, ['A@/x', 'A@/y', 'B@/z']));
    expect(res.label).toBe('Needs corrections');
    expect(res.reasons.map((r) => r.text)).toEqual(['The glTF validator reported A: 2 errors.', 'The glTF validator reported B: 1 error.']);
    expect(res.shownVersion).toBe('Verified copy');
  });
});

describe('scopeNote', () => {
  it('is one sentence without the old disclaimer', () => {
    const v = verdictOfRules([]);
    expect(scopeNote(v)).toContain('2026-01-02');
    expect(scopeNote(v)).not.toContain('final decision');
    expect(scopeNote({ ...v, rulesRead: null })).not.toContain('final decision');
  });
});
