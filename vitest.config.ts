import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: {
    // Same stub as vite.config.ts, so tests never load the native sharp package through @gltf-transform/functions.
    alias: { 'ndarray-pixels': resolve(__dirname, 'src/optimize/transform/stubs/ndarray-pixels.ts') },
  },
  // style.css is imported as raw text by layoutCss.test.ts; without this Vitest replaces CSS with an empty string.
  test: {
    include: ['src/**/*.test.ts'],
    css: { include: [/style\.css/] },
    // @gltf-transform packages must be processed by Vite (not left to Node) for the alias above to apply to their imports.
    server: { deps: { inline: [/@gltf-transform\//] } },
  },
});