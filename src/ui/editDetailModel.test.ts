import { describe, expect, it } from 'vitest';
import { LABEL_ADJUST_UV, LABEL_REDUCE_TRIANGLES, EDIT_NO_NORMAL_REPAIR, SECTION_LABEL, WHOLE_MODEL_TARGET, createEditSession, editorSectionFor, issuePreviewTag, mayApplyPreview, pendingCount, pendingText, resolveTarget, retarget, setPending } from './editDetailModel';

describe('editor session model', () => {
  it('maps each view mode to its section', () => {
    expect(editorSectionFor('wireframe')).toBe('geometry');
    expect(editorSectionFor('uv')).toBe('uv');
    expect(editorSectionFor('material')).toBe('material-link');
    expect(editorSectionFor('normals')).toBe('inspect-only');
    expect(SECTION_LABEL.geometry).toBe(LABEL_REDUCE_TRIANGLES);
    expect(SECTION_LABEL.uv).toBe(LABEL_ADJUST_UV);
    expect(SECTION_LABEL['inspect-only']).toBe(EDIT_NO_NORMAL_REPAIR);
  });

  it('counts only targets with a real change', () => {
    const s = createEditSession('s1');
    setPending(s, 'mesh:1', { geometryRatio: 0.5 });
    setPending(s, 'mesh:2', { geometryRatio: 1 });
    setPending(s, 'model', { anchor: { kind: 'keep' }, move: [0, 0, 0] });
    expect(pendingCount(s)).toBe(1);
    setPending(s, 'mesh:1', { geometryRatio: undefined });
    expect(pendingCount(s)).toBe(0);
    expect(pendingText(2)).toBe('2 parts have unapplied changes');
  });

  it('resolves the target from the selection', () => {
    const part = resolveTarget(WHOLE_MODEL_TARGET, { kind: 'part', mesh: 3, label: 'Leg' });
    expect(part).toMatchObject({ key: 'mesh:3', name: 'Leg', reason: null });
    expect(resolveTarget(part, { kind: 'none' })).toEqual(WHOLE_MODEL_TARGET);
    const kept = resolveTarget(part, { kind: 'not-editable', label: 'Lamp', reason: 'no triangles' });
    expect(kept).toMatchObject({ key: 'mesh:3', reason: 'no triangles', canConfirmWhole: true });
    expect(resolveTarget(part, { kind: 'not-editable', label: 'Lamp', reason: 'x' }, true).key).toBe('model');
  });

  it('discards a reply tagged before a target change', () => {
    const s = createEditSession('s1');
    retarget(s, { kind: 'part', mesh: 1, label: 'A' });
    const tag = issuePreviewTag(s);
    expect(mayApplyPreview(s, tag)).toBe(true);
    retarget(s, { kind: 'part', mesh: 2, label: 'B' });
    expect(mayApplyPreview(s, tag)).toBe(false);
    expect(mayApplyPreview(s, null)).toBe(false);
  });
});