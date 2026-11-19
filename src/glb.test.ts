import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildSideTableGlb, packGlb, toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { CHUNK_BIN, parseGlbContainer } from './glb';

const validBuffer = () => toArrayBuffer(buildSideTableGlb());

function mutate(edit: (view: DataView, buffer: ArrayBuffer) => void): ArrayBuffer {
  const buffer = validBuffer();
  edit(new DataView(buffer), buffer);
  return buffer;
}

function errorOf(buffer: ArrayBuffer): string {
  const result = parseGlbContainer(buffer);
  if (result.ok) throw new Error('expected the GLB to be rejected');
  return result.errors.join(' | ');
}

describe('parseGlbContainer', () => {
  it('accepts a valid GLB with JSON and BIN chunks', () => {
    const result = parseGlbContainer(validBuffer());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.container.chunks).toHaveLength(2);
    expect(result.container.binChunk?.type).toBe(CHUNK_BIN);
    expect((result.container.json.asset as { version: string }).version).toBe('2.0');
  });

  it('accepts a GLB that has no BIN chunk', () => {
    const buffer = toArrayBuffer(packGlb({ asset: { version: '2.0' } }, null));
    const result = parseGlbContainer(buffer);
    expect(result.ok && result.container.binChunk).toBe(null);
  });

  it('rejects files shorter than the 12-byte header', () => {
    expect(errorOf(new ArrayBuffer(5))).toMatch(/at least a 12-byte header/);
    expect(errorOf(new ArrayBuffer(0))).toMatch(/0 byte/);
  });

  it('rejects wrong magic bytes', () => {
    expect(errorOf(mutate((v) => v.setUint32(0, 0x12345678, true)))).toMatch(/magic/);
  });

  it('rejects other container versions', () => {
    expect(errorOf(mutate((v) => v.setUint32(4, 1, true)))).toMatch(/version 1/);
  });

  it('rejects a truncated file (declared length larger than the file)', () => {
    const truncated = validBuffer().slice(0, validBuffer().byteLength - 8);
    expect(errorOf(truncated)).toMatch(/truncated/);
  });

  it('rejects trailing data (declared length smaller than the file)', () => {
    const original = new Uint8Array(validBuffer());
    const longer = new Uint8Array(original.length + 4);
    longer.set(original);
    expect(errorOf(longer.buffer)).toMatch(/unexpected data after/);
  });

  it('rejects a declared length that is not 4-byte aligned', () => {
    const original = new Uint8Array(validBuffer());
    const odd = new Uint8Array(original.length + 1);
    odd.set(original);
    new DataView(odd.buffer).setUint32(8, odd.length, true);
    expect(errorOf(odd.buffer)).toMatch(/multiple of 4/);
  });

  it('rejects a chunk length that is not 4-byte aligned', () => {
    expect(errorOf(mutate((v) => v.setUint32(12, v.getUint32(12, true) - 1, true)))).toMatch(/not a multiple of 4/);
  });

  it('rejects a chunk that extends past the end of the file', () => {
    expect(errorOf(mutate((v) => v.setUint32(12, 0x10000000, true)))).toMatch(/only \d+ remain/);
  });

  it('rejects an oversized BIN chunk', () => {
    const buffer = mutate((v) => {
      const binHeader = 20 + v.getUint32(12, true);
      v.setUint32(binHeader, v.getUint32(binHeader, true) + 4, true);
    });
    expect(errorOf(buffer)).toMatch(/BIN/);
  });

  it('rejects an incomplete trailing chunk header', () => {
    const buffer = new ArrayBuffer(16);
    const view = new DataView(buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, 16, true);
    expect(errorOf(buffer)).toMatch(/Incomplete chunk header/);
  });

  it('rejects a GLB whose first chunk is not JSON', () => {
    expect(errorOf(mutate((v) => v.setUint32(16, CHUNK_BIN, true)))).toMatch(/must be the JSON chunk/);
  });

  it('rejects invalid UTF-8 and invalid JSON text', () => {
    expect(errorOf(mutate((v) => v.setUint8(20, 0xff)))).toMatch(/UTF-8/);
    expect(errorOf(mutate((v) => v.setUint8(20, 'x'.charCodeAt(0))))).toMatch(/not valid JSON/);
  });

  it('rejects JSON that is not an object or lacks a 2.x asset version', () => {
    expect(errorOf(toArrayBuffer(packGlb([1, 2], null)))).toMatch(/JSON object/);
    expect(errorOf(toArrayBuffer(packGlb({}, null)))).toMatch(/asset\.version/);
    expect(errorOf(toArrayBuffer(packGlb({ asset: { version: '1.0' } }, null)))).toMatch(/2\.x is required/);
  });

  it('never throws on arbitrary bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
        const result = parseGlbContainer(bytes.slice().buffer);
        expect(result.ok).toBe(false);
      }),
    );
  });

  it('never throws when bytes of a valid GLB are corrupted', () => {
    const original = new Uint8Array(validBuffer());
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(original.length - 1), fc.nat(255)), { maxLength: 6 }), (edits) => {
        const copy = original.slice();
        for (const [index, value] of edits) copy[index] = value;
        expect(() => parseGlbContainer(copy.buffer)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});
