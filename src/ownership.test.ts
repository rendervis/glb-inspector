// Only the controller may permanently release a model. Everything else shows and hides.
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob('./**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('single owner of disposal', () => {
  it('only controller.ts calls disposeObject3D (other files may define or test it)', () => {
    const callers = Object.entries(sources)
      .filter(([path]) => !/\.test\.ts$/.test(path) && !path.endsWith('/dispose.ts') && !path.endsWith('/testUtils.ts'))
      .filter(([, text]) => /\bdisposeObject3D\s*\(/.test(text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')))
      .map(([path]) => path);
    expect(callers).toEqual(['./controller.ts']);
  });
  it('no viewer or UI code imports disposeObject3D', () => {
    const importers = Object.entries(sources).filter(([path]) => !/\.test\.ts$/.test(path)).filter(([, text]) => /import\s*\{[^}]*\bdisposeObject3D\b[^}]*\}\s*from/.test(text)).map(([p]) => p);
    expect(importers).toEqual(['./controller.ts']);
  });
});