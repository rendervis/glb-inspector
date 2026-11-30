// Copies the Draco WebAssembly files from node_modules into public/draco so they are served from the app origin.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'draco');
mkdirSync(out, { recursive: true });
for (const f of ['draco_decoder_gltf.wasm', 'draco_encoder.wasm']) copyFileSync(join(root, 'node_modules', 'draco3dgltf', f), join(out, f));
console.log('copy-draco: draco_decoder_gltf.wasm and draco_encoder.wasm copied to public/draco');