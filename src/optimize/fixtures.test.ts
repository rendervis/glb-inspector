import { buildOptimizeFixtureGlb, buildUnsupportedOptimizeGlb } from '../../scripts/fixtures.mjs';
import { describe, expect, it } from 'vitest';
import { parseGlbContainer } from '../glb';
import { toArrayBuffer } from '../../scripts/glbBuilder.mjs';
describe('optimize fixtures', () => {
  it('builds valid GLBs with the documented content, and is deterministic', () => {
    const a = buildOptimizeFixtureGlb(), b = buildOptimizeFixtureGlb();
    expect(a.equals(b)).toBe(true);
    const parsed = parseGlbContainer(toArrayBuffer(a));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const j = parsed.container.json as { nodes: Array<{ name: string }>; materials: Array<{ name: string }>; images: unknown[] };
    expect(j.nodes.map((n) => n.name)).toEqual(['Root', 'TableTop', 'TableTopCopy', 'Leg', 'Cushion', 'EmptyLeaf']);
    expect(j.materials.map((m) => m.name)).toEqual(['Oak', 'OakCopy', 'Leather', 'Shared', 'Unused']);
    expect(j.images).toHaveLength(3);
  });
  it.each(['draco', 'nested-unknown-extension', 'avif-image', 'external-uri', 'required-unknown', 'instancing'])('builds a valid container for the unsupported kind %s', (kind) => {
    expect(parseGlbContainer(toArrayBuffer(buildUnsupportedOptimizeGlb(kind))).ok).toBe(true);
  });
});