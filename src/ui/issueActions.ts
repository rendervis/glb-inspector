// Pure mapping from a finding to its card actions and a plain card model. No DOM.
import type { CheckResult, EvidenceValue, Finding, Severity, Target } from '../analysis/types';

export type IssueAction =
  | { kind: 'locate'; target: Target }
  | { kind: 'resize-options' }
  | { kind: 'inspect-normals'; target: Target };

/** Checks whose findings offer "Resize options" (see `texture-budget` in src/inspection.ts). */
export const TEXTURE_BUDGET_CHECKS: ReadonlySet<string> = new Set(['texture-budget']);
/** Checks whose findings offer "Inspect normals" (`winding-consistency` in src/analysis/surfaces.ts). */
export const NORMAL_CHECKS: ReadonlySet<string> = new Set(['winding-consistency']);

export function issueActions(f: Pick<Finding, 'checkId' | 'targets'>): IssueAction[] {
  const actions: IssueAction[] = [];
  const target = f.targets.find((t) => t.kind !== 'file');
  if (target) actions.push({ kind: 'locate', target });
  if (TEXTURE_BUDGET_CHECKS.has(f.checkId)) actions.push({ kind: 'resize-options' });
  if (NORMAL_CHECKS.has(f.checkId) && target) actions.push({ kind: 'inspect-normals', target });
  return actions;
}

const KEY_LABELS: Record<string, string> = { uvSet: 'UV set', mimeType: 'Format', encodedBytes: 'Encoded bytes', estimatedGpuBytes: 'Estimated GPU bytes', headerWidth: 'Header width', headerHeight: 'Header height' };
export const humanKey = (key: string): string => KEY_LABELS[key] ?? key.replace(/([A-Z])/g, (c) => ' ' + c.toLowerCase()).replace(/^./, (c) => c.toUpperCase()).replace(/\./g, ' \u203a ');

export function formatEvidence(value: EvidenceValue): string {
  if (value === null) return '\u2013';
  if (Array.isArray(value)) {
    const shown = (value as Array<string | number>).slice(0, 8).join(', ');
    return value.length > 8 ? `${shown} (+${value.length - 8} more)` : shown || '\u2013';
  }
  if (typeof value === 'number') return Number.isInteger(value) ? value.toLocaleString('en-US') : String(Number(value.toPrecision(6)));
  const text = String(value);
  return text.length > 220 ? `${text.slice(0, 220)}\u2026` : text;
}

export interface CardModel {
  id: string;
  severity: Severity;
  badge: string;
  title: string;
  objects: Array<{ label: string; target: Target; locatable: boolean }>;
  rowLabel: 'Details' | 'Explanation';
  rowText: string;
  actions: IssueAction[];
  evidence: Array<{ key: string; value: string }>;
  recommended: string;
  source: string;
}

/**
 * The card's Object row names what a person recognises: the parts (nodes, primitives) and materials. Image and texture
 * identifiers of the same defect move to Details ("Also affects"), so a card does not show three technical chips for one
 * problem. When a finding points only at images or textures, those are shown.
 */
const PRIMARY: ReadonlySet<Target['kind']> = new Set(['node', 'primitive', 'material', 'file']);
export function primaryTargets(targets: readonly Target[]): Target[] {
  const primary = targets.filter((t) => PRIMARY.has(t.kind));
  return primary.length > 0 ? primary : [...targets];
}
function secondaryTargets(targets: readonly Target[]): Target[] {
  const primary = new Set(primaryTargets(targets));
  return targets.filter((t) => !primary.has(t));
}

const BADGES: Record<Severity, string> = { error: 'Error', warning: 'Warning', review: 'Review', info: 'Info' };

export function buildCardModel(f: Finding, check: CheckResult): CardModel {
  return {
    id: f.id,
    severity: f.severity,
    badge: BADGES[f.severity],
    title: f.title,
    objects: primaryTargets(f.targets).map((target) => ({ label: target.label, target, locatable: target.kind !== 'file' })),
    rowLabel: f.source === 'khronos-validator' ? 'Details' : 'Explanation',
    rowText: f.summary,
    actions: issueActions(f),
    evidence: [
      ...Object.entries(f.evidence).map(([key, value]) => ({ key: humanKey(key), value: formatEvidence(value) })),
      ...(secondaryTargets(f.targets).length > 0 ? [{ key: 'Also affects', value: secondaryTargets(f.targets).map((t) => t.label).join(', ') }] : []),
    ],
    recommended: f.action,
    source: f.source === 'khronos-validator' ? 'Khronos glTF Validator' : `GLB Inspector \u00b7 ${check.title}`,
  };
}
