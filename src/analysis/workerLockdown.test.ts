import { describe, expect, it } from 'vitest';
import { lockDownNetwork } from './workerLockdown';

describe('lockDownNetwork', () => {
  it('replaces every network primitive that exists with one that throws, and leaves other members alone', () => {
    const calls: string[] = [];
    const scope: Record<string, unknown> = { fetch: () => calls.push('fetch'), XMLHttpRequest: class {}, WebSocket: class {}, postMessage: () => 'kept' };
    const disabled = lockDownNetwork(scope);
    expect(disabled.sort()).toEqual(['WebSocket', 'XMLHttpRequest', 'fetch']);
    expect(() => (scope.fetch as () => void)()).toThrow(/fetch is disabled/);
    expect(() => (scope.WebSocket as () => void)()).toThrow(/WebSocket is disabled/);
    expect(calls).toEqual([]);
    expect((scope.postMessage as () => string)()).toBe('kept');
  });

  it('cannot be undone by assignment', () => {
    const scope: Record<string, unknown> = { fetch: () => 'real' };
    lockDownNetwork(scope);
    expect(() => { 'use strict'; scope.fetch = () => 'real'; }).toThrow();
    expect(() => (scope.fetch as () => void)()).toThrow();
  });

  it('ignores primitives the scope does not have', () => {
    expect(lockDownNetwork({})).toEqual([]);
  });
});