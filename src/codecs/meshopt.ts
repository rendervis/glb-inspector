import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";

/** Loads the meshoptimizer WebAssembly modules (embedded as base64 in the package, no extra file). Call from a worker; nothing runs at import time. */
export async function loadMeshopt(): Promise<{
  MeshoptEncoder: typeof MeshoptEncoder;
  MeshoptDecoder: typeof MeshoptDecoder;
  MeshoptSimplifier: typeof MeshoptSimplifier;
}> {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
  return { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier };
}