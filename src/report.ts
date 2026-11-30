// Builds the JSON inspection report from what was actually measured and found. Pure and serialisable.
// It never certifies AR compatibility or catalog readiness, and it lists everything that was not checked.
import type { Coverage, Finding, Metrics, ValidatorSummary } from './analysis/types';
import type { Inspection } from './inspection';
import type { ProofStatus } from './optimize/reduce';
import { destinationLabel } from './profiles/destination';
import { destinationResultFor, type ResultLabel, type ShownVersionLabel } from './profiles/verdictResult';
import type { Verdict } from './profiles/evaluate';
import type { VerdictStatus } from './profiles/evaluate';
import type { ProfileId, Rule, RuleKind } from './profiles/types';
import type { Budgets, Destination } from './settings';
import { APP_VERSION } from './version';

export const REPORT_SCHEMA = 'glb-inspector.report';
export const REPORT_SCHEMA_VERSION = 3;

export const REPORT_DISCLAIMER =
  'These are automated checks only. They do not certify that a model looks correct, is AR-compatible, or is ready for any catalog. ' +
  'Review the model visually and against your channel\u2019s own requirements.';

const STATIC_LIMITATIONS = [
  'Container validation checks the GLB header, chunks and JSON; full schema validation is done by the Khronos glTF Validator when it ran.',
  'Draco, meshopt and KTX2/Basis data are not decoded; checks that depend on them are listed as not checked.',
  'Safety limits use conservative estimates from declared sizes (not measurements) and are separate from the Budgets; a worker does not protect main-thread parsing or GPU memory. See docs/SAFETY.md.',
  'Mirrored UVs, UVs outside 0\u20131, open surfaces, back-facing faces and intersecting parts are not treated as errors; they need visual review.',
];

export interface ReportCheck {
  id: string;
  title: string;
  group: string;
  status: 'passed' | 'issues' | 'not-checked';
  /** complete | partial | untested | not-applicable; a not-checked status can still carry partial results. */
  coverage: Coverage;
  reason?: string;
  findingIds: string[];
}

export interface ReportDestination {
  id: ProfileId;
  label: string;
  /** Present when a Custom destination was based on a profile. */
  basedOn?: ProfileId;
  rules: Array<{ ruleId: string; label: string; kind: RuleKind; status: 'pass' | 'fail' | 'unknown'; value: string | null; limit: string | null; source: Rule['source'] }>;
  /** Latest read date among the published sources; null when every rule is a tool recommendation. */
  rulesRead: string | null;
}

/** The destination result as shown on screen: one of three labels, the reasons behind it and the scope note. */
export interface ReportResult {
  label: ResultLabel;
  /** The stable status identifier, kept next to the label. */
  status: VerdictStatus;
  reasons: string[];
  scopeNote: string;
}

/** Builds the report result from the same function the screen uses, so the label and reasons always match. */
export function reportResultFor(v: Verdict, destinationLabelText: string, shown: ShownVersionLabel, validator: ValidatorSummary | null): ReportResult {
  const r = destinationResultFor(v, destinationLabelText, shown, validator);
  return { label: r.label, status: v.status, reasons: r.reasons.map((x) => x.text), scopeNote: r.sourceNote };
}

/** The verified copy, when one exists. */
export interface ReportCopy {
  fileName: string;
  bytes: number;
  originalBytes: number | null;
  verdict: VerdictStatus | null;
  /** Label, reasons and scope note for the copy; absent when the copy was not checked against the destination. */
  result?: ReportResult;
  proof: Array<{ id: string; status: ProofStatus }>;
  /** The "What was done" lines. */
  changes: string[];
}

export interface Report {
  schema: typeof REPORT_SCHEMA;
  schemaVersion: number;
  generatedAt: string;
  tool: { name: string; version: string; khronosValidatorVersion: string | null };
  file: { name: string; sizeBytes: number | null };
  privacy: string;
  analysis: Inspection['analysis'];
  settings: { budgets: Budgets };
  summary: Omit<Inspection['summary'], 'pending'>;
  checks: ReportCheck[];
  findings: Finding[];
  coverage: {
    checked: string[];
    notChecked: Array<{ id: string; title: string; reason: string }>;
    /** Checks that tested only part of what they apply to; their findings are listed, the reason names the rest. */
    partial: Array<{ id: string; title: string; reason: string }>;
    /** Checks that do not apply to this model (for example no textured part). */
    notApplicable: Array<{ id: string; title: string; reason: string }>;
  };
  metrics: Metrics | null;
  validator: ValidatorSummary | null;
  limitations: string[];
  disclaimer: string;
  /** Present when the inspection has a verdict for a destination profile. */
  destination?: ReportDestination;
  verdict?: VerdictStatus;
  /** Label, reasons and scope note for the original, the same as on screen. */
  result?: ReportResult;
  copy?: ReportCopy;
}

export interface ReportInput {
  inspection: Inspection;
  budgets: Budgets;
  /** ISO timestamp; injected so the report builder stays pure. */
  generatedAt: string;
  /** The selected destination; supplies the label and basedOn. */
  destination?: Destination;
  copy?: ReportCopy | null;
}

export function buildReport({ inspection, budgets, generatedAt, destination, copy }: ReportInput): Report {
  // Anything still pending when exported is reported as not checked, never as passed.
  const checks: ReportCheck[] = inspection.checks.map((c) => ({
    id: c.id, title: c.title, group: c.group,
    status: c.status === 'pending' ? 'not-checked' : c.status,
    coverage: c.coverage ?? 'untested',
    ...(c.status === 'pending' ? { reason: 'The analysis had not finished when the report was exported.' } : c.reason ? { reason: c.reason } : {}),
    findingIds: c.findings.map((f) => f.id),
  }));
  const { pending, ...summary } = inspection.summary;
  void pending;
  return {
    schema: REPORT_SCHEMA,
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt,
    tool: { name: 'GLB Inspector', version: APP_VERSION, khronosValidatorVersion: inspection.validator?.version ?? null },
    file: { name: inspection.fileName, sizeBytes: inspection.fileSize },
    privacy: 'All processing happened locally in the browser. The model file was not uploaded.',
    analysis: inspection.analysis,
    settings: { budgets },
    // The same three coverage counts as on screen: untested, partly checked and not applicable are never merged.
    summary: { ...summary, notChecked: checks.filter((c) => c.status === 'not-checked' && c.coverage === 'untested').length },
    checks,
    findings: inspection.checks.flatMap((c) => c.findings),
    coverage: {
      checked: checks.filter((c) => c.coverage === 'complete').map((c) => c.id),
      notChecked: checks.filter((c) => c.status === 'not-checked' && c.coverage === 'untested').map((c) => ({ id: c.id, title: c.title, reason: c.reason ?? 'Not checked.' })),
      partial: checks.filter((c) => c.coverage === 'partial').map((c) => ({ id: c.id, title: c.title, reason: c.reason ?? 'Partly checked.' })),
      notApplicable: checks.filter((c) => c.coverage === 'not-applicable').map((c) => ({ id: c.id, title: c.title, reason: c.reason ?? 'Not applicable.' })),
    },
    metrics: inspection.metrics,
    validator: inspection.validator,
    limitations: [...inspection.limitations, ...STATIC_LIMITATIONS],
    disclaimer: REPORT_DISCLAIMER,
    ...destinationSection(inspection, destination),
    ...(copy ? { copy } : {}),
  };
}

function destinationSection(inspection: Inspection, destination?: Destination): { destination?: ReportDestination; verdict?: VerdictStatus; result?: ReportResult } {
  const v = inspection.verdict;
  if (!v) return {};
  const d: Destination = destination ?? { id: v.profile };
  const basedOn = d.id === 'custom' ? d.basedOn : undefined;
  return {
    destination: {
      id: d.id, label: destinationLabel(d), ...(basedOn ? { basedOn } : {}),
      rules: v.results.map((r) => ({ ruleId: r.ruleId, label: r.label, kind: r.kind, status: r.status, value: r.value, limit: r.limit, source: r.source })),
      rulesRead: v.rulesRead,
    },
    verdict: v.status,
    result: reportResultFor(v, destinationLabel(d), 'Original', inspection.validator),
  };
}

export function reportFileName(modelName: string): string {
  const base = modelName.replace(/\.(glb|gltf)$/i, '').replace(/[^\w.\- ]+/g, '_').trim() || 'model';
  return `${base}.inspection.json`;
}

export function reportHtmlFileName(modelName: string): string {
  return reportFileName(modelName).replace(/\.json$/, '.html');
}

export function serializeReport(report: Report): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}