// Regression tests for audit findings A1 and A2. Fixtures are tiny JSON that DECLARES dangerous values; nothing is allocated.
import { describe, expect, it, vi } from 'vitest';
import { packGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import { limitValue } from './limits';
import { preflightGlb } from './preflight';
import { makeController } from '../testUtils';

const asset = { version: '2.0' };
const none = () => null;
const has = (r: ReturnType<typeof preflightGlb>, limit: string, kind?: string) => r.violations.some((v) => v.limit === limit && (!kind || v.kind === kind));
const model = (accessors: unknown[], attributes: Record<string, number> = { POSITION: 0 }, extra: Record<string, unknown> = {}) => ({
  asset, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes }] }], accessors, ...extra,
});

describe('A1: every accessor the loader may allocate is bounded', () => {
  it('the audit reproduction: POSITION 3 plus NORMAL 100,000,000 with no bufferView is rejected', () => {
    const r = preflightGlb(model([{ count: 3, type: 'VEC3', componentType: 5126 }, { count: 100_000_000, type: 'VEC3', componentType: 5126 }], { POSITION: 0, NORMAL: 1 }), 100, none);
    expect(has(r, 'maxAccessorBytes', 'exceeds')).toBe(true);
    expect(r.violations.find((v) => v.limit === 'maxAccessorBytes')!.value).toBe(1_200_000_000);
    expect(has(r, 'maxVertices', 'indeterminate')).toBe(true); // the count mismatch is reported too
  });
  it('a mismatch between attribute counts is refused before the loader even when each size is small', () => {
    const r = preflightGlb(model([{ count: 3, type: 'VEC3', componentType: 5126 }, { count: 4, type: 'VEC3', componentType: 5126 }], { POSITION: 0, NORMAL: 1 }), 100, none);
    expect(r.violations.map((v) => v.detail).join(' ')).toContain('NORMAL has 4 entries but POSITION has 3');
  });
  it('morph target attributes are checked too', () => {
    const j = model([{ count: 3, type: 'VEC3', componentType: 5126 }, { count: 9, type: 'VEC3', componentType: 5126 }]);
    (j.meshes[0]!.primitives[0] as Record<string, unknown>).targets = [{ POSITION: 1 }];
    expect(has(preflightGlb(j, 100, none), 'maxVertices', 'indeterminate')).toBe(true);
  });
  it('accessors that are not attributes (animation, skin matrices) are bounded as well', () => {
    const j = model([{ count: 3, type: 'VEC3', componentType: 5126 }, { count: 200_000_000, type: 'SCALAR', componentType: 5126 }, { count: 10_000_000, type: 'MAT4', componentType: 5126 }]);
    const r = preflightGlb(j, 100, none);
    expect(r.violations.filter((v) => v.limit === 'maxAccessorBytes' && v.kind === 'exceeds')).toHaveLength(2);
  });
  it('the combined allocation is bounded even when each accessor is below its own limit', () => {
    const per = Math.floor(limitValue('maxAccessorBytes') / 4 / 3) - 10;
    const many = Array.from({ length: 8 }, () => ({ count: per, type: 'VEC3', componentType: 5126 }));
    const r = preflightGlb(model(many), 100, none);
    expect(has(r, 'maxAccessorBytes')).toBe(false);
    expect(has(r, 'maxDecodedGeometryBytes', 'exceeds')).toBe(true);
  });
  it('unusable accessor descriptions are indeterminate, not zero', () => {
    for (const bad of [{ count: -1, type: 'VEC3', componentType: 5126 }, { count: 1.5, type: 'VEC3', componentType: 5126 }, { count: 3, type: 'VEC9', componentType: 5126 }, { count: 3, type: 'VEC3', componentType: 1 }, { type: 'VEC3', componentType: 5126 }]) {
      expect(has(preflightGlb(model([bad]), 100, none), 'maxAccessorBytes', 'indeterminate'), JSON.stringify(bad)).toBe(true);
    }
  });
  it('an invalid sparse count is refused', () => {
    expect(has(preflightGlb(model([{ count: 3, type: 'VEC3', componentType: 5126, sparse: { count: 99 } }]), 100, none), 'maxAccessorBytes', 'indeterminate')).toBe(true);
  });
  it('an ordinary model is still accepted', () => {
    const r = preflightGlb(model([{ count: 24, type: 'VEC3', componentType: 5126 }, { count: 24, type: 'VEC3', componentType: 5126 }, { count: 36, type: 'SCALAR', componentType: 5123 }], { POSITION: 0, NORMAL: 1 }, {}), 100, none);
    expect(r.violations).toEqual([]);
  });
  it('through the controller: the loader is never called and the state is rejected', async () => {
    const json = model([{ count: 3, type: 'VEC3', componentType: 5126 }, { count: 100_000_000, type: 'VEC3', componentType: 5126 }], { POSITION: 0, NORMAL: 1 });
    const parse = vi.fn();
    const controller = makeController(parse);
    await controller.open({ name: 'bomb.glb', size: 400, arrayBuffer: async () => toArrayBuffer(packGlb(json, null)) });
    expect(parse).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ status: 'rejected', stage: 'preflight' });
  });
});

describe('A2: the whole graph the loader will process is checked', () => {
  const sceneTwoCycle = {
    asset, scene: 0, scenes: [{ nodes: [0] }, { nodes: [1] }],
    nodes: [{ name: 'ok' }, { name: 'a', children: [2] }, { name: 'b', children: [1] }],
  };
  it('the audit reproduction: a cycle in a NON-default scene is refused', () => {
    const r = preflightGlb(sceneTwoCycle, 100, none);
    expect(r.violations.find((v) => v.limit === 'maxNodeDepth')?.detail).toContain('cycle');
  });
  it('a cycle among nodes that no scene lists is refused as well (animations and cameras still reach them)', () => {
    const j = { asset, scene: 0, scenes: [{ nodes: [0] }], nodes: [{}, { children: [2] }, { children: [1] }] };
    expect(has(preflightGlb(j, 100, none), 'maxNodeDepth', 'exceeds')).toBe(true);
  });
  it('a deep chain in a non-default scene is refused', () => {
    const depth = limitValue('maxNodeDepth') + 5;
    const nodes = [{}, ...Array.from({ length: depth }, (_, i) => ({ children: i + 1 < depth ? [i + 2] : [] }))];
    const j = { asset, scene: 0, scenes: [{ nodes: [0] }, { nodes: [1] }], nodes };
    expect(has(preflightGlb(j, 100, none), 'maxNodeDepth', 'exceeds')).toBe(true);
  });
  it('triangles are counted across every scene the loader builds', () => {
    const tri = Math.floor(limitValue('maxRenderedTriangles') / 3 / 2) + 1; // one scene alone is fine, three are not
    const j = {
      asset, scenes: [{ nodes: [0] }, { nodes: [0] }, { nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      accessors: [{ count: 3, type: 'VEC3', componentType: 5126 }, { count: tri * 3 * 2, type: 'SCALAR', componentType: 5125 }],
    };
    expect(has(preflightGlb({ ...j, scenes: [j.scenes[0]!] }, 100, none), 'maxRenderedTriangles')).toBe(false);
    expect(has(preflightGlb(j, 100, none), 'maxRenderedTriangles', 'exceeds')).toBe(true);
  });
  it('a normal multi-scene model is accepted', () => {
    const j = { asset, scenes: [{ nodes: [0] }, { nodes: [1] }], nodes: [{ name: 'a' }, { name: 'b', children: [2] }, { name: 'c' }] };
    expect(preflightGlb(j, 100, none).violations).toEqual([]);
  });
  it('through the controller: the loader is never called', async () => {
    const parse = vi.fn();
    const controller = makeController(parse);
    await controller.open({ name: 'cycle.glb', size: 300, arrayBuffer: async () => toArrayBuffer(packGlb(sceneTwoCycle, null)) });
    expect(parse).not.toHaveBeenCalled();
    expect(controller.getState().status).toBe('rejected');
  });
});