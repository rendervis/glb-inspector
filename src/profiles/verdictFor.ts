// Builds a verdict from a GLB's bytes and its measurements, and words it. Pure; no DOM.
import { parseGlbContainer } from '../glb';
import type { Measurements } from '../analysis/types';
import type { Budgets } from '../settings';
import { evaluateProfile, type Verdict, type VerdictStatus } from './evaluate';
import { factsOf } from './facts';
import type { Profile } from './types';

/** Evaluates the profile for a GLB. Returns null when the container cannot be parsed. */
export function verdictForBuffer(profile: Profile, bytes: ArrayBuffer | Uint8Array, measurements: Measurements | null, budgets: Budgets, fileBytes?: number, openedBytes?: ArrayBuffer | null): Verdict | null {
  const buffer = bytes instanceof Uint8Array ? (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) : bytes;
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) return null;
  const metrics = measurements?.metrics ?? null;
  // The file as opened (compressed geometry): its extension list is what the extension rules judge.
  const opened = openedBytes && openedBytes !== buffer ? parseGlbContainer(openedBytes) : null;
  return evaluateProfile(profile, { facts: factsOf(parsed.container.json, metrics, opened && opened.ok ? opened.container.json : null), metrics, validator: measurements?.validator ?? null, fileBytes: fileBytes ?? buffer.byteLength, isGlb: true, budgets });
}

export const VERDICT_LABEL: Record<VerdictStatus, string> = {
  'accepted': 'Accepted',
  'accepted-with-warnings': 'Accepted with warnings',
  'not-accepted': 'Not accepted',
  'cannot-tell': 'Cannot tell',
};

export type VerdictTone = 'pass' | 'warning' | 'error' | 'muted';
export const VERDICT_TONE: Record<VerdictStatus, VerdictTone> = { 'accepted': 'pass', 'accepted-with-warnings': 'warning', 'not-accepted': 'error', 'cannot-tell': 'muted' };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "Amazon: Not accepted (2 required rules failed)". `profileLabel` is the profile's display name. */
export function verdictHeadline(v: Verdict, profileLabel: string): string {
  const count = (status: 'fail' | 'unknown') => v.results.filter((r) => r.kind === 'required' && r.status === status).length;
  const label = VERDICT_LABEL[v.status];
  if (v.status === 'not-accepted') return `${profileLabel}: ${label} (${plural(count('fail'), 'required rule')} failed)`;
  if (v.status === 'cannot-tell') return `${profileLabel}: ${label} (${plural(count('unknown'), 'required rule')} could not be checked)`;
  return `${profileLabel}: ${label}`;
}

export { scopeNote } from './verdictResult';
