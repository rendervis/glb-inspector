import type { Budgets, Destination } from '../settings';
import { profileById } from './data';
import type { Profile, ProfileId } from './types';

/** Choosing a profile sets the destination and its budgets. Custom keeps the current budgets (null). */
export function pickProfile(id: ProfileId): { destination: Destination; budgets: Budgets | null } {
  if (id === 'custom') return { destination: { id: 'custom' }, budgets: null };
  return { destination: { id }, budgets: { ...profileById(id).budgets } };
}

/** Editing a budget turns the destination into Custom, remembering the profile it was based on. */
export function afterBudgetEdit(current: Destination): Destination {
  const basedOn = current.id === 'custom' ? current.basedOn : current.id;
  return basedOn ? { id: 'custom', basedOn } : { id: 'custom' };
}

export function destinationLabel(d: Destination): string {
  if (d.id === 'custom') return d.basedOn ? `Custom (based on ${profileById(d.basedOn).label})` : 'Custom';
  return profileById(d.id).label;
}/** The profile whose settings apply: the picked one, or the one a Custom destination is based on (Custom itself otherwise). */
export function profileOfDestination(d: Destination): Profile {
  return profileById(d.id === 'custom' ? d.basedOn ?? 'custom' : d.id);
}
