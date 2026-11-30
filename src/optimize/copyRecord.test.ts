// Task 22.1: the pure Copy_Record rules. **Validates: Requirements 12.1, 12.2, 17.1, 17.3, 17.6, 17.9, 17.10, 17.11, 17.12**
import { describe, expect, it } from 'vitest';
import type { Bounds } from '../analysis/types';
import { EMPTY_APPLIED_OPS, recordFromRun, replaceAfterVerified, runInputsFor, type CopyRecord, type RunIntent, type ShownBytes } from './copyRecord';
import type { TransformReport } from './transform/types';
import { IDENTITY_UV, type UvTransform } from './uvEdit';

const bytes = (n: number) => new Uint8Array(n).fill(n).buffer;
const ORIGINAL: ShownBytes = { kind: 'original', bytes: bytes(10) };
const COPY_BYTES = bytes(7);
const SHOWN_COPY: ShownBytes = { kind: 'copy', bytes: COPY_BYTES };
const bounds = (minY: number): Bounds => ({ min: [-1, minY, -1], max: [1, minY + 2, 1], size: [2, 2, 2], centre: [0, minY + 1, 0], approximate: false }) as unknown as Bounds;
const intent = (o: Partial<RunIntent> = {}): RunIntent => ({ perTexture: new Map(), compression: 'none', ...o });
const scaleU = (s: number): UvTransform => ({ ...IDENTITY_UV, scaleU: s });

function report(o: Partial<TransformReport> = {}): TransformReport {
  return { applied: [], inputBytes: 0, outputBytes: 0, compression: null, quantization: null, resizedImages: [], library: { name: '@gltf-transform', version: '0' }, ...o } as unknown as TransformReport;
}
const part = (mesh: number, from: number, to: number) => ({ mesh, primitive: 0, fromTriangles: from, toTriangles: to, deviationM: 0 });
const simplified = (parts: ReturnType<typeof part>[]) => ({ parts, skipped: [], trianglesBefore: 0, trianglesAfter: 0, maxDeviationM: 0, limitM: 0, budget: null, budgetReached: null, message: null });
const out = (n = 7) => ({ bytes: bytes(n), fileBytes: null, verification: { ok: true } });

/** A copy made from the Original with: texture 0 capped to 128, mesh 1 at 50 %, mesh 2 UV x2, floor placement. */
function firstCopy(): CopyRecord {
  const req = runInputsFor(ORIGINAL, null, intent({ perTexture: new Map([[0, 128]]), perMesh: new Map([[1, 0.5]]), uv: new Map([[2, scaleU(2)]]), placement: { anchor: { kind: 'floor' } as never, move: [0, 0, 0], unitFactor: null } }), bounds(0.2));
  return recordFromRun(null, req, report({ simplified: simplified([part(1, 100, 50)]), uvEdited: [{ mesh: 2, primitive: 0, uvSet: 0, split: false }], placement: { factor: 1, offset: [0, -0.2, 0] } }), out());
}

describe('runInputsFor: which bytes and which operations', () => {
  it('Original shown: starts from the Original and ignores whatever the record contains', () => {
    const record = firstCopy();
    const req = runInputsFor(ORIGINAL, record, intent({ perTexture: new Map([[0, 128]]), perMesh: new Map([[1, 0.5]]) }), null);
    expect(req.source).toBe('original');
    expect(req.bytes).toBe(ORIGINAL.bytes);
    expect(req.perTexture.get(0)).toBe(128);
    expect(req.perMesh.get(1)).toBe(0.5); // sent in full: the Original has not been simplified
    expect(req.base).toBe(EMPTY_APPLIED_OPS);
  });

  it('Copy shown: starts from the shown copy bytes', () => {
    const req = runInputsFor(SHOWN_COPY, firstCopy(), intent(), null);
    expect(req.source).toBe('copy');
    expect(req.bytes).toBe(COPY_BYTES);
  });

  it('texture already at or below the limit is not sent again; a smaller limit is', () => {
    const record = firstCopy();
    const req = runInputsFor(SHOWN_COPY, record, intent({ perTexture: new Map([[0, 128], [1, 256], [2, 64]]) }), null);
    expect([...req.perTexture]).toEqual([[1, 256], [2, 64]]); // texture 0 dropped
    const smaller = runInputsFor(SHOWN_COPY, record, intent({ perTexture: new Map([[0, 64]]) }), null);
    expect(smaller.perTexture.get(0)).toBe(64);
    const bigger = runInputsFor(SHOWN_COPY, record, intent({ perTexture: new Map([[0, 512]]) }), null);
    expect(bigger.perTexture.has(0)).toBe(false);
  });

  it('mesh ratio: omitted when equal to the record, not sent when higher, sent relative to the copy when lower', () => {
    const record = firstCopy(); // mesh 1 at 0.5
    const same = runInputsFor(SHOWN_COPY, record, intent({ perMesh: new Map([[1, 0.5]]) }), null);
    expect(same.perMesh.size).toBe(0);
    const higher = runInputsFor(SHOWN_COPY, record, intent({ perMesh: new Map([[1, 0.8]]) }), null);
    expect(higher.perMesh.size).toBe(0);
    const lower = runInputsFor(SHOWN_COPY, record, intent({ perMesh: new Map([[1, 0.25], [3, 0.4]]) }), null);
    expect(lower.perMesh.get(1)).toBeCloseTo(0.5, 9); // 0.25 of the Original = 0.5 of the copy's mesh
    expect(lower.perMesh.get(3)).toBeCloseTo(0.4, 9); // a mesh the copy did not simplify
  });

  it('UV: a part without an in-session edit contributes nothing; the session transform is sent as is, never composed with the copy\'s', () => {
    const record = firstCopy(); // mesh 2 already carries x2
    const none = runInputsFor(SHOWN_COPY, record, intent({ uv: new Map([[2, IDENTITY_UV]]) }), null);
    expect(none.uv.size).toBe(0);
    const edit = runInputsFor(SHOWN_COPY, record, intent({ uv: new Map([[2, scaleU(3)], [4, IDENTITY_UV]]) }), null);
    expect([...edit.uv.keys()]).toEqual([2]);
    expect(edit.uv.get(2)!.a).toBeCloseTo(3, 9); // 3, not 6
  });

  it('unit factor: a factor the copy already contains is not applied again; a different one is relative to the shown copy', () => {
    const keep = { kind: 'keep' } as never;
    const made = runInputsFor(ORIGINAL, null, intent({ placement: { anchor: keep, move: [0, 0, 0], unitFactor: 0.01 } }), bounds(0));
    expect(made.placement!.factor).toBeCloseTo(0.01, 9);
    const record = recordFromRun(null, made, report({ placement: { factor: made.placement!.factor, offset: made.placement!.offset } }), out());
    const again = runInputsFor(SHOWN_COPY, record, intent({ placement: { anchor: keep, move: [0, 0, 0], unitFactor: 0.01 } }), bounds(0));
    expect(again.placement).toBeNull(); // no-op: already in the copy
    const other = runInputsFor(SHOWN_COPY, record, intent({ placement: { anchor: keep, move: [0, 0, 0], unitFactor: 0.5 } }), bounds(0));
    expect(other.placement!.factor).toBeCloseTo(0.5, 9);
    expect(runInputsFor(ORIGINAL, record, intent({ placement: { anchor: keep, move: [0, 0, 0], unitFactor: 0.01 } }), bounds(0)).placement!.factor).toBeCloseTo(0.01, 9); // from the Original it is applied in full
  });

  it('placement: computed from the shown version\'s bounds, so an already placed copy moves by 0 m and sends nothing', () => {
    const floor = { anchor: { kind: 'floor' } as never, move: [0, 0, 0] as [number, number, number], unitFactor: null };
    const fromOriginal = runInputsFor(ORIGINAL, null, intent({ placement: floor }), bounds(0.2));
    expect(fromOriginal.placement!.offset[1]).toBeCloseTo(-0.2, 9);
    const fromCopy = runInputsFor(SHOWN_COPY, firstCopy(), intent({ placement: floor }), bounds(0)); // the copy's own bounds: already on the floor
    expect(fromCopy.placement).toBeNull();
    const lifted = runInputsFor(SHOWN_COPY, firstCopy(), intent({ placement: { ...floor, move: [0, 0.1, 0] } }), bounds(0));
    expect(lifted.placement!.offset[1]).toBeCloseTo(0.1, 9);
    expect(runInputsFor(SHOWN_COPY, firstCopy(), intent(), bounds(0)).placement).toBeNull();
  });

  it('a Copy shown with no record is treated like a copy with nothing known: everything asked is sent, from the shown bytes', () => {
    const req = runInputsFor(SHOWN_COPY, null, intent({ perTexture: new Map([[0, 128]]), perMesh: new Map([[1, 0.5]]) }), null);
    expect(req.bytes).toBe(COPY_BYTES);
    expect(req.perTexture.get(0)).toBe(128);
    expect(req.perMesh.get(1)).toBe(0.5);
  });

  it('compression is the current choice, passed through (plain bytes never carry it)', () => {
    expect(runInputsFor(SHOWN_COPY, firstCopy(), intent({ compression: 'draco' }), null).compression).toBe('draco');
  });
});

describe('recordFromRun: what the copy contains after a run', () => {
  it('a run from the Original records what the report says, sourceOfRun original, nothing from an older record', () => {
    const r = firstCopy();
    expect(r.sourceOfRun).toBe('original');
    expect(r.appliedOps.textureCaps.get(0)).toBe(128);
    expect(r.appliedOps.meshRatios.get(1)).toBe(0.5);
    expect(r.appliedOps.uvMatrices.get(2)!.a).toBeCloseTo(2, 9);
    expect(r.appliedOps.placement!.offset[1]).toBeCloseTo(-0.2, 9);
    const again = runInputsFor(ORIGINAL, r, intent({ perTexture: new Map([[5, 64]]) }), null);
    const second = recordFromRun(r, again, report(), out());
    expect([...second.appliedOps.textureCaps.keys()]).toEqual([5]);
    expect(second.appliedOps.meshRatios.size).toBe(0);
    expect(second.appliedOps.uvMatrices.size).toBe(0);
    expect(second.appliedOps.placement).toBeNull();
  });

  it('a run from the copy composes on top: ratios multiply, UV matrices compose, placements add up, caps keep the smaller side', () => {
    const first = firstCopy();
    const req = runInputsFor(SHOWN_COPY, first, intent({ perTexture: new Map([[0, 64]]), perMesh: new Map([[1, 0.25]]), uv: new Map([[2, scaleU(3)]]), placement: { anchor: { kind: 'keep' } as never, move: [0, 0.1, 0], unitFactor: null } }), bounds(0));
    const next = recordFromRun(first, req, report({ simplified: simplified([part(1, 50, 25)]), uvEdited: [{ mesh: 2, primitive: 0, uvSet: 0, split: false }], placement: req.placement ? { factor: req.placement.factor, offset: req.placement.offset } : null, compression: 'meshopt' }), out());
    expect(next.sourceOfRun).toBe('copy');
    expect(next.appliedOps.textureCaps.get(0)).toBe(64);
    expect(next.appliedOps.meshRatios.get(1)).toBeCloseTo(0.25, 9);
    expect(next.appliedOps.uvMatrices.get(2)!.a).toBeCloseTo(6, 9);
    expect(next.appliedOps.placement!.offset[1]).toBeCloseTo(-0.1, 9); // -0.2 + 0.1
    expect(next.appliedOps.compression).toBe('meshopt');
    expect(first.appliedOps.meshRatios.get(1)).toBe(0.5); // the old record is not mutated
  });

  it('only what the report says happened is recorded (a requested edit the run did not perform is not in the copy)', () => {
    const req = runInputsFor(ORIGINAL, null, intent({ perMesh: new Map([[1, 0.5]]), uv: new Map([[2, scaleU(2)]]) }), null);
    const r = recordFromRun(null, req, report(), out());
    expect(r.appliedOps.meshRatios.size).toBe(0);
    expect(r.appliedOps.uvMatrices.size).toBe(0);
  });

  it('automatic (budget) simplification is recorded by the achieved share', () => {
    const r = recordFromRun(null, runInputsFor(ORIGINAL, null, intent(), null), report({ simplified: simplified([part(4, 200, 100), part(4, 200, 100)]) }), out());
    expect(r.appliedOps.meshRatios.get(4)).toBeCloseTo(0.5, 9);
  });

  it('keeps the compressed file bytes next to the plain bytes', () => {
    const file = bytes(3);
    const r = recordFromRun(null, runInputsFor(ORIGINAL, null, intent(), null), report(), { bytes: bytes(7), fileBytes: file, verification: 1 });
    expect(r.fileBytes).toBe(file);
    expect(r.bytes.byteLength).toBe(7);
  });
});

describe('replaceAfterVerified: the record changes only on a verified run', () => {
  const run = (kind: ShownBytes) => ({ request: runInputsFor(kind, null, intent({ perTexture: new Map([[0, 32]]) }), null), report: report(), output: out(9) });

  it('verified: replaced as a whole, with the new bytes and what the run did', () => {
    const current = firstCopy();
    const next = replaceAfterVerified(current, run(SHOWN_COPY), true)!;
    expect(next).not.toBe(current);
    expect(next.bytes.byteLength).toBe(9);
    expect(next.appliedOps.textureCaps.get(0)).toBe(32);
    expect(next.appliedOps.meshRatios.get(1)).toBe(0.5); // carried over from the copy the run started from
  });

  it('verified from the Original: the previous record does not leak in', () => {
    const next = replaceAfterVerified(firstCopy(), run(ORIGINAL), true)!;
    expect(next.appliedOps.meshRatios.size).toBe(0);
    expect(next.sourceOfRun).toBe('original');
  });

  it('first verified run creates the record (the record exists exactly when the copy does)', () => {
    expect(replaceAfterVerified(null, run(ORIGINAL), true)).not.toBeNull();
  });

  it('failed or unverified run: the same record object stays, byte for byte and operation for operation', () => {
    const current = firstCopy();
    expect(replaceAfterVerified(current, run(SHOWN_COPY), false)).toBe(current);
    expect(replaceAfterVerified(null, run(ORIGINAL), false)).toBeNull();
  });
});
