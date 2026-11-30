import { describe, expect, it } from 'vitest';
import { Mesh, Object3D } from 'three';
import type { SceneIndex } from './sceneIndex';
import type { SourceModel } from './analysis/source';
import { NOT_IN_COPY, carriesOver, locateTarget } from './locate';

function indexWith(materialObjects: Map<number, Object3D>): SceneIndex {
  const primitives = [...materialObjects].map(([material, object]) => ({ node: 0, mesh: 0, primitive: material, material, object }));
  return { nodeObjects: new Map(), primitives } as unknown as SceneIndex;
}

describe('locateTarget', () => {
  const copyObject = new Mesh();
  const copyIndex = indexWith(new Map([[0, copyObject]]));
  const base = { index: copyIndex, source: null, selectionModel: 'copy', shown: 'copy' } as const;

  it('resolves a copy target against the copy index', () => {
    const r = locateTarget({ ...base, target: { kind: 'material', material: 0, label: 'M' } });
    expect(r).toEqual({ status: 'found', objects: [copyObject] });
  });

  it('reports an item that is not in the copy and picks no other object', () => {
    const r = locateTarget({ ...base, target: { kind: 'material', material: 3, label: 'Removed' } });
    expect(r).toEqual({ status: 'missing', message: NOT_IN_COPY });
    expect(NOT_IN_COPY).toBe('This item is not in the optimized copy.');
  });

  it('drops a selection that came from the original once the copy is shown', () => {
    const r = locateTarget({ ...base, selectionModel: 'original', target: { kind: 'material', material: 0, label: 'M' } });
    expect(r).toEqual({ status: 'stale' });
  });

  it('stays silent for an empty result on the original', () => {
    const r = locateTarget({ ...base, shown: 'original', selectionModel: 'original', target: { kind: 'material', material: 9, label: 'Unused' } });
    expect(r).toEqual({ status: 'found', objects: [] });
  });
});

describe('carriesOver (D2, Requirement 9.8)', () => {
  const model = (names: Array<string | null>): SourceModel => ({
    nodes: names.map((name, index) => ({ index, name, mesh: index })),
    meshes: names.map((_, index) => ({ index, name: null, primitives: [{}] })),
  }) as unknown as SourceModel;
  const original = model(['Root', 'Top', 'Leg']);
  it('keeps a node that exists in the other version with the same index and name', () => {
    expect(carriesOver({ kind: 'node', node: 1, label: 'Top' }, original, model(['Root', 'Top']))).toBe(true);
    expect(carriesOver({ kind: 'primitive', node: 1, mesh: 1, primitive: 0, label: 'p' }, original, model(['Root', 'Top']))).toBe(true);
  });
  it('drops a node that is missing or has another name in the shown version', () => {
    expect(carriesOver({ kind: 'node', node: 2, label: 'Leg' }, original, model(['Root', 'Top']))).toBe(false);
    expect(carriesOver({ kind: 'node', node: 1, label: 'Top' }, original, model(['Root', 'Seat']))).toBe(false);
    expect(carriesOver({ kind: 'node', node: 1, label: 'Top' }, original, null)).toBe(false);
  });
  it('keeps the whole-file selection', () => {
    expect(carriesOver({ kind: 'file', label: 'Whole file' }, null, null)).toBe(true);
  });
});
