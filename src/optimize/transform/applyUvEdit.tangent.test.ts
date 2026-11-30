// Requirement 15.1, 15.2, 15.3, 15.7: applyUvEdit rewrites an existing TANGENT, never adds one, keeps it byte-identical for a pure offset.
import { Document } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { applyUvEdit, createIO, uvEditProblem } from './apply';
import type { Json } from './glbIO';
import type { UvEditOp } from './types';

const POS = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
const NRM = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
const UV = new Float32Array([0, 0, 1, 0, 0, 1]);
const TAN = new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);

async function build(opts: { tangent?: boolean; shareTangent?: boolean; positions?: Float32Array } = {}) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const acc = (type: 'VEC2' | 'VEC3' | 'VEC4', arr: Float32Array) => doc.createAccessor().setType(type).setArray(arr.slice()).setBuffer(buffer);
  const normal = acc('VEC3', NRM);
  const tangent = opts.tangent === false ? null : acc('VEC4', TAN);
  const mesh = doc.createMesh();
  const count = opts.shareTangent ? 2 : 1;
  for (let i = 0; i < count; i++) {
    const prim = doc.createPrimitive().setAttribute('POSITION', acc('VEC3', opts.positions ?? POS)).setAttribute('NORMAL', normal).setAttribute('TEXCOORD_0', acc('VEC2', UV));
    if (tangent) prim.setAttribute('TANGENT', tangent);
    mesh.addPrimitive(prim);
  }
  doc.createScene().addChild(doc.createNode().setMesh(mesh));
  const json = await createIO().writeJSON(doc);
  return { doc, json: json.json as unknown as Json };
}

const edit = (matrix: number[], primitive = 0): UvEditOp => ({ mesh: 0, primitive, uvSet: 0, matrix });
const ROT90 = [0, 1, 0, -1, 0, 0, 0, 0, 1];
const OFFSET = [1, 0, 0, 0, 1, 0, 0.3, -0.2, 1];
const MIRROR = [1, 0, 0, 0, -1, 0, 0, 0, 1];

const tangentOf = (doc: Document, i = 0) => doc.getRoot().listMeshes()[0]!.listPrimitives()[i]!.getAttribute('TANGENT')?.getArray() as Float32Array | undefined;

describe('applyUvEdit and TANGENT', () => {
  it('rewrites an existing TANGENT for a rotated map', async () => {
    const { doc, json } = await build();
    const done = applyUvEdit(doc, json, [edit(ROT90)]);
    expect(done[0]!.tangentRewritten).toBe(true);
    const t = tangentOf(doc)!;
    expect(Math.abs(t[0]!)).toBeLessThan(1e-6);
    expect(Math.abs(t[1]!)).toBeCloseTo(1, 6);
    expect(t[3]).toBe(1);
  });

  it('flips w for a mirrored map', async () => {
    const { doc, json } = await build();
    applyUvEdit(doc, json, [edit(MIRROR)]);
    expect(tangentOf(doc)![3]).toBe(-1);
  });

  it('does not add a TANGENT when the primitive has none', async () => {
    const { doc, json } = await build({ tangent: false });
    const done = applyUvEdit(doc, json, [edit(ROT90)]);
    expect(done[0]!.tangentRewritten).toBe(false);
    expect(tangentOf(doc)).toBeUndefined();
  });

  it('keeps TANGENT byte-identical for a pure offset', async () => {
    const { doc, json } = await build();
    const done = applyUvEdit(doc, json, [edit(OFFSET)]);
    expect(done[0]!.tangentRewritten).toBe(false);
    expect(Array.from(tangentOf(doc)!)).toEqual(Array.from(TAN));
  });

  it('splits a TANGENT accessor shared with an unedited primitive', async () => {
    const { doc, json } = await build({ shareTangent: true });
    applyUvEdit(doc, json, [edit(ROT90, 0)]);
    const [p0, p1] = doc.getRoot().listMeshes()[0]!.listPrimitives();
    expect(p0!.getAttribute('TANGENT')).not.toBe(p1!.getAttribute('TANGENT'));
    expect(Array.from(tangentOf(doc, 1)!)).toEqual(Array.from(TAN));
  });

  it('refuses a quantized TANGENT, naming TANGENT and the kind', async () => {
    const { json } = await build();
    const accessors = json.accessors as Array<Record<string, unknown>>;
    const prim = ((json.meshes as Array<Record<string, unknown>>)[0]!.primitives as Array<Record<string, unknown>>)[0]!;
    const ti = (prim.attributes as Record<string, number>).TANGENT!;
    accessors[ti] = { ...accessors[ti], componentType: 5122, normalized: true };
    expect(uvEditProblem(json, [edit(ROT90)])).toMatch(/TANGENT.*quantized/);
  });


  it('follows the real UV density: a 2 x 1 m surface with UV 0-1 rotated 30 degrees gives (0.961, -0.277), not (0.866, -0.500)', async () => {
    // Independent reference: the surface is P(u, v) = (2u, v, 0). After u' = cos.u - sin.v, v' = sin.u + cos.v the direction of
    // increasing u' is dP/du' = J . d(u,v)/du' = (2 cos, -sin, 0), normalised. This is what MikkTSpace gives for a flat surface.
    const { doc, json } = await build({ positions: new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 0]) });
    const r = (30 * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
    applyUvEdit(doc, json, [edit([cos, sin, 0, -sin, cos, 0, 0, 0, 1])]);
    const t = tangentOf(doc)!;
    const len = Math.hypot(2 * cos, sin);
    for (let v = 0; v < 3; v++) {
      expect(t[v * 4]).toBeCloseTo((2 * cos) / len, 5);
      expect(t[v * 4 + 1]).toBeCloseTo(-sin / len, 5);
      expect(t[v * 4 + 2]).toBeCloseTo(0, 6);
      expect(t[v * 4 + 3]).toBe(1); // the map is a rotation: handedness kept
    }
    expect(t[0]).toBeCloseTo(0.961, 3);
    expect(t[1]).toBeCloseTo(-0.277, 3);
  });

  it('keeps TANGENT byte-identical for a positive per-axis scale (directions do not change)', async () => {
    const { doc, json } = await build({ positions: new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 0]) });
    const done = applyUvEdit(doc, json, [edit([3, 0, 0, 0, 0.5, 0, 0.1, 0, 1])]);
    expect(done[0]!.tangentRewritten).toBe(false);
    expect(Array.from(tangentOf(doc)!)).toEqual(Array.from(TAN));
  });
});
