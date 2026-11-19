import { parseGlbContainer, type GlbContainer } from './glb';
import type { Violation } from './safety/violation';
import { findExternalReferences, type ExternalReference } from './externalRefs';

export type Analysis =
  | { kind: 'invalid'; errors: string[] }
  /** Refused by a hard safety limit before anything was decoded. */
  | { kind: 'rejected'; violations: Violation[]; errors: string[] }
  | { kind: 'blocked'; container: GlbContainer; references: ExternalReference[] }
  | { kind: 'ok'; container: GlbContainer };

/** Validate the container and inspect dependencies. Pure: performs no loading and no requests. */
export function analyzeGlb(buffer: ArrayBuffer): Analysis {
  const parsed = parseGlbContainer(buffer);
  if (!parsed.ok) return parsed.violations?.length ? { kind: 'rejected', violations: parsed.violations, errors: parsed.errors } : { kind: 'invalid', errors: parsed.errors };
  const references = findExternalReferences(parsed.container.json);
  if (references.length > 0) return { kind: 'blocked', container: parsed.container, references };
  return { kind: 'ok', container: parsed.container };
}
