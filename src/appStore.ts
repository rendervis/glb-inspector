// The app's single source of truth for what the shell shows (Requirement: one state, everything else derived).
// It holds only small, comparable values: the selection (with the source model its indices came from), the view mode, and a
// revision that the external sources (load controller, analysis, optimize session, editor preview, settings) bump when they change.
// Everything on screen (highlight, object tree mark, selection label, inspector, summary, export button) is DERIVED from this state
// and the sources it points at, in ONE place (main.ts sync), so no view can keep a stale copy of the selection or the shown version.
import { createStore } from 'zustand/vanilla';
import { devtools } from 'zustand/middleware';
import { targetKey } from './analysis/targets';
import type { SourceModel } from './analysis/source';
import type { Target } from './analysis/types';
import type { ViewMode } from './viewport/diagnosticViews';

export interface Selection { target: Target; /** The source model the target's indices belong to. */ source: SourceModel | null }

export interface AppState {
  selection: Selection | null;
  viewMode: ViewMode;
  /** Bumped by every external change the derived views depend on. */
  rev: number;
  /** Why the last selection was dropped or cannot be drawn (shown once, then cleared). */
  notice: string | null;
  select(target: Target | null, source: SourceModel | null): void;
  /** Keeps the selection, now pointing at the same node of another version's source. */
  rebase(source: SourceModel | null): void;
  drop(notice: string | null): void;
  setViewMode(mode: ViewMode): void;
  touch(): void;
  takeNotice(): string | null;
}

const sameTarget = (a: Target | null, b: Target | null) => (a ? targetKey(a) : null) === (b ? targetKey(b) : null);

export function createAppStore() {
  return createStore<AppState>()(devtools((set, get) => ({
    selection: null,
    viewMode: 'material',
    rev: 0,
    notice: null,
    select: (target, source) => {
      const cur = get().selection;
      if (sameTarget(cur?.target ?? null, target) && (!target || cur?.source === source)) return;
      set({ selection: target ? { target, source } : null }, false, 'select');
    },
    rebase: (source) => { const cur = get().selection; if (cur && cur.source !== source) set({ selection: { ...cur, source } }, false, 'rebase'); },
    drop: (notice) => { if (get().selection) set({ selection: null, notice }, false, 'drop'); },
    setViewMode: (viewMode) => { if (get().viewMode !== viewMode) set({ viewMode }, false, 'viewMode'); },
    touch: () => set((s) => ({ rev: s.rev + 1 }), false, 'touch'),
    takeNotice: () => { const n = get().notice; if (n !== null) set({ notice: null }, false, 'notice'); return n; },
  }), { name: 'GLB Inspector', enabled: import.meta.env.DEV }));
}
export type AppStore = ReturnType<typeof createAppStore>;