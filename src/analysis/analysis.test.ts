import { describe, expect, it } from 'vitest';
import { buildDenseSideTableGlb, buildSideTableGlb, toArrayBuffer } from '../../scripts/glbBuilder.mjs';
import {
  buildCleanTexturedGlb, buildCorruptTextureGlb, buildDegenerateGlb, buildDracoLikeGlb, buildInstancedGlb, buildInvalidDataGlb,
  buildMissingUvGlb, buildPrimitiveModesGlb, buildTransformedGlb, buildUnnamedMeshGlb, buildWideTextureGlb,
} from '../../scripts/fixtures.mjs';
import { decodePng } from '../../scripts/pngTools.mjs';
import { measureGlb } from './measure';
import { runKhronosValidator } from './validatorAdapter';
import { CancelledError, type Finding, type Measurements } from './types';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };
const run = (glb: Uint8Array, extra: Parameters<typeof measureGlb>[1] = {}): Promise<Measurements> =>
  measureGlb(toArrayBuffer(glb), { decodeImage, validate: runKhronosValidator, ...extra });

const findings = (m: Measurements, id: string): Finding[] => {
  const outcome = m.outcomes[id]!;
  return outcome.ran ? outcome.findings : [];
};
const issuesOnly = (m: Measurements, ids: string[]) => ids.flatMap((id) => findings(m, id)).filter((f) => f.severity !== 'info');
const OWN_CHECKS = ['geometry-validity', 'geometry-degenerate', 'uv-coverage', 'uv-values', 'uv-degenerate', 'primitive-modes', 'unnamed-mesh', 'texture-decode'];

describe('clean controls', () => {
  it('a clean textured model produces no errors or warnings', async () => {
    const m = await run(buildCleanTexturedGlb());
    expect(issuesOnly(m, OWN_CHECKS)).toEqual([]);
    expect(m.validator?.numErrors).toBe(0);
    expect(m.metrics!.textures[0]).toMatchObject({ width: 32, height: 32, decode: 'ok', sizeSource: 'decoded', sniffedMimeType: 'image/png' });
    expect(m.metrics!.triangles).toMatchObject({ authored: 12, rendered: 12, complete: true });
    expect(m.metrics!.bounds!.size).toEqual([0.5, 0.5, 0.5]);
    for (const id of OWN_CHECKS) expect(m.outcomes[id]!.ran, id).toBe(true);
  });

  it('the side-table sample: world bounds 0.6 x 0.74 x 0.6, reused meshes counted per node', async () => {
    const m = await run(buildSideTableGlb());
    const size = m.metrics!.bounds!.size;
    expect(size[0]).toBeCloseTo(0.6, 6);
    expect(size[1]).toBeCloseTo(0.74, 6);
    expect(size[2]).toBeCloseTo(0.6, 6);
    expect(m.metrics!.bounds!.approximate).toBe(false);
    // two unique 12-triangle meshes; the oak mesh is used by 2 nodes, the dark mesh by 4
    expect(m.metrics!.triangles).toMatchObject({ authored: 24, rendered: 12 * 2 + 12 * 4, complete: true });
    expect(m.metrics!.counts).toMatchObject({ meshes: 2, primitives: 2, materials: 2, textures: 0, nodes: 8 });
    expect(issuesOnly(m, OWN_CHECKS)).toEqual([]);
  });

  it('the dense sample has the expected triangle count', async () => {
    const m = await run(buildDenseSideTableGlb(), { validate: undefined });
    const panel = 2 * 519 * 519;
    expect(m.metrics!.triangles.rendered).toBe(24 + 48 + panel);
    expect(m.metrics!.triangles.authored).toBe(24 + panel);
  });
});

describe('defect fixtures', () => {
  it('missing UV set: one error, targeting the primitive, material and texture', async () => {
    const m = await run(buildMissingUvGlb());
    const [f, ...rest] = findings(m, 'uv-coverage');
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ id: 'uv-missing:mesh=0:prim=0:set=0', severity: 'error', checkId: 'uv-coverage' });
    expect(f!.evidence).toMatchObject({ missingAttribute: 'TEXCOORD_0', uvSet: 0, textures: [0] });
    expect(f!.targets.map((t) => t.label)).toEqual(['Node 0 \u201cSeatCushion\u201d \u00b7 primitive 0', 'Material 0 \u201cUpholstery\u201d', 'Texture 0']);
    expect(f!.targets[0]).toMatchObject({ kind: 'primitive', node: 0, mesh: 0, primitive: 0 });
    expect(f!.action).toMatch(/UV/);
  });

  it('the validator reports a missing UV too; the duplicate is suppressed and recorded', async () => {
    const m = await run(buildMissingUvGlb());
    expect(findings(m, 'khronos-validator').some((f) => f.id.endsWith('MESH_PRIMITIVE_TOO_FEW_TEXCOORDS'))).toBe(false);
    expect(m.validator!.duplicatesSuppressed).toEqual(['MESH_PRIMITIVE_TOO_FEW_TEXCOORDS']);
    expect(m.validator!.numErrors).toBe(1); // the validator's own totals are left untouched
  });

  it('a truncated PNG is invisible to the validator, which is why images are decoded independently', async () => {
    const m = await run(buildCorruptTextureGlb());
    expect(m.validator!.numErrors + m.validator!.numWarnings).toBe(0);
    expect(findings(m, 'texture-decode')).toHaveLength(1);
  });

  it('non-finite positions, UVs and out-of-range indices are errors', async () => {
    const m = await run(buildInvalidDataGlb());
    const validity = findings(m, 'geometry-validity');
    expect(validity).toHaveLength(1);
    expect(validity[0]).toMatchObject({ severity: 'error' });
    expect(validity[0]!.evidence).toMatchObject({ 'nonFinite.POSITION': 1, invalidIndexTriangles: 1 });
    const uv = findings(m, 'uv-values').filter((f) => f.severity === 'error');
    expect(uv).toHaveLength(1);
    expect(uv[0]!.evidence).toMatchObject({ uvSet: 0, nonFiniteValues: 1 });
    expect(m.validator!.numErrors).toBeGreaterThan(0);
  });

  it('degenerate triangles and UV-degenerate triangles are counted separately, as warnings', async () => {
    const m = await run(buildDegenerateGlb());
    const g = findings(m, 'geometry-degenerate');
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ severity: 'warning' });
    expect(g[0]!.evidence).toMatchObject({ degenerateTriangles: 1, triangles: 4, firstTriangles: [2] });
    const u = findings(m, 'uv-degenerate');
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ severity: 'warning' });
    expect(u[0]!.evidence).toMatchObject({ uvSet: 0, degenerateUvTriangles: 1, firstTriangles: [3] });
    expect(findings(m, 'geometry-validity')).toEqual([]);
  });

  it('a truncated PNG fails decoding, keeps its header size, and targets image, texture and material', async () => {
    const m = await run(buildCorruptTextureGlb());
    const [f] = findings(m, 'texture-decode');
    expect(f).toMatchObject({ id: 'texture-decode:image=0', severity: 'error' });
    expect(f!.evidence).toMatchObject({ image: 0, mimeType: 'image/png', headerWidth: 32, headerHeight: 32 });
    expect(f!.targets.map((t) => t.kind)).toEqual(['image', 'texture', 'material']);
    expect(m.metrics!.textures[0]).toMatchObject({ decode: 'failed', width: 32, height: 32, sizeSource: 'header' });
    expect(m.metrics!.textures[0]!.decodeError).toBeTruthy();
  });

  it('a wide texture decodes to its real size; the validator notes non-power-of-two as information', async () => {
    const m = await run(buildWideTextureGlb());
    expect(m.metrics!.textures[0]).toMatchObject({ width: 2560, height: 256, decode: 'ok' });
    expect(findings(m, 'texture-decode')).toEqual([]);
    const npot = findings(m, 'khronos-validator').find((f) => f.id === 'khronos-validator:IMAGE_NPOT_DIMENSIONS');
    expect(npot).toMatchObject({ severity: 'info', source: 'khronos-validator' });
    expect(npot!.targets[0]).toMatchObject({ kind: 'image', image: 0 });
  });

  it('a primitive with no UV set is one error, not a reason to call the UV data checks untestable', async () => {
    const m = await run(buildMissingUvGlb());
    for (const id of ['uv-values', 'uv-degenerate']) expect(m.outcomes[id], id).toEqual({ ran: true, findings: [] });
  });

  it('decode messages have no doubled full stop', async () => {
    const m = await run(buildCorruptTextureGlb());
    expect(findings(m, 'texture-decode')[0]!.summary).not.toMatch(/\.\./);
  });

  it('finding ids are stable between runs', async () => {
    const ids = async () => (await Promise.all(['khronos-validator', ...OWN_CHECKS].map(async (id) => findings(await run(buildMissingUvGlb()), id).map((f) => f.id)))).flat();
    expect(await ids()).toEqual(await ids());
  });
});

describe('unnamed mesh nodes', () => {
  it('flags mesh nodes with a missing or blank name, from the glTF nodes, and ignores nameless groups', async () => {
    const m = await run(buildUnnamedMeshGlb(), { validate: undefined });
    const f = findings(m, 'unnamed-mesh');
    expect(f.map((x) => x.id)).toEqual(['unnamed-mesh:node=2', 'unnamed-mesh:node=3']);
    expect(f.every((x) => x.severity === 'warning' && x.targets[0]!.kind === 'node')).toBe(true);
    expect(f[0]!.targets[0]!.label).toBe('Node 2 (unnamed)');
    expect(f[0]!.evidence).toMatchObject({ node: 2, mesh: 0, meshName: 'CubeMesh' });
  });

  it('named parts produce no finding', async () => {
    expect(findings(await run(buildSideTableGlb(), { validate: undefined }), 'unnamed-mesh')).toEqual([]);
  });
});

describe('transforms, instancing and primitive modes', () => {
  it('world bounds apply node transforms (hand-computed)', async () => {
    const m = await run(buildTransformedGlb(), { validate: undefined });
    const b = m.metrics!.bounds!;
    const close = (actual: number[], expected: number[]) => actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 6));
    close(b.min, [8.5, -1, -1.5]);
    close(b.max, [11.5, 1, -0.5]);
    close(b.size, [3, 2, 1]);
    expect(b.approximate).toBe(false);
  });

  it('EXT_mesh_gpu_instancing multiplies rendered triangles and widens bounds', async () => {
    const m = await run(buildInstancedGlb(), { validate: undefined });
    expect(m.metrics!.triangles).toMatchObject({ authored: 12, rendered: 36 });
    expect(m.metrics!.counts.instancedNodes).toBe(1);
    expect(m.metrics!.bounds!.min).toEqual([-0.5, -0.5, -0.5]);
    expect(m.metrics!.bounds!.max).toEqual([2.5, 3.5, 0.5]);
    expect(m.metrics!.bounds!.approximate).toBe(true);
  });

  it('counts triangles per primitive mode and reports points and lines for review', async () => {
    const m = await run(buildPrimitiveModesGlb(), { validate: undefined });
    expect(m.metrics!.triangles).toMatchObject({ authored: 8, rendered: 8, nonTrianglePrimitives: 2, byMode: { TRIANGLES: 2, TRIANGLE_STRIP: 3, TRIANGLE_FAN: 3, LINES: 0, POINTS: 0 } });
    const modes = findings(m, 'primitive-modes');
    expect(modes).toHaveLength(2);
    expect(modes.every((f) => f.severity === 'review')).toBe(true);
  });
});

describe('unsupported data is "not checked", never a pass', () => {
  it('compressed geometry: data checks are not run, JSON-only facts are still reported', async () => {
    const m = await run(buildDracoLikeGlb(), { validate: undefined });
    for (const id of ['geometry-validity', 'geometry-degenerate', 'uv-values', 'uv-degenerate']) {
      const o = m.outcomes[id]!;
      expect(o.ran, id).toBe(false);
      if (!o.ran) expect(o.reason).toMatch(/draco/i);
    }
    expect(findings(m, 'uv-coverage')).toHaveLength(1); // decided from the JSON alone
    expect(m.metrics!.triangles).toMatchObject({ rendered: 12, complete: true });
    expect(m.metrics!.bounds).toMatchObject({ size: [1, 1, 1], approximate: true });
    expect(m.limitations.join(' ')).toMatch(/could not be read/);
  });

  it('without an image decoder the texture-decode check is not run', async () => {
    const m = await run(buildCleanTexturedGlb(), { decodeImage: undefined });
    expect(m.outcomes['texture-decode']).toMatchObject({ ran: false });
  });

  it('without the validator it is reported as not available', async () => {
    const m = await run(buildCleanTexturedGlb(), { validate: undefined });
    expect(m.outcomes['khronos-validator']).toMatchObject({ ran: false });
    expect(m.validator).toBeNull();
  });

  it('a validator failure is reported, not hidden', async () => {
    const m = await run(buildCleanTexturedGlb(), { validate: async () => { throw new Error('boom'); } });
    expect(m.outcomes['khronos-validator']).toMatchObject({ ran: false, reason: expect.stringContaining('boom') });
  });

  it('an invalid container yields nothing but not-run outcomes', async () => {
    const m = await measureGlb(new ArrayBuffer(8));
    expect(m.metrics).toBeNull();
    expect(Object.values(m.outcomes).every((o) => !o.ran)).toBe(true);
  });

  it('cancellation stops the analysis with CancelledError', async () => {
    let calls = 0;
    await expect(run(buildMissingUvGlb(), { isCancelled: () => ++calls > 2 })).rejects.toBeInstanceOf(CancelledError);
  });
});

describe('Khronos validator integration', () => {
  it('runs with external resources disabled and records refused requests', async () => {
    const { buildGlbWithExternalReferences } = await import('../../scripts/glbBuilder.mjs');
    const glb = buildGlbWithExternalReferences({ bufferUris: ['https://tracker.test/a.bin'] });
    const run1 = await runKhronosValidator(new Uint8Array(glb));
    expect(run1.externalRequests).toEqual(['https://tracker.test/a.bin']);
    expect(run1.report.issues.numErrors).toBeGreaterThan(0);
  });
});
