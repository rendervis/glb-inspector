import { targetKey } from '../analysis/targets';
import type { Target } from '../analysis/types';

/** The single current selection (a glTF-source target), shared by the hierarchy, the inspector and the viewport. */
export class SelectionStore {
  private current: Target | null = null;
  private readonly listeners = new Set<(target: Target | null) => void>();

  get(): Target | null {
    return this.current;
  }

  set(target: Target | null): void {
    if ((target ? targetKey(target) : null) === (this.current ? targetKey(this.current) : null)) return;
    this.current = target;
    for (const listener of [...this.listeners]) listener(target);
  }

  subscribe(listener: (target: Target | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** The node a selection points at, when it points at one (nodes and primitives). */
export function selectedNode(target: Target | null): number | null {
  return target && (target.kind === 'node' || target.kind === 'primitive') ? target.node : null;
}