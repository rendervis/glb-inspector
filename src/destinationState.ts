import type { Destination } from './settings';

/** The destination currently chosen in the Budgets dialog. Later features (run planner, verdict) read it from here. */
let current: Destination = { id: 'custom' };
const listeners = new Set<(d: Destination) => void>();

export function currentDestination(): Destination {
  return current;
}

export function setDestination(d: Destination): void {
  current = d;
  for (const listener of listeners) listener(d);
}

/** Returns an unsubscribe function. */
export function subscribeDestination(listener: (d: Destination) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
