import { targetKey } from '../analysis/targets';
import type { Target } from '../analysis/types';
import type { AppStore } from '../appStore';

/**
 * The current selection (a glTF-source target), shared by the hierarchy, the inspector and the viewport. With an app store it is a
 * view of the store's selection (one source of truth); without one (tests) it keeps its own value.
 */
export class SelectionStore {
  private current: Target | null = null;
  private readonly listeners = new Set<(target: Target | null) => void>();

  constructor(private readonly store?: AppStore) {
    store?.subscribe((s, prev) => {
      const now = s.selection?.target ?? null, before = prev.selection?.target ?? null;
      if ((now ? targetKey(now) : null) !== (before ? targetKey(before) : null)) for (const l of [...this.listeners]) l(now);
    });
  }

  get(): Target | null {
    return this.store ? this.store.getState().selection?.target ?? null : this.current;
  }

  set(target: Target | null): void {
    if (this.store) { const s = this.store.getState(); s.select(target, s.selection?.source ?? null); return; }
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