import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebGLRenderer } from 'three';

const calls = vi.hoisted(() => ({ target: vi.fn(), generator: vi.fn(), room: vi.fn(), fromScene: vi.fn() }));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class FakeGenerator {
    fromScene(...args: unknown[]) { return calls.fromScene(...args); }
    dispose() { calls.generator(); }
  }
  return { ...actual, PMREMGenerator: FakeGenerator };
});
vi.mock('three/examples/jsm/environments/RoomEnvironment.js', () => ({
  RoomEnvironment: class { dispose() { calls.room(); } },
}));

import { createPbrEnvironment } from './environment';

// These use fakes for the GPU-bound parts: they verify ownership and call counts, not real GPU memory.
describe('createPbrEnvironment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.fromScene.mockReturnValue({ texture: { name: 'env' }, dispose: calls.target });
  });
  const renderer = {} as WebGLRenderer;

  it('releases the temporary room and generator immediately, and keeps the target until disposed', () => {
    const env = createPbrEnvironment(renderer);
    expect(calls.room).toHaveBeenCalledTimes(1);
    expect(calls.generator).toHaveBeenCalledTimes(1);
    expect(calls.target).not.toHaveBeenCalled();
    expect(env.texture).toEqual({ name: 'env' });
  });

  it('disposes the render target exactly once, however often dispose() is called', () => {
    const env = createPbrEnvironment(renderer);
    env.dispose();
    env.dispose();
    expect(calls.target).toHaveBeenCalledTimes(1);
  });

  it('still releases the room and generator when generation fails', () => {
    calls.fromScene.mockImplementation(() => { throw new Error('GPU lost'); });
    expect(() => createPbrEnvironment(renderer)).toThrow('GPU lost');
    expect(calls.room).toHaveBeenCalledTimes(1);
    expect(calls.generator).toHaveBeenCalledTimes(1);
  });
});