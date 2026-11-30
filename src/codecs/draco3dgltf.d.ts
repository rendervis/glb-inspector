declare module "draco3dgltf" {
  interface DracoModuleOptions {
    locateFile?: (file: string, prefix?: string) => string;
    wasmBinary?: ArrayBuffer | Uint8Array;
  }
  const draco3d: {
    createDecoderModule(options?: DracoModuleOptions): Promise<unknown>;
    createEncoderModule(options?: DracoModuleOptions): Promise<unknown>;
  };
  export default draco3d;
}