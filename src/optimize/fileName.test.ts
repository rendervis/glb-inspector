import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { optimizedFileName } from './fileName';

describe('optimizedFileName', () => {
  it('always differs from the original and is a safe .glb name (property)', () => {
    fc.assert(fc.property(fc.string(), (name) => {
      const out = optimizedFileName(name);
      expect(out).not.toBe(name);
      expect(out.endsWith('-optimized.glb')).toBe(true);
      expect(out).not.toMatch(/[\\/<>:"|?*\u0000-\u001f]/);
    }));
  });
  it('known names', () => {
    expect(optimizedFileName('Side Table.glb')).toBe('Side Table-optimized.glb');
    expect(optimizedFileName('C:\\models\\a.GLB')).toBe('a-optimized.glb');
    expect(optimizedFileName('')).toBe('model-optimized.glb');
    expect(optimizedFileName('already-optimized.glb')).toBe('already-optimized-optimized.glb');
    expect(optimizedFileName('chair.gltf')).toBe('chair-optimized.glb');
  });
});