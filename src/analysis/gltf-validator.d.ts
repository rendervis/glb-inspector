declare module 'gltf-validator' {
  export function validateBytes(data: Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
  export function version(): string;
}