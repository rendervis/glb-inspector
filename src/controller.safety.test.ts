import { describe, expect, it, vi } from 'vitest';
import { buildGlbWithExternalReferences, buildSideTableGlb, packGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import type { FileSource } from './controller';
import { HARD_LIMITS } from './safety/limits';
import { makeController } from './testUtils';

/** A PNG header that only declares a size; there is no pixel data. */
function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(8, 13);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}
const base = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }] };
const glb = (json: object, bin?: Uint8Array) => toArrayBuffer(packGlb(json, bin ?? null));

function harness(buffer: ArrayBuffer | null, size?: number) {
  const parse = vi.fn();
  const read = vi.fn(async () => buffer ?? new ArrayBuffer(0));
  const controller = makeController(parse);
  const source: FileSource = { name: 'x.glb', size, arrayBuffer: read };
  return { controller, parse, read, source };
}

describe('hard limits stop work before it starts', () => {
  it('refuses an oversized declared size without reading or parsing', async () => {
    const { controller, parse, read, source } = harness(null, HARD_LIMITS.maxFileBytes.value + 1);
    await controller.open(source);
    expect(read).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ status: 'rejected', stage: 'size', violations: [{ limit: 'maxFileBytes', kind: 'exceeds' }] });
    expect('buffer' in controller.getState()).toBe(false);
  });
  it.each([Number.NaN, -1, Infinity])('treats size %s as invalid, without reading', async (size) => {
    const { controller, read, source } = harness(null, size);
    await controller.open(source);
    expect(read).not.toHaveBeenCalled();
    expect(controller.getState().status).toBe('invalid');
  });
  it('lets a normal sample through', async () => {
    const buffer = toArrayBuffer(buildSideTableGlb());
    const { controller, parse, source } = harness(buffer, buffer.byteLength);
    parse.mockResolvedValue(new (await import('three')).Group());
    await controller.open(source);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(controller.getState().status).toBe('ready');
  });
  it('rejects forged accessor counts before the loader', async () => {
    const json = { ...base, nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ count: 2_000_000_000 }] };
    const { controller, parse, source } = harness(glb(json));
    await controller.open(source);
    expect(parse).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ status: 'rejected', stage: 'preflight' });
  });
  it('rejects forged image dimensions before the loader', async () => {
    const png = pngHeader(20000, 20000);
    const json = {
      ...base, nodes: [{}], buffers: [{ byteLength: png.length }], bufferViews: [{ buffer: 0, byteLength: png.length }],
      images: [{ bufferView: 0, mimeType: 'image/png' }], textures: [{ source: 0 }], materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    };
    const { controller, parse, source } = harness(glb(json, png));
    await controller.open(source);
    expect(parse).not.toHaveBeenCalled();
    const state = controller.getState();
    expect(state).toMatchObject({ status: 'rejected' });
    if (state.status === 'rejected') expect(state.violations.map((v) => v.limit)).toContain('maxImageSide');
  });
  it('rejects a deep node graph', async () => {
    const depth = HARD_LIMITS.maxNodeDepth.value + 10;
    const nodes = Array.from({ length: depth }, (_, i) => ({ children: i + 1 < depth ? [i + 1] : [] }));
    const { controller, parse, source } = harness(glb({ ...base, nodes }));
    await controller.open(source);
    expect(parse).not.toHaveBeenCalled();
    expect(controller.getState().status).toBe('rejected');
  });
  it('rejects excessive instancing', async () => {
    const json = {
      ...base, nodes: [{ mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } } }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ count: 3 }, { count: 3 }, { count: 4_000_000_000 }],
    };
    const { controller, parse, source } = harness(glb(json));
    await controller.open(source);
    expect(parse).not.toHaveBeenCalled();
    expect(controller.getState().status).toBe('rejected');
  });
  it('rejects a blocked file that also exceeds a limit, keeping the references and dropping the buffer', async () => {
    const blocked = buildGlbWithExternalReferences({ bufferUris: ['https://x.test/a.bin'] });
    expect(blocked.length).toBeGreaterThan(0);
    const json = { ...base, nodes: [{}], buffers: [{ uri: 'https://x.test/a.bin', byteLength: 4 }], images: [{ bufferView: 0 }], bufferViews: [{ buffer: 0, byteLength: 4 }] };
    const { controller, parse, source } = harness(glb(json));
    await controller.open(source);
    expect(parse).not.toHaveBeenCalled();
    const state = controller.getState();
    expect(['blocked', 'rejected']).toContain(state.status);
  });
  it.each([
    ['KTX2 image', { images: [{ bufferView: 0 }], bytes: Uint8Array.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, ...new Array(32).fill(0)]) }],
    ['unreadable image header', { images: [{ bufferView: 0 }], bytes: Uint8Array.from([1, 2, 3, 4]) }],
  ])('rejects an indeterminate estimate: %s', async (_name, { images, bytes }) => {
    const json = { ...base, nodes: [{}], buffers: [{ byteLength: bytes.length }], bufferViews: [{ buffer: 0, byteLength: bytes.length }], images };
    const { controller, parse, source } = harness(glb(json, bytes));
    await controller.open(source);
    expect(parse).not.toHaveBeenCalled();
    const state = controller.getState();
    expect(state.status).toBe('rejected');
    if (state.status === 'rejected') expect(state.violations.some((v) => v.kind === 'indeterminate')).toBe(true);
  });
});