// Maps a Khronos glTF Validator report onto our findings. Pure: the validator itself runs elsewhere (a worker).
import type { SourceModel } from './source';
import { imageTarget, materialTarget, nodeTarget, primitiveTargets, textureTarget } from './targets';
import type { Finding, Outcome, Severity, Target, ValidatorSummary } from './types';

export interface ValidatorMessage {
  code: string;
  message: string;
  severity: number;
  pointer?: string;
}

export interface ValidatorReport {
  info?: Record<string, unknown> & { version?: string };
  issues: {
    numErrors: number;
    numWarnings: number;
    numInfos: number;
    numHints: number;
    messages?: ValidatorMessage[];
    truncated?: boolean;
  };
}

export interface ValidatorRun {
  report: ValidatorReport;
  /** URIs the validator asked for. Every one was refused; none was fetched. */
  externalRequests: string[];
  validatorVersion?: string;
}

const ACTIONS: Record<string, string> = {
  IMAGE_NPOT_DIMENSIONS: 'Resize the texture to power-of-two dimensions (for example 1024 or 2048) so mipmapping and wrapping behave reliably.',
  ACCESSOR_INDEX_TRIANGLE_DEGENERATE: 'Remove zero-area triangles in the modelling tool and re-export.',
  UNSUPPORTED_EXTENSION: 'Confirm that the viewers you publish to support this extension, or re-export without it.',
  ACCESSOR_INVALID_FLOAT: 'Fix the corrupt vertex or animation data (NaN or Infinity) in the source model and re-export.',
  NODE_EMPTY: 'Delete empty nodes you do not need, or ignore this hint if they are intentional pivots.',
  UNUSED_OBJECT: 'Remove data that nothing references to reduce file size.',
};

function severityOf(level: number): Severity {
  return level === 0 ? 'error' : level === 1 ? 'warning' : 'info';
}

export function targetsForPointer(pointer: string | undefined, model: SourceModel): Target[] {
  if (!pointer) return [];
  const [kind, rawIndex, third, rawSub] = pointer.split('/').filter(Boolean);
  const idx = Number(rawIndex);
  if (!Number.isInteger(idx) || idx < 0) return [];
  switch (kind) {
    case 'nodes': return idx < model.nodes.length ? [nodeTarget(model, idx)] : [];
    case 'meshes': {
      if (third === 'primitives' && Number.isInteger(Number(rawSub))) return primitiveTargets(model, idx, Number(rawSub), 4);
      return (model.nodesByMesh.get(idx) ?? []).slice(0, 4).map((n) => nodeTarget(model, n));
    }
    case 'materials': return idx < model.materials.length ? [materialTarget(model, idx)] : [];
    case 'textures': return idx < model.textures.length ? [textureTarget(model, idx)] : [];
    case 'images': return idx < model.images.length ? [imageTarget(model, idx)] : [];
    case 'accessors': {
      const out: Target[] = [];
      for (const mesh of model.meshes) {
        for (const p of mesh.primitives) {
          if (p.indices === idx || Object.values(p.attributes).includes(idx)) out.push(...primitiveTargets(model, mesh.index, p.index, 2));
        }
      }
      return out.slice(0, 4);
    }
    default: return [];
  }
}

export function mapValidatorReport(run: ValidatorRun, model: SourceModel): { outcome: Outcome; summary: ValidatorSummary } {
  const issues = run.report.issues;
  const summary: ValidatorSummary = {
    version: run.validatorVersion ?? (typeof run.report.info?.version === 'string' ? run.report.info.version : null),
    numErrors: issues.numErrors,
    numWarnings: issues.numWarnings,
    numInfos: issues.numInfos,
    numHints: issues.numHints,
    truncated: issues.truncated === true,
    externalResourceRequestsRefused: run.externalRequests.length,
    duplicatesSuppressed: [],
    info: { ...(run.report.info ?? {}) },
    errorOccurrences: (issues.messages ?? []).filter((m) => m.severity === 0).map((m) => m.code + "@" + normalizePointer(m.pointer, model.json)).sort(),
  };

  const groups = new Map<string, ValidatorMessage[]>();
  for (const m of issues.messages ?? []) groups.set(m.code, [...(groups.get(m.code) ?? []), m]);
  const findings: Finding[] = [];
  for (const [code, messages] of groups) {
    const worst = Math.min(...messages.map((m) => m.severity));
    const targets: Target[] = [];
    for (const m of messages) for (const t of targetsForPointer(m.pointer, model)) if (targets.length < 8 && !targets.some((x) => JSON.stringify(x) === JSON.stringify(t))) targets.push(t);
    findings.push({
      id: `khronos-validator:${code}`,
      checkId: 'khronos-validator',
      severity: severityOf(worst),
      title: `Khronos validator: ${code}`,
      summary: messages.length === 1 ? messages[0]!.message : `${messages[0]!.message} (${messages.length} occurrences)`,
      evidence: { code, occurrences: messages.length, firstMessage: messages[0]!.message, pointers: messages.map((m) => m.pointer ?? '').filter(Boolean).slice(0, 10) },
      targets,
      action: ACTIONS[code] ?? `Fix the problem at the reported location in the source model. See the glTF Validator issue reference for ${code}.`,
      source: 'khronos-validator',
    });
  }
  const order: Record<Severity, number> = { error: 0, warning: 1, review: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.id.localeCompare(b.id));
  const untested = summary.truncated ? 'The validator output was truncated, so some issues are not listed.' : undefined;
  return { outcome: { ran: true, findings, ...(untested ? { untested } : {}) }, summary };
}

const NAMED = new Set(['nodes', 'meshes', 'materials', 'textures', 'images', 'samplers', 'animations', 'skins', 'cameras', 'scenes']);
type PJson = Record<string, unknown>;
const pRecord = (v: unknown): v is PJson => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A location that survives re-indexing: `/meshes/3/...` becomes `/meshes[Seat]/...` when that mesh has a unique name, and
 * an accessor or image is described by its first user (`/meshes[Seat]/primitives/0/attributes/POSITION`). Anything that
 * cannot be named keeps its index, which can only make an unchanged error look new (the safe direction).
 */
export function normalizePointer(pointer: string | undefined, json: PJson): string {
  if (!pointer) return '(file)';
  const parts = pointer.split('/').filter((p) => p !== '');
  const out: string[] = [];
  const nameOf = (collection: string, i: number): string | null => {
    const list = Array.isArray(json[collection]) ? (json[collection] as unknown[]) : [];
    const item = list[i];
    const name = pRecord(item) && typeof item.name === 'string' && item.name ? item.name : null;
    if (!name) return null;
    return list.filter((x) => pRecord(x) && x.name === name).length === 1 ? name : null;
  };
  if ((parts[0] === 'accessors' || parts[0] === 'images') && parts[1] !== undefined) {
    const user = firstUser(json, parts[0], Number(parts[1]));
    if (user) return [normalizePointer(user, json), ...parts.slice(2)].join('/');
  }
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    const next = parts[i + 1];
    if (i === 0 && NAMED.has(seg) && next !== undefined && /^\d+$/.test(next)) {
      const name = nameOf(seg, Number(next));
      out.push(name ? `${seg}[${name}]` : `${seg}/${next}`);
      i++;
    } else out.push(seg);
  }
  return `/${out.join('/')}`;
}

function firstUser(json: PJson, kind: 'accessors' | 'images', index: number): string | null {
  const meshes = Array.isArray(json.meshes) ? json.meshes : [];
  if (kind === 'accessors') {
    for (const [mi, mesh] of meshes.entries()) {
      if (!pRecord(mesh) || !Array.isArray(mesh.primitives)) continue;
      for (const [pi, prim] of mesh.primitives.entries()) {
        if (!pRecord(prim)) continue;
        if (prim.indices === index) return `/meshes/${mi}/primitives/${pi}/indices`;
        if (pRecord(prim.attributes)) for (const [k, v] of Object.entries(prim.attributes)) if (v === index) return `/meshes/${mi}/primitives/${pi}/attributes/${k}`;
      }
    }
    return null;
  }
  const textures = Array.isArray(json.textures) ? json.textures : [];
  const t = textures.findIndex((x) => pRecord(x) && x.source === index);
  return t >= 0 ? `/textures/${t}/source` : null;
}