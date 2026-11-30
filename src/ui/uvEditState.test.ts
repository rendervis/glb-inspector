import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { IDENTITY_UV } from '../optimize/uvEdit';
import { UV_NOT_FINITE_TEXT, createEditSession, createUvEditState, isEmptyPending, pendingCount, setPending, uvBlockReason, uvReadouts, uvReset, uvSetEditAnyway, uvSetLock, uvSetOffset, uvSetRepeatSize, uvSetRotation, uvSetScale } from './editDetailModel';

const facts = { worldPerUv: { u: 2, v: 4 }, baseDensity: { u: 100, v: 50 } };
const pos = fc.double({ min: 0.01, max: 100, noNaN: true });

describe('UV session state', () => {
  it('starts at identity with the lock on', () => {
    const s = createUvEditState(facts);
    expect(s.transform).toEqual(IDENTITY_UV);
    expect(s.lock).toBe(true);
    expect(isEmptyPending({ uv: s })).toBe(true);
  });

  it('keeps the ratio with the lock on and moves one axis with it off', () => {
    const s = uvSetScale(createUvEditState(facts), 'u', 3);
    expect(s.transform.scaleV).toBe(3);
    const free = uvSetScale(uvSetLock(createUvEditState(facts), false), 'u', 3);
    expect(free.transform.scaleV).toBe(1);
  });

  it('refuses non-finite and zero input and keeps the previous value', () => {
    const s = uvSetScale(createUvEditState(facts), 'u', 2);
    for (const bad of [NaN, Infinity]) {
      expect(uvSetScale(s, 'u', bad).transform).toEqual(s.transform);
      expect(uvSetRotation(s, bad).transform).toEqual(s.transform);
      expect(uvSetOffset(s, 'v', bad).transform).toEqual(s.transform);
    }
    expect(uvSetRotation(s, NaN).error).toBe(UV_NOT_FINITE_TEXT);
    expect(uvSetScale(s, 'u', 0).transform).toEqual(s.transform);
  });

  it('shows repeat size and texel density live', () => {
    const s = uvSetScale(createUvEditState(facts), 'u', 2);
    expect(uvReadouts(s)).toEqual({ repeatMetres: { u: 1, v: 2 }, texelDensity: { u: 200, v: 100 } });
    expect(uvReadouts(createUvEditState()).repeatMetres).toBeNull();
  });

  it('sets the scale from a repeat size in metres', () => {
    const s = uvSetRepeatSize(uvSetLock(createUvEditState(facts), false), 'u', 0.5);
    expect(s.transform.scaleU).toBe(4);
    expect(uvSetRepeatSize(s, 'v', -1).transform).toEqual(s.transform);
    expect(uvSetRepeatSize(createUvEditState(), 'u', 1).error).not.toBeNull();
  });

  it('blocks edits for a block reason and for a baked set until Edit anyway', () => {
    const blocked = createUvEditState({ ...facts, blockReason: 'Base colour uses UV set 1.' });
    expect(uvSetScale(blocked, 'u', 2)).toBe(blocked);
    expect(uvSetEditAnyway(blocked, true)).toSatisfy((s: typeof blocked) => uvBlockReason(s) !== null);
    const baked = createUvEditState({ ...facts, baked: 'packed-0-1' });
    expect(uvBlockReason(baked)).toMatch(/baked/);
    const open = uvSetEditAnyway(baked, true);
    expect(uvBlockReason(open)).toBeNull();
    expect(uvSetScale(open, 'u', 2).transform.scaleU).toBe(2);
  });

  it('is pending only after a change, and reset empties it', () => {
    const session = createEditSession('s');
    const s = uvSetOffset(createUvEditState(facts), 'u', 0.25);
    setPending(session, 'mesh:0', { uv: s });
    expect(pendingCount(session)).toBe(1);
    setPending(session, 'mesh:0', { uv: uvReset(s) });
    expect(pendingCount(session)).toBe(0);
  });

  it('property: lock keeps the U:V ratio', () => {
    fc.assert(fc.property(pos, pos, pos, (a, b, c) => {
      const s0 = uvSetScale(uvSetLock(createUvEditState(facts), false), 'u', a);
      const s1 = uvSetScale(uvSetScale(s0, 'v', b), 'u', c);
      const locked = uvSetScale(uvSetLock(s1, true), 'u', a);
      expect(locked.transform.scaleV / locked.transform.scaleU).toBeCloseTo(s1.transform.scaleV / s1.transform.scaleU, 6);
    }));
  });

  it('property: repeat size and scale round trip', () => {
    fc.assert(fc.property(pos, pos, (m, n) => {
      const s = uvSetRepeatSize(uvSetRepeatSize(uvSetLock(createUvEditState(facts), false), 'u', m), 'v', n);
      const r = uvReadouts(s).repeatMetres!;
      expect(r.u).toBeCloseTo(m, 6);
      expect(r.v).toBeCloseTo(n, 6);
    }));
  });

  it('property: reset gives identity and nothing pending', () => {
    fc.assert(fc.property(pos, fc.double({ min: -360, max: 360, noNaN: true }), fc.double({ min: -5, max: 5, noNaN: true }), (sc, rot, off) => {
      const s = uvReset(uvSetOffset(uvSetRotation(uvSetScale(createUvEditState(facts), 'u', sc), rot), 'u', off));
      expect(s.transform).toEqual(IDENTITY_UV);
      expect(isEmptyPending({ uv: s })).toBe(true);
    }));
  });

  it('property: a blocked target never gives a pending UV edit', () => {
    fc.assert(fc.property(pos, fc.double({ min: -360, max: 360, noNaN: true }), fc.boolean(), (sc, rot, byBaked) => {
      let s = createUvEditState(byBaked ? { ...facts, baked: 'second-set-occlusion' } : { ...facts, blockReason: 'KHR_texture_transform exists' });
      s = uvSetOffset(uvSetRotation(uvSetScale(s, 'u', sc), rot), 'v', 0.5);
      expect(isEmptyPending({ uv: s })).toBe(true);
      const session = createEditSession('s');
      setPending(session, 'model', { uv: s });
      expect(pendingCount(session)).toBe(0);
    }));
  });
});
