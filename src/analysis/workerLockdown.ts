// A <meta> Content-Security-Policy does not apply inside a Web Worker, so the analysis worker removes its own network
// primitives before any analysis code runs (see lockdownWorker.ts, the only caller). Importing THIS module has no side effects.
// The Khronos validator is also given an external-resource function that refuses.
type Scope = Record<string, unknown>;

const BLOCKED = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'WebTransport'];

export function lockDownNetwork(scope: Scope): string[] {
  const disabled: string[] = [];
  for (const name of BLOCKED) {
    if (!(name in scope)) continue;
    const blocked = function blockedNetworkAccess() {
      throw new Error(`${name} is disabled in the analysis worker: GLB Inspector does not use the network for analysis.`);
    };
    try {
      Object.defineProperty(scope, name, { value: blocked, writable: false, configurable: false });
      disabled.push(name);
    } catch {
      /* a non-configurable member cannot be replaced; nothing more to do */
    }
  }
  return disabled;
}

