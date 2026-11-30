import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRDracoMeshCompression } from '@gltf-transform/extensions';
import draco3d from 'draco3dgltf';
import { Group } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildLoungeChairGlb } from '../scripts/fixtures.mjs';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { InspectorController, type FileSource, type InspectorState } from './controller';
import type { DecompressRunner } from './decompress/protocol';
import { buildInspection } from './inspection';
import { DEFAULT_BUDGETS } from './settings';
import { parsedOf } from './testUtils';
import { AbortedError } from './safety/abortable';

let plainBytes: ArrayBuffer;
let compressedBytes: ArrayBuffer;

beforeAll(async () => {
  const locateFile = (f: string) => new URL(`../node_modules/draco3dgltf/${f}`, import.meta.url).href;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'draco3d.encoder': await draco3d.createEncoderModule({ locateFile }),
    'draco3d.decoder': await draco3d.createDecoderModule({ locateFile }),
  });
  const plain = new Uint8Array(buildLoungeChairGlb());
  plainBytes = toArrayBuffer(plain);
  const doc = await io.readBinary(plain.slice());
  doc.createExtension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions({ method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER });
  compressedBytes = toArrayBuffer(await io.writeBinary(doc));
}, 60000);

const source = (name: string, data: ArrayBuffer): FileSource => ({ name, size: data.byteLength, arrayBuffer: () => Promise.resolve(data) });
const make = (decompress?: DecompressRunner) => {
  const parse = vi.fn(async (_buffer: ArrayBuffer) => parsedOf(new Group()));
  return { parse, controller: new InspectorController(parse, decompress ? { decompress } : {}) };
};
const ready = (state: InspectorState) => {
  if (state.status !== 'ready') throw new Error(`expected ready, got ${state.status}`);
  return state;
};

describe('controller with compressed geometry', () => {
  it('uses the plain bytes for the parse and the state, and keeps the original size and bytes', async () => {
    const decompress = vi.fn<DecompressRunner>(async () => ({ ok: true, bytes: plainBytes.slice(0), codec: 'draco' }));
    const { controller, parse } = make(decompress);
    await controller.open(source('chair.glb', compressedBytes));
    const state = ready(controller.getState());
    expect(decompress).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0]![0].byteLength).toBe(plainBytes.byteLength);
    expect(state.buffer.byteLength).toBe(plainBytes.byteLength);
    expect(state.fileSize).toBe(compressedBytes.byteLength);
    expect(state.originalBuffer).toBe(compressedBytes);
    expect(state.compression).toBe('draco');
    expect(compressedBytes.byteLength).not.toBe(plainBytes.byteLength);
    const inspection = buildInspection({ state, analysis: { status: 'idle' }, budgets: DEFAULT_BUDGETS, source: null })!;
    expect(inspection.fileSize).toBe(compressedBytes.byteLength);
    const note = inspection.checks.find((c) => c.id === 'geometry-compression')!;
    expect(note.findings[0]!.severity).toBe('info');
    expect(note.findings[0]!.summary).toBe('Geometry is stored compressed (Draco); it was decoded here for inspection.');
    controller.dispose();
  });

  it('shows a decode failure as an error with the reason, without a preview', async () => {
    const { controller, parse } = make(async () => ({ ok: false, message: 'bad stream' }));
    await controller.open(source('chair.glb', compressedBytes));
    const state = controller.getState();
    expect(state.status).toBe('error');
    if (state.status !== 'error') return;
    expect(state.message).toBe('The compressed geometry could not be decoded: bad stream');
    expect(state.fileSize).toBe(compressedBytes.byteLength);
    expect(state.buffer).toBe(compressedBytes);
    expect(parse).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('shows an error when no decoder is available', async () => {
    const { controller, parse } = make();
    await controller.open(source('chair.glb', compressedBytes));
    expect(controller.getState().status).toBe('error');
    expect(parse).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('refuses a decoded file that is not a GLB', async () => {
    const { controller, parse } = make(async () => ({ ok: true, bytes: new ArrayBuffer(64), codec: 'draco' }));
    await controller.open(source('chair.glb', compressedBytes));
    expect(controller.getState().status).toBe('error');
    expect(parse).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('does not start a decode for an uncompressed file and keeps the unchanged path', async () => {
    const decompress = vi.fn<DecompressRunner>(async () => ({ ok: false, message: 'must not run' }));
    const { controller, parse } = make(decompress);
    await controller.open(source('chair.glb', plainBytes));
    const state = ready(controller.getState());
    expect(decompress).not.toHaveBeenCalled();
    expect(parse.mock.calls[0]![0]).toBe(plainBytes);
    expect(state.buffer).toBe(plainBytes);
    expect(state.originalBuffer).toBeUndefined();
    expect(state.compression).toBeUndefined();
    const inspection = buildInspection({ state, analysis: { status: 'idle' }, budgets: DEFAULT_BUDGETS, source: null })!;
    expect(inspection.checks.some((c) => c.id === 'geometry-compression')).toBe(false);
    controller.dispose();
  });

  it('cancels a running decode when another file is opened', async () => {
    let seen: AbortSignal | undefined;
    const decompress: DecompressRunner = (_bytes, { signal }) => new Promise((_resolve, reject) => {
      seen = signal;
      signal.addEventListener('abort', () => reject(new AbortedError()));
    });
    const { controller } = make(decompress);
    const first = controller.open(source('a.glb', compressedBytes));
    await new Promise((r) => setTimeout(r, 20));
    const second = controller.open(source('b.glb', plainBytes));
    await Promise.all([first, second]);
    expect(seen?.aborted).toBe(true);
    expect(ready(controller.getState()).fileName).toBe('b.glb');
    controller.dispose();
  });
});
