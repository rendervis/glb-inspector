import { describe, expect, it } from 'vitest';
import type { InspectorState } from './controller';
import { buildInspection, type AnalysisState } from './inspection';
import { DEFAULT_BUDGETS } from './settings';
import { buildReport } from './report';
import type { Violation } from './safety/violation';

const violation: Violation = { kind: 'exceeds', limit: 'maxImageSide', value: 20000, max: 8192, detail: 'Image 0 declares 20000 x 20000 px; it was not decoded.' };
const rejected: InspectorState = { status: 'rejected', fileName: 'big.glb', fileSize: 1234, stage: 'preflight', violations: [violation], errors: [], references: [] };
const build = (state: InspectorState, analysis: AnalysisState = { status: 'idle' }) => buildInspection({ state, analysis, budgets: DEFAULT_BUDGETS, source: null })!;

describe('skipped checks are never passes', () => {
  it('a rejected file lists the analyses as not checked with the safety limit as the reason', () => {
    const inspection = build(rejected);
    const analysisChecks = ['khronos-validator', 'geometry-validity', 'texture-decode', 'unnamed-mesh', 'triangle-budget'];
    for (const id of analysisChecks) {
      const c = inspection.checks.find((x) => x.id === id)!;
      expect(c.status, id).toBe('not-checked');
      expect(c.reason, id).toContain('maxImageSide');
    }
    const safety = inspection.checks.find((c) => c.id === 'resource-safety')!;
    expect(safety.status).toBe('issues');
    expect(safety.findings[0]!.summary).toContain('separate from the Budgets');
    expect(inspection.summary.passed).toBe(inspection.checks.filter((c) => c.status === 'passed').length);
  });
  it('a size rejection does not claim the container or references were checked', () => {
    const inspection = build({ ...rejected, stage: 'size', fileSize: 200 * 1024 * 1024, violations: [{ ...violation, limit: 'maxFileBytes' }] });
    expect(inspection.checks.find((c) => c.id === 'glb-container')!.status).toBe('not-checked');
    expect(inspection.checks.find((c) => c.id === 'external-references')!.status).toBe('not-checked');
    expect(inspection.checks.find((c) => c.id === 'resource-safety')!.status).toBe('issues'); // the cause is always shown
  });
  it('a timed-out analysis names the timeout and is exported as timed-out', () => {
    const state: InspectorState = { status: 'error', fileName: 'x.glb', fileSize: 10, message: 'x', buffer: new ArrayBuffer(8) };
    const inspection = build(state, { status: 'timed-out', deadlineMs: 45000 });
    const c = inspection.checks.find((x) => x.id === 'geometry-validity')!;
    expect(c.status).toBe('not-checked');
    expect(c.reason).toContain('timed out after 45 s');
    expect(inspection.analysis).toBe('timed-out');
    expect(buildReport({ inspection, budgets: DEFAULT_BUDGETS, generatedAt: new Date(0).toISOString() }).analysis).toBe('timed-out');
  });
  it('a cancelled analysis says cancelled', () => {
    const state: InspectorState = { status: 'error', fileName: 'x.glb', fileSize: 10, message: 'x', buffer: new ArrayBuffer(8) };
    expect(build(state, { status: 'cancelled' }).checks.find((x) => x.id === 'geometry-validity')!.reason).toContain('cancelled');
  });
});