// Feature: editor-ux-fixes, Property 10: The editor's offered controls are a total function of the view mode
// Feature: editor-ux-fixes, Property 11: Switching view mode never drops unapplied changes
// **Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.6**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ViewMode } from '../viewport/diagnosticViews';
import { createEditSession, editorSectionFor, pendingCount, setPending, switchViewMode, isEmptyPending, type PendingEdits } from './editDetailModel';

const modes = fc.constantFrom<ViewMode>('material', 'wireframe', 'normals', 'uv');
const expected: Record<ViewMode, string> = { wireframe: 'geometry', uv: 'uv', material: 'material-link', normals: 'inspect-only' };
const pending = fc.record({ geometryRatio: fc.option(fc.double({ min: 0.05, max: 1, noNaN: true }), { nil: undefined }), move: fc.option(fc.tuple(fc.integer({ min: -3, max: 3 }), fc.integer({ min: -3, max: 3 }), fc.integer({ min: -3, max: 3 })), { nil: undefined }) }, { requiredKeys: [] }) as fc.Arbitrary<PendingEdits>;
const keys = fc.constantFrom('model', 'mesh:0', 'mesh:1', 'mesh:2', 'mesh:3');

describe('editor sections and pending edits', () => {
  it('Property 10: each mode gives exactly its section', () => {
    fc.assert(fc.property(modes, (m) => editorSectionFor(m) === expected[m]), { numRuns: 100 });
  });
  it('Property 11: view switches keep every pending edit and the count', () => {
    fc.assert(fc.property(fc.array(fc.tuple(keys, pending), { maxLength: 12 }), fc.array(modes, { maxLength: 20 }), (edits, switches) => {
      const s = createEditSession('s');
      for (const [k, p] of edits) setPending(s, k, p);
      const before = JSON.stringify([...s.byTarget].sort());
      for (const m of switches) switchViewMode(s, m);
      expect(JSON.stringify([...s.byTarget].sort())).toBe(before);
      expect(pendingCount(s)).toBe([...s.byTarget.values()].filter((p) => !isEmptyPending(p)).length);
    }), { numRuns: 100 });
  });
});