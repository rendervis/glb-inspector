import { describe, expect, it } from 'vitest';
import { readDracoWasm, type FetchLike } from './sameOriginFetch';

const where = { origin: 'https://app.test', href: 'https://app.test/GLB-Inspector/index.html' };
const base = '/GLB-Inspector/';
function stub() {
  const calls: Array<{ url: string; init: unknown }> = [];
  const fetchLike: FetchLike = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) }; };
  return { calls, fetchLike };
}

describe('readDracoWasm', () => {
  it('reads a same-origin draco .wasm with GET and no credentials', async () => {
    const { calls, fetchLike } = stub();
    const bytes = await readDracoWasm('/GLB-Inspector/draco/draco_encoder.wasm', fetchLike, where, base);
    expect(bytes.byteLength).toBe(4);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://app.test/GLB-Inspector/draco/draco_encoder.wasm');
    expect(calls[0].init).toMatchObject({ method: 'GET', credentials: 'omit' });
  });
  it.each([
    'https://evil.test/GLB-Inspector/draco/draco_encoder.wasm',
    '//evil.test/GLB-Inspector/draco/x.wasm',
    '/GLB-Inspector/assets/app.js',
    '/GLB-Inspector/draco/x.js',
    '/GLB-Inspector/draco/sub/x.wasm',
    '/GLB-Inspector/draco/x.wasm?a=1',
    '/other/draco/x.wasm',
    '/GLB-Inspector/draco/../secret.wasm',
    'https://user:pw@app.test/GLB-Inspector/draco/x.wasm',
    'data:application/wasm;base64,AA==',
  ])('refuses %s without fetching', async (url) => {
    const { calls, fetchLike } = stub();
    await expect(readDracoWasm(url, fetchLike, where, base)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
  it('rejects when no fetch was captured', async () => {
    await expect(readDracoWasm('/GLB-Inspector/draco/x.wasm', null, where, base)).rejects.toThrow();
  });
});
