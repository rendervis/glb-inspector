import { Document, NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRDracoMeshCompression, ALL_EXTENSIONS } from '@gltf-transform/extensions';
import draco3d from 'draco3dgltf';
import fc from 'fast-check';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { beforeAll, describe, expect, it } from 'vitest';
import { preflightGlb } from './preflight';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const noImages = () => null;
let io: NodeIO;

beforeAll(async () => {
  const locateFile = (f: string) => new URL(`../../node_modules/draco3dgltf/${f}`, import.meta.url).href;
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'draco3d.encoder': await draco3d.createEncoderModule({ locateFile }),
    'draco3d.decoder': await draco3d.createDecoderModule({ locateFile }),
    'meshopt.encoder': MeshoptEncoder,
    'meshopt.decoder': MeshoptDecoder,
  });
}, 30000);

/** A w x h grid of vertices, one triangle pair per cell, optionally with normals and UVs, as one or two primitives. */
function buildDocument(w: number, h: number, twoPrims: boolean, attrs: boolean, kind: 'draco' | 'meshopt'): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();
  if (kind === 'draco') doc.createExtension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions({ method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER });
  else doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  const mesh = doc.createMesh('m');
  for (let k = 0; k < (twoPrims ? 2 : 1); k++) {
    const pos = new Float32Array(w * h * 3);
    const nrm = new Float32Array(w * h * 3);
    const uv = new Float32Array(w * h * 2);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      pos.set([x + k, y, Math.sin(x * 0.7 + y) * 0.2], i * 3);
      nrm.set([0, 0, 1], i * 3);
      uv.set([x / Math.max(1, w - 1), y / Math.max(1, h - 1)], i * 2);
    }
    const idx: number[] = [];
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
      const a = y * w + x;
      idx.push(a, a + 1, a + w, a + 1, a + w + 1, a + w);
    }
    const prim = doc.createPrimitive()
      .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(pos).setBuffer(buffer))
      .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint16Array(idx)).setBuffer(buffer));
    if (attrs) {
      prim.setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(nrm).setBuffer(buffer));
      prim.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(uv).setBuffer(buffer));
    }
    mesh.addPrimitive(prim);
  }
  doc.createScene().addChild(doc.createNode().setMesh(mesh));
  return doc;
}

async function decodedTotals(bytes: Uint8Array) {
  const doc = await io.readBinary(bytes);
  let vertices = 0, indices = 0, geometryBytes = 0;
  for (const mesh of doc.getRoot().listMeshes()) for (const prim of mesh.listPrimitives()) {
    vertices += prim.getAttribute('POSITION')!.getCount();
    indices += prim.getIndices()?.getCount() ?? 0;
    for (const a of [...prim.listAttributes(), prim.getIndices()]) if (a) geometryBytes += a.getArray()!.byteLength;
  }
  return { vertices, indices, geometryBytes };
}

describe('preflight bound for compressed geometry', () => {
  for (const kind of ['draco', 'meshopt'] as const) {
    it(`${kind}: passes and the bound is at least the decoded size (Property 7)`, async () => {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 9 }), fc.integer({ min: 2, max: 9 }), fc.boolean(), fc.boolean(), async (w, h, two, attrs) => {
        const bytes = await io.writeBinary(buildDocument(w, h, two, attrs, kind));
        const { json } = await io.binaryToJSON(bytes);
        const compressed = JSON.stringify(json).includes(kind === 'draco' ? 'KHR_draco_mesh_compression' : 'EXT_meshopt_compression');
        expect(compressed).toBe(true);
        const r = preflightGlb(json as Json, bytes.byteLength, noImages);
        expect(r.violations).toEqual([]);
        const decoded = await decodedTotals(bytes);
        expect(r.estimates.vertices!).toBeGreaterThanOrEqual(decoded.vertices);
        expect(r.estimates.indices!).toBeGreaterThanOrEqual(decoded.indices);
        expect(r.estimates.decodedGeometryBytes!).toBeGreaterThanOrEqual(decoded.geometryBytes);
      }), { numRuns: 15 });
    }, 60000);
  }

  async function dracoJson(): Promise<Json> {
    return structuredClone((await io.binaryToJSON(await io.writeBinary(buildDocument(4, 4, false, true, 'draco')))).json) as Json;
  }
  async function meshoptJson(): Promise<Json> {
    return structuredClone((await io.binaryToJSON(await io.writeBinary(buildDocument(4, 4, false, true, 'meshopt')))).json) as Json;
  }
  const refused = (json: Json) => preflightGlb(json, 1000, noImages).violations.some((v) => v.kind === 'indeterminate');

  it('refuses crafted Draco JSON: missing extension fields, missing or inconsistent counts', async () => {
    const base = await dracoJson();
    expect(refused(base)).toBe(false);
    const noBufferView = structuredClone(base);
    delete noBufferView.meshes[0].primitives[0].extensions.KHR_draco_mesh_compression.bufferView;
    expect(refused(noBufferView)).toBe(true);
    const outside = structuredClone(base);
    outside.bufferViews[outside.meshes[0].primitives[0].extensions.KHR_draco_mesh_compression.bufferView].byteLength = 1e9;
    expect(refused(outside)).toBe(true);
    const noCount = structuredClone(base);
    delete noCount.accessors[noCount.meshes[0].primitives[0].attributes.POSITION].count;
    expect(refused(noCount)).toBe(true);
    const mismatch = structuredClone(base);
    mismatch.accessors[mismatch.meshes[0].primitives[0].attributes.NORMAL].count += 1;
    expect(refused(mismatch)).toBe(true);
  });

  it('refuses crafted meshopt JSON: count x byteStride too small, bad stride, bad fields', async () => {
    const base = await meshoptJson();
    expect(refused(base)).toBe(false);
    const withExt = (mutate: (ext: Json) => void) => {
      const j = structuredClone(base);
      const view = j.bufferViews.find((v: Json) => v.extensions?.EXT_meshopt_compression);
      mutate(view.extensions.EXT_meshopt_compression);
      return j;
    };
    expect(refused(withExt((e) => { e.count = 1; }))).toBe(true);
    expect(refused(withExt((e) => { delete e.count; }))).toBe(true);
    expect(refused(withExt((e) => { e.byteStride = 300; }))).toBe(true);
    expect(refused(withExt((e) => { e.mode = 'NOPE'; }))).toBe(true);
    expect(refused(withExt((e) => { e.byteLength = 1e9; }))).toBe(true);
  });

  it('refuses compressed files over the limits with the existing exceed messages', async () => {
    const j = await meshoptJson();
    j.accessors[j.meshes[0].primitives[0].attributes.POSITION].count = 4_000_000;
    const r = preflightGlb(j, 1000, noImages);
    expect(r.violations.some((v) => v.kind === 'exceeds' && v.limit === 'maxVertices')).toBe(true);
    const d = await dracoJson();
    d.accessors[d.meshes[0].primitives[0].attributes.POSITION].count = 4_000_000;
    d.accessors.forEach((a: Json) => { a.count = 4_000_000; });
    expect(preflightGlb(d, 1000, noImages).violations.some((v) => v.kind === 'exceeds' && v.limit === 'maxVertices')).toBe(true);
  });
});
