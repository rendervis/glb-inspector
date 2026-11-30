import draco3d from "draco3dgltf";
/** The .wasm files are copied to public/draco by scripts/copy-draco.mjs and served from the app origin (never a CDN). */
function locateFile(file: string): string {
  return `${import.meta.env.BASE_URL}draco/${file}`;
}
/**
 * `getBytes` (optional) reads a same-origin file. A worker whose own network primitives are disabled passes the one it
 * captured before the lockdown, so the .wasm can still be read from the app origin and nothing else can.
 */
export async function loadDracoDecoder(getBytes?: (url: string) => Promise<ArrayBuffer>): Promise<unknown> {
  if (!getBytes) return draco3d.createDecoderModule({ locateFile });
  const wasmBinary = await getBytes(locateFile("draco_decoder_gltf.wasm"));
  return draco3d.createDecoderModule({ wasmBinary, locateFile });
}
export async function loadDracoEncoder(getBytes?: (url: string) => Promise<ArrayBuffer>): Promise<unknown> {
  if (!getBytes) return draco3d.createEncoderModule({ locateFile });
  const wasmBinary = await getBytes(locateFile("draco_encoder.wasm"));
  return draco3d.createEncoderModule({ wasmBinary, locateFile });
}
