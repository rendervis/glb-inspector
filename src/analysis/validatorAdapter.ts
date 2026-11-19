// The only module that calls the Khronos glTF Validator. External resource loading is disabled: the validator can only
// ask for resources through externalResourceFunction, and this one records the request and refuses it.
import * as validatorModule from 'gltf-validator';
import type { ValidatorReport, ValidatorRun } from './validatorReport';

type ValidatorApi = {
  validateBytes(data: Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
  version?: () => string;
};

// Bundlers use module.mjs (named exports); Node loads the CommonJS entry, which arrives as `default`.
const namespace = validatorModule as unknown as ValidatorApi & { default?: ValidatorApi };
const api: ValidatorApi = typeof namespace.validateBytes === 'function' ? namespace : namespace.default!;

export async function runKhronosValidator(bytes: Uint8Array): Promise<ValidatorRun> {
  const externalRequests: string[] = [];
  const report = (await api.validateBytes(bytes, {
    uri: 'model.glb', // a label for the report; no path is exposed
    writeTimestamp: false,
    maxIssues: 500,
    externalResourceFunction: (uri: string) => {
      externalRequests.push(uri);
      return Promise.reject(new Error('External resource loading is disabled in GLB Inspector.'));
    },
  })) as ValidatorReport;
  return { report, externalRequests, validatorVersion: api.version?.() };
}