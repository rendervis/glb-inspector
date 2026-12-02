import { describe, expect, it, vi } from 'vitest';
import { createAppStore } from './appStore';
import { SelectionStore } from './ui/selection';

const node = (n: number) => ({ kind: 'node' as const, node: n, label: `Node ${n}` });
const A = { id: 'a' } as never, B = { id: 'b' } as never;

describe('app store: one selection, derived views', () => {
  it('SelectionStore is a view of the store: one value, one notification per change', () => {
    const store = createAppStore();
    const sel = new SelectionStore(store);
    const seen = vi.fn();
    sel.subscribe(seen);
    store.getState().select(node(3), A);
    expect(sel.get()).toEqual(node(3));
    sel.set(node(3)); // same target: no notification
    store.getState().rebase(B); // same target in another version: kept, no selection-change notification
    expect(store.getState().selection?.source).toBe(B);
    expect(seen).toHaveBeenCalledTimes(1);
    store.getState().drop('gone');
    expect(sel.get()).toBeNull();
    expect(store.getState().takeNotice()).toBe('gone');
    expect(store.getState().notice).toBeNull();
    expect(seen).toHaveBeenCalledTimes(2);
  });
  it('touch bumps the revision so the one subscriber re-derives the screen', () => {
    const store = createAppStore();
    const sub = vi.fn();
    store.subscribe(sub);
    store.getState().touch();
    store.getState().setViewMode('uv');
    store.getState().setViewMode('uv');
    expect(sub).toHaveBeenCalledTimes(2);
  });
});