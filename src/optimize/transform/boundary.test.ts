// The Transform_Module must stay reusable: no DOM, no Inspector imports, only @gltf-transform and its own files.
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob('./*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const moduleFiles = Object.entries(sources).filter(([path]) => !/\.test\.ts$/.test(path) && !/testKit\.ts$/.test(path));

describe('Transform_Module boundary', () => {
  it('finds the module files', () => {
    expect(moduleFiles.map(([p]) => p).sort()).toEqual(['./apply.ts', './glbIO.ts', './index.ts', './scan.ts', './supported.ts', './tangentFrame.ts', './textureIdentity.ts', './types.ts']);
  });
  it('imports only @gltf-transform packages and files in its own folder', () => {
    for (const [path, text] of moduleFiles) {
      const specifiers = [...text.matchAll(/(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const s of specifiers) expect(s.startsWith('@gltf-transform/') || s.startsWith('./'), `${path} imports ${s}`).toBe(true);
    }
  });
  it('uses no DOM or worker globals', () => {
    const banned = /\b(document|window|localStorage|Worker|OffscreenCanvas|HTMLElement|createImageBitmap|self\.|postMessage|fetch\()/;
    for (const [path, text] of moduleFiles) {
      const code = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      expect(banned.test(code), `${path} uses a DOM or worker global`).toBe(false);
    }
  });
});