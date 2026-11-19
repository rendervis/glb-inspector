// Searchable object hierarchy built from the glTF source nodes (names as authored, never generated Three.js names).
import type { SourceModel } from '../analysis/source';
import { nodeLabel } from '../analysis/targets';
import { clear, el } from './dom';

export interface HierarchyRow {
  node: number;
  label: string;
  depth: number;
  childCount: number;
  hasMesh: boolean;
  /** Descendants that carry a mesh (shown as the count badge). */
  descendantCount: number;
}

export function buildRows(model: SourceModel): HierarchyRow[] {
  const rows: HierarchyRow[] = [];
  const seen = new Set<number>();
  const count = (node: number, visiting: Set<number>): number => {
    if (visiting.has(node)) return 0;
    visiting.add(node);
    return model.nodes[node]!.children.reduce((sum, child) => sum + 1 + count(child, visiting), 0);
  };
  const walk = (node: number, depth: number) => {
    if (seen.has(node)) return;
    seen.add(node);
    const n = model.nodes[node]!;
    rows.push({ node, label: n.name ?? nodeLabel(model, node), depth, childCount: n.children.length, hasMesh: n.mesh !== null, descendantCount: count(node, new Set()) });
    for (const child of n.children) walk(child, depth + 1);
  };
  for (const root of model.roots) walk(root, 0);
  return rows;
}

/** Which rows are visible for a search text: matches plus their ancestors. Empty text shows everything that is expanded. */
export function visibleRows(rows: HierarchyRow[], filter: string, collapsed: Set<number>): HierarchyRow[] {
  const text = filter.trim().toLowerCase();
  if (text === '') {
    const out: HierarchyRow[] = [];
    let hideBelow: number | null = null;
    for (const row of rows) {
      if (hideBelow !== null && row.depth > hideBelow) continue;
      hideBelow = null;
      out.push(row);
      if (collapsed.has(row.node)) hideBelow = row.depth;
    }
    return out;
  }
  const keep = new Set<number>();
  const ancestors: HierarchyRow[] = [];
  for (const row of rows) {
    while (ancestors.length > 0 && ancestors[ancestors.length - 1]!.depth >= row.depth) ancestors.pop();
    if (row.label.toLowerCase().includes(text)) {
      keep.add(row.node);
      for (const a of ancestors) keep.add(a.node);
    }
    ancestors.push(row);
  }
  return rows.filter((r) => keep.has(r.node));
}

export class Hierarchy {
  private rows: HierarchyRow[] = [];
  private filter = '';
  private collapsed = new Set<number>();
  private selected: number | null = null;
  private focused: number | null = null;
  private readonly tree: HTMLElement;
  private readonly countEl: HTMLElement;
  private readonly onSelect: (node: number) => void;

  constructor(tree: HTMLElement, countEl: HTMLElement, onSelect: (node: number) => void) {
    this.tree = tree;
    this.countEl = countEl;
    this.onSelect = onSelect;
    tree.addEventListener('keydown', (event) => this.onKey(event));
    // Keyboard users arrive by Tab, without a click: whatever row receives focus becomes the current row.
    tree.addEventListener('focusin', (event) => { const node = this.rowNodeOf(event.target); if (node !== null) this.focused = node; });
  }

  private rowNodeOf(target: EventTarget | null): number | null {
    const item = target instanceof Element ? target.closest<HTMLElement>('[data-node]') : null;
    if (!item || !this.tree.contains(item)) return null;
    const node = Number(item.dataset.node);
    return Number.isInteger(node) ? node : null;
  }

  setModel(model: SourceModel | null): void {
    this.rows = model ? buildRows(model) : [];
    this.collapsed = new Set(this.rows.filter((r) => r.depth >= 2 && r.childCount > 0).map((r) => r.node));
    this.selected = null;
    this.focused = null;
    this.render();
  }

  setFilter(text: string): void {
    this.filter = text;
    this.render();
  }

  setSelected(node: number | null): void {
    this.selected = node;
    if (node !== null) {
      // reveal the selected node by expanding its ancestors
      const index = this.rows.findIndex((r) => r.node === node);
      for (let i = index - 1, depth = this.rows[index]?.depth ?? 0; i >= 0; i--) {
        if (this.rows[i]!.depth < depth) { this.collapsed.delete(this.rows[i]!.node); depth = this.rows[i]!.depth; }
      }
      this.focused = node;
    }
    this.render();
    this.tree.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }

  private render(): void {
    clear(this.tree);
    this.countEl.textContent = this.rows.length === 0 ? '' : `${this.rows.length} object${this.rows.length === 1 ? '' : 's'}`;
    if (this.rows.length === 0) {
      this.tree.append(el('p', { class: 'empty' }, 'Open a GLB file to see its objects.'));
      return;
    }
    const visible = visibleRows(this.rows, this.filter, this.collapsed);
    if (visible.length === 0) {
      this.tree.append(el('p', { class: 'empty' }, `No objects match \u201c${this.filter.trim()}\u201d.`));
      return;
    }
    const focusable = visible.some((r) => r.node === this.focused) ? this.focused : (visible.find((r) => r.node === this.selected)?.node ?? visible[0]!.node);
    const searching = this.filter.trim() !== '';
    for (const row of visible) {
      const expandable = row.childCount > 0;
      const expanded = expandable && (searching || !this.collapsed.has(row.node));
      const item = el('div', {
        class: `tree-item${row.node === this.selected ? ' tree-item--selected' : ''}`, role: 'treeitem', 'aria-level': row.depth + 1,
        'aria-selected': row.node === this.selected ? 'true' : 'false', 'aria-expanded': expandable ? String(expanded) : undefined,
        tabindex: row.node === focusable ? 0 : -1, 'data-node': row.node, style: `padding-left:${0.5 + row.depth * 1.1}rem`,
      });
      const toggle = expandable
        ? el('button', { type: 'button', class: `tree-toggle${expanded ? ' tree-toggle--open' : ''}`, tabindex: -1, 'aria-label': `${expanded ? 'Collapse' : 'Expand'} ${row.label}` })
        : el('span', { class: 'tree-toggle tree-toggle--leaf', 'aria-hidden': 'true' });
      toggle.addEventListener('click', (event) => { event.stopPropagation(); this.toggle(row.node); });
      item.append(toggle, el('span', { class: row.hasMesh ? 'node-icon node-icon--mesh' : 'node-icon', 'aria-hidden': 'true' }), el('span', { class: 'tree-label' }, row.label));
      if (row.descendantCount > 0) item.append(el('span', { class: 'count', title: `${row.descendantCount} nested object${row.descendantCount === 1 ? '' : 's'}` }, String(row.descendantCount)));
      item.addEventListener('click', () => { this.focused = row.node; this.onSelect(row.node); });
      this.tree.append(item);
    }
  }

  private toggle(node: number): void {
    if (this.collapsed.has(node)) this.collapsed.delete(node);
    else this.collapsed.add(node);
    this.focused = node;
    this.render();
    this.focusItem(node);
  }

  private focusItem(node: number): void {
    this.tree.querySelector<HTMLElement>(`[data-node="${node}"]`)?.focus();
  }

  private onKey(event: KeyboardEvent): void {
    const visible = visibleRows(this.rows, this.filter, this.collapsed);
    if (visible.length === 0) return;
    // The row that has focus is the current row (also when focus arrived without focusin, e.g. programmatically); if
    // none is known, the first visible row.
    const fromEvent = this.rowNodeOf(event.target);
    if (fromEvent !== null) this.focused = fromEvent;
    let current = visible.findIndex((r) => r.node === this.focused);
    if (current < 0) { current = 0; this.focused = visible[0]!.node; }
    const row = visible[current]!;
    const move = (index: number) => {
      const target = visible[Math.max(0, Math.min(visible.length - 1, index))]!;
      this.focused = target.node;
      this.render();
      this.focusItem(target.node);
    };
    switch (event.key) {
      case 'ArrowDown': move(current + 1); break;
      case 'ArrowUp': move(current - 1); break;
      case 'Home': move(0); break;
      case 'End': move(visible.length - 1); break;
      case 'ArrowRight':
        if (row.childCount > 0 && this.collapsed.has(row.node)) this.toggle(row.node);
        else if (row.childCount > 0) move(current + 1);
        break;
      case 'ArrowLeft':
        if (row.childCount > 0 && !this.collapsed.has(row.node) && this.filter.trim() === '') this.toggle(row.node);
        else { const parent = [...visible.slice(0, current)].reverse().find((r) => r.depth < row.depth); if (parent) move(visible.indexOf(parent)); }
        break;
      case 'Enter':
      case ' ': this.onSelect(row.node); break;
      default: return;
    }
    event.preventDefault();
  }
}