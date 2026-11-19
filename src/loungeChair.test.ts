// The realistic sample must be a clean, valid, believable piece of furniture, and the diagnostics must say only true things
// about it. Its legs are set 1 cm into the seat frame like real joints, so those are review items, never errors.
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb } from '../scripts/fixtures.mjs';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { measureGlb } from './analysis/measure';
import { runKhronosValidator } from './analysis/validatorAdapter';

describe('lounge chair sample', async () => {
  const m = await measureGlb(toArrayBuffer(buildLoungeChairGlb()), { validate: runKhronosValidator });
  const outcome = (id: string) => m.outcomes[id]!;
  it('is valid glTF with no validator errors or warnings', () => {
    expect(m.validator!.numErrors).toBe(0);
    expect(m.validator!.numWarnings).toBe(0);
  });
  it('has real-world dimensions (about 0.78 m wide, 0.82 m high)', () => {
    const [w, h, d] = m.metrics!.bounds!.size;
    expect(w).toBeGreaterThan(0.7); expect(w).toBeLessThan(0.85);
    expect(h).toBeGreaterThan(0.75); expect(h).toBeLessThan(0.9);
    expect(d).toBeGreaterThan(0.6); expect(d).toBeLessThan(0.9);
  });
  it('has closed, consistently wound parts and non-overlapping UVs', () => {
    for (const id of ['winding-consistency', 'non-manifold-edges', 'uv-overlap']) {
      const o = outcome(id);
      expect(o.ran && o.findings, id).toEqual([]);
      expect(o.ran && o.untested, id).toBeUndefined();
    }
  });
  it('reports the leg joints as review items (intentional overlap), with both parts as targets', () => {
    const o = outcome('part-intersection');
    expect(o.ran).toBe(true);
    if (!o.ran) return;
    const legs = o.findings.filter((f) => f.targets.some((t) => /Leg_/.test(t.label)));
    expect(legs.length).toBe(4);
    expect(o.findings.every((f) => f.severity === 'review')).toBe(true);
    expect(legs.every((f) => f.targets.some((t) => /SeatFrame/.test(t.label)))).toBe(true);
  });
  it('reports texel density with measured values', () => {
    const o = outcome('texel-density');
    expect(o.ran && o.findings[0]!.evidence.minPxPerMetre).toBeGreaterThan(100);
  });
});