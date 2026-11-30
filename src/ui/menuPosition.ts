/** Pure placement of a dropdown menu panel inside the viewport (Requirements 1.4, 1.5). No DOM access. */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MenuPlacement {
  /** Viewport x of the panel's left edge (for `position: fixed`). */
  left: number;
  /** Viewport y of the panel's top edge. */
  top: number;
  /** Largest height the panel may take; content scrolls inside when taller. */
  maxHeight: number;
  /** Largest width the panel may take. */
  maxWidth: number;
}

export const MENU_GAP = 6;
/** Below this much free space on the chosen side, the panel uses the whole viewport height instead. */
export const MENU_MIN_USABLE_HEIGHT = 120;

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), Math.max(lo, hi));
}

/**
 * Places a panel under (or, when there is more room, above) `trigger`, right-aligned to it and shifted so the panel
 * lies fully inside `viewport` with `margin` px to spare. A panel taller or wider than the space gets a `maxHeight` or
 * `maxWidth` so it scrolls inside instead of leaving the screen.
 */
export function placeMenu(
  trigger: Rect,
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): MenuPlacement {
  const maxWidth = Math.max(0, viewport.width - 2 * margin);
  const width = Math.min(panel.width, maxWidth);
  const left = clamp(trigger.left + trigger.width - width, margin, viewport.width - margin - width);

  const fullHeight = Math.max(0, viewport.height - 2 * margin);
  const below = viewport.height - (trigger.top + trigger.height + MENU_GAP) - margin;
  const above = trigger.top - MENU_GAP - margin;
  const useBelow = panel.height <= below || (panel.height > above && below >= above);
  const room = clamp(useBelow ? below : above, 0, fullHeight);

  if (room < MENU_MIN_USABLE_HEIGHT && room < panel.height) {
    return { left, top: margin, maxHeight: fullHeight, maxWidth };
  }
  const maxHeight = room;
  const height = Math.min(panel.height, maxHeight);
  const rawTop = useBelow ? trigger.top + trigger.height + MENU_GAP : trigger.top - MENU_GAP - height;
  const top = clamp(rawTop, margin, viewport.height - margin - height);
  return { left, top, maxHeight, maxWidth };
}
