// Feature: editor-ux-fixes, Property 13: Selection sets the target without an extra click, except when it can't
// Feature: editor-ux-fixes, Property 14: Selection changes never discard other targets' pending edits
// Also: a reply tagged before a target change is never applied.
// **Validates: Requirements 6.1, 6.3, 6.4, 6.8**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createEditSession, issuePreviewTag, mayApplyPreview, meshKey, retarget, setPending, type SelectionInfo } from './editDetailModel';

const selection: fc.Arbitrary<SelectionInfo> = fc.oneof(
  fc.constant<SelectionInfo>({ kind: 'none' }),
  fc.record({ kind: fc.constant('part' as const), mesh: fc.integer({ min: 0, max: 5 }), label: fc.string({ minLength: 1, maxLength: 8 }) }),
  fc.record({ kind: fc.constant('not-editable' as const), label: fc.string({ minLength: 1, maxLength: 8 }), reason: fc.string({ minLength: 1, maxLength: 12 }) }),
);

describe('selection-driven target', () => {
  it('Property 13: target is the selected mesh or the model; a non-editable one keeps the previous target', () => {
    fc.assert(fc.property(fc.array(selection, { minLength: 1, maxLength: 15 }), (sels) => {
      const s = createEditSession('s');
      for (const sel of sels) {
        const prev = s.target;
        const t = retarget(s, sel);
        if (sel.kind === 'part') { expect(t.key).toBe(meshKey(sel.mesh)); expect(t.name).toBe(sel.label); }
        else if (sel.kind === 'none') expect(t.key).toBe('model');
        else { expect(t.key).toBe(prev.key); expect(t.reason).toBe(sel.reason); expect(t.canConfirmWhole).toBe(true); }
        expect(t.key === 'model' || /^mesh:\d+$/.test(t.key)).toBe(true);
      }
      retarget(s, { kind: 'not-editable', label: 'x', reason: 'r' }, true);
      expect(s.target.key).toBe('model');
    }), { numRuns: 100 });
  });
  it('Property 14: selection changes keep other targets\' pending edits', () => {
    fc.assert(fc.property(fc.array(selection, { maxLength: 15 }), (sels) => {
      const s = createEditSession('s');
      for (let m = 0; m <= 5; m++) setPending(s, meshKey(m), { geometryRatio: 0.5 });
      setPending(s, 'model', { move: [1, 0, 0] });
      const before = JSON.stringify([...s.byTarget]);
      for (const sel of sels) { retarget(s, sel); expect(s.target.name.length).toBeGreaterThan(0); }
      expect(JSON.stringify([...s.byTarget])).toBe(before);
    }), { numRuns: 100 });
  });
  it('a tag issued before a target change is never applied', () => {
    fc.assert(fc.property(fc.array(selection, { minLength: 1, maxLength: 15 }), (sels) => {
      const s = createEditSession('s');
      for (const sel of sels) {
        const tag = issuePreviewTag(s);
        expect(mayApplyPreview(s, tag)).toBe(true);
        const before = s.target.key;
        retarget(s, sel);
        if (s.target.key !== before) expect(mayApplyPreview(s, tag)).toBe(false);
      }
    }), { numRuns: 100 });
  });
});