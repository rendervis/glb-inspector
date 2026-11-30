import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildDenseSideTableGlb, buildSideTableGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { buildInstancedGlb, buildCleanTexturedGlb } from '../scripts/fixtures.mjs';
import { measureGlb } from './analysis/measure';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import type { SourceModel } from './analysis/source';
import type { Finding, Measurements, Metrics, Target } from './analysis/types';
import { NOT_IN_VERSION, objectInfoFor, wholeFileTotals, type InspectionLike } from './objectInfo';

const fileTarget: Target = { kind: 'file', label: 'Whole file' };
const finding = (id: string, targets: Target[]): Finding => ({ id, checkId: 'c', severity: 'warning', title: id, summary: '', evidence: {}, targets, action: '', source: 'inspector' });
const inspectionOf = (findings: Finding[]): InspectionLike => ({
  checks: [{ findings }],
  summary: { errors: 0, warnings: findings.length, review: 0, info: 0, passed: 0, notChecked: 0, partial: 0, notApplicable: 0, pending: 0 },
});

interface Loaded { model: SourceModel; metrics: Metrics; m: Measurements }
async function load(glb: Uint8Array): Promise<Loaded> {
  const buffer = toArrayBuffer(glb);
  const m = await measureGlb(buffer);
  return { model: sourceModelFor(buffer)!, metrics: m.metrics!, m };
}

let side: Loaded;
let instanced: Loaded;
let dense: Loaded;
let textured: Loaded;
beforeAll(async () => {
  side = await load(buildSideTableGlb());
  instanced = await load(buildInstancedGlb());
  dense = await load(buildDenseSideTableGlb());
  textured = await load(buildCleanTexturedGlb());
});

const nodeTarget = (node: number): Target => ({ kind: 'node', node, label: `n${node}` });

describe('objectInfoFor', () => {
  it('counts a reused mesh once for each node and never exceeds the file total', () => {
    const per = side.model.order.map((n) => objectInfoFor(nodeTarget(n), side.model, side.metrics, null).info!.triangles!);
    expect(per.reduce((a, b) => a + b, 0)).toBe(side.metrics.triangles.rendered);
    for (const t of per) expect(t).toBeLessThanOrEqual(side.metrics.triangles.rendered);
  });

  it('multiplies by the instance count, as the file total does', () => {
    const per = instanced.model.order.map((n) => objectInfoFor(nodeTarget(n), instanced.model, instanced.metrics, null).info!.triangles!);
    expect(per.reduce((a, b) => a + b, 0)).toBe(instanced.metrics.triangles.rendered);
  });

  it('a root node reports own triangles and a subtree total that covers the file', () => {
    for (const root of side.model.roots) {
      const info = objectInfoFor(nodeTarget(root), side.model, side.metrics, null).info!;
      expect(info.trianglesWithChildren!).toBeGreaterThanOrEqual(info.triangles!);
    }
    const sum = side.model.roots.reduce((a, r) => a + objectInfoFor(nodeTarget(r), side.model, side.metrics, null).info!.trianglesWithChildren!, 0);
    expect(sum).toBe(side.metrics.triangles.rendered);
  });

  it('lists materials and textures with sizes for a textured part', () => {
    const withTexture = textured.model.order.map((n) => objectInfoFor(nodeTarget(n), textured.model, textured.metrics, null).info!).find((i) => i.textures.length > 0)!;
    expect(withTexture.materials.length).toBeGreaterThan(0);
    expect(withTexture.textures[0]!.width).toBeGreaterThan(0);
    expect(withTexture.scope).toBe('object');
  });

  it('lists issues that target the node, its primitive, its material or its texture, and no others', () => {
    const node = side.model.order.find((n) => side.model.nodes[n]!.mesh !== null)!;
    const mesh = side.model.nodes[node]!.mesh!;
    const other = side.model.order.find((n) => n !== node && side.model.nodes[n]!.mesh !== mesh) ?? side.model.order.find((n) => n !== node)!;
    const info0 = objectInfoFor(nodeTarget(node), side.model, side.metrics, null).info!;
    const findings = [
      finding('on-node', [nodeTarget(node)]),
      finding('on-prim', [{ kind: 'primitive', node, mesh, primitive: 0, label: '' }]),
      finding('on-other', [nodeTarget(other)]),
      finding('on-file', [fileTarget]),
      ...(info0.materials[0] ? [finding('on-material', [{ kind: 'material', material: info0.materials[0].material, label: '' }])] : []),
    ];
    const { info } = objectInfoFor(nodeTarget(node), side.model, side.metrics, inspectionOf(findings));
    expect(info!.issues).toContain('on-node');
    expect(info!.issues).toContain('on-prim');
    expect(info!.issues).not.toContain('on-other');
    expect(info!.issues).not.toContain('on-file');
    if (info0.materials[0]) expect(info!.issues).toContain('on-material');
  });

  it('D10: the issue count follows the Issues tab: information findings are listed but not counted', () => {
    const node = side.model.order.find((n) => side.model.nodes[n]!.mesh !== null)!;
    const findings = [finding('w', [nodeTarget(node)]), { ...finding('i1', [nodeTarget(node)]), severity: 'info' as const }, { ...finding('i2', [nodeTarget(node)]), severity: 'info' as const }];
    const { info } = objectInfoFor(nodeTarget(node), side.model, side.metrics, inspectionOf(findings));
    expect(info!.issues).toEqual(['w', 'i1', 'i2']);
    expect(info!.issueCount).toBe(1);
  });

  it('returns null with a reason for unknown targets', () => {
    for (const t of [nodeTarget(9999), { kind: 'material', material: 99, label: '' }, { kind: 'texture', texture: 99, label: '' }, { kind: 'image', image: 99, label: '' }, { kind: 'primitive', node: 0, mesh: 99, primitive: 0, label: '' }] as Target[]) {
      expect(objectInfoFor(t, side.model, side.metrics, null)).toEqual({ info: null, reason: NOT_IN_VERSION });
    }
    expect(objectInfoFor(null, side.model, side.metrics, null).info).toBeNull();
    expect(objectInfoFor(nodeTarget(0), null, null, null).info).toBeNull();
  });
});

describe('wholeFileTotals', () => {
  it('reports file scope with counts and issue totals', () => {
    const t = wholeFileTotals(side.metrics, inspectionOf([finding('a', [fileTarget]), finding('b', [])]));
    expect(t).toMatchObject({ scope: 'file', triangles: side.metrics.triangles.rendered, issues: { warnings: 2, total: 2 } });
    expect(wholeFileTotals(null, null)).toMatchObject({ triangles: null, materials: 0, textures: 0, issues: { total: 0 } });
  });
});

describe('objectInfoFor properties', () => {
  const models = () => [side, dense, instanced, textured];
  const anyTarget = (l: Loaded) => fc.oneof(
    fc.constantFrom(...l.model.order).map(nodeTarget),
    fc.integer({ min: 0, max: Math.max(0, l.model.materials.length) }).map((material): Target => ({ kind: 'material', material, label: '' })),
    fc.integer({ min: 0, max: l.model.textures.length }).map((texture): Target => ({ kind: 'texture', texture, label: '' })),
    fc.integer({ min: 0, max: l.model.nodes.length + 3 }).map(nodeTarget),
  );
  const targetsOf = (l: Loaded) => fc.array(anyTarget(l), { maxLength: 3 });

  it('object triangles never exceed the file triangles', () => {
    for (const l of models()) {
      fc.assert(fc.property(anyTarget(l), (t) => {
        const info = objectInfoFor(t, l.model, l.metrics, null).info;
        if (info?.triangles != null) expect(info.triangles).toBeLessThanOrEqual(l.metrics.triangles.rendered);
      }), { numRuns: 40 });
    }
  });

  it('every issue listed for an object targets it, its materials or its textures', () => {
    for (const l of models()) {
      fc.assert(fc.property(anyTarget(l), fc.array(targetsOf(l), { maxLength: 6 }), (sel, groups) => {
        const findings = groups.map((g, i) => finding(`f${i}`, g));
        const { info } = objectInfoFor(sel, l.model, l.metrics, inspectionOf(findings));
        if (!info) return;
        const mats = new Set(info.materials.map((m) => m.material));
        const texs = new Set(info.textures.map((t) => t.texture));
        for (const id of info.issues) {
          const f = findings.find((x) => x.id === id)!;
          const ok = f.targets.some((t) => (t.kind === 'node' && sel.kind === 'node' && t.node === sel.node)
            || (t.kind === 'material' && mats.has(t.material))
            || (t.kind === 'texture' && texs.has(t.texture))
            || (t.kind === 'primitive' && sel.kind === 'node' && t.node === sel.node)
            || (t.kind === sel.kind && JSON.stringify(t) === JSON.stringify(sel))
            || t.kind === 'image');
          expect(ok).toBe(true);
        }
      }), { numRuns: 40 });
    }
  });

  it('a target outside the shown version gives null and the stated reason, and whole-file totals ignore selection', () => {
    for (const l of models()) {
      const missing = nodeTarget(l.model.nodes.length + 5);
      expect(objectInfoFor(missing, l.model, l.metrics, null)).toEqual({ info: null, reason: NOT_IN_VERSION });
      const before = wholeFileTotals(l.metrics, null);
      objectInfoFor(nodeTarget(l.model.order[0]!), l.model, l.metrics, null);
      expect(wholeFileTotals(l.metrics, null)).toEqual(before);
    }
  });
});
