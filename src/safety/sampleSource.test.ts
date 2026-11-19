import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { readCapped, sampleSource } from './sampleSource';
import { LimitExceededError } from './violation';

function streamOf(chunks: number[], onPull?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      if (i >= chunks.length) { controller.close(); return; }
      controller.enqueue(new Uint8Array(chunks[i++]!));
    },
  });
}

describe('readCapped', () => {
  it('returns exactly the bytes when under the cap and refuses over it (property)', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 50 }), { maxLength: 20 }), fc.integer({ min: 0, max: 400 }), async (chunks, cap) => {
      const total = chunks.reduce((a, b) => a + b, 0);
      const response = new Response(streamOf(chunks));
      if (total <= cap) expect((await readCapped(response, cap)).byteLength).toBe(total);
      else await expect(readCapped(response, cap)).rejects.toBeInstanceOf(LimitExceededError);
    }));
  });
  it('refuses a large Content-Length without reading the body', async () => {
    let pulls = 0;
    const response = new Response(streamOf([1, 1], () => pulls++), { headers: { 'content-length': '999999999999' } });
    await expect(readCapped(response, 1000)).rejects.toBeInstanceOf(LimitExceededError);
    expect(pulls).toBeLessThanOrEqual(1); // the stream was cancelled, never consumed
  });
  it('stops a body that exceeds the cap despite a missing or false Content-Length', async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(c) { pulls++; c.enqueue(new Uint8Array(100)); } });
    await expect(readCapped(new Response(endless, { headers: { 'content-length': '5' } }), 1000)).rejects.toBeInstanceOf(LimitExceededError);
    expect(pulls).toBeLessThan(20);
  });
});

describe('sampleSource', () => {
  it('turns HTTP errors into an error and passes the abort signal on', async () => {
    let seen: AbortSignal | undefined;
    const source = sampleSource('a.glb', '/samples/a.glb', async (_u, init) => { seen = init?.signal; return new Response('no', { status: 404 }); });
    const controller = new AbortController();
    await expect(source.arrayBuffer(controller.signal)).rejects.toThrow('HTTP 404');
    expect(seen).toBe(controller.signal);
  });
});