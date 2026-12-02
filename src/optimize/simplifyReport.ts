// Pure helpers around the report of a simplifying run: what the semantic comparison must expect, and what the strip says.
import type { ExpectedChanges, ExpectedGeometry } from './semantics';
import type { SimplifyReport } from './transform/types';

/** One `{ kind: 'simplified', toleranceM }` entry per changed primitive, keyed `${mesh}/${primitive}` with the ORIGINAL file's indices. */
export function withSimplification(base: ExpectedChanges, report: SimplifyReport | null | undefined): ExpectedChanges {
  if (!report || report.parts.length === 0) return base;
  const geometry = new Map<string, ExpectedGeometry>(base.geometry);
  // A hand reduction may exceed the limit by choice: verification then allows exactly its measured change (plus float rounding), never more.
  for (const p of report.parts) geometry.set(`${p.mesh}/${p.primitive}`, { kind: 'simplified', toleranceM: p.explicit ? Math.max(report.limitM, p.deviationM * 1.05 + 1e-5) : report.limitM });
  return { ...base, geometry };
}

/** Turned faces keep every vertex and the surface: compared like a simplified part with no shape change allowed (float rounding only). */
export function withOrientedFaces(base: ExpectedChanges, oriented: ReadonlyArray<{ mesh: number; primitive: number; normalsNegated?: number }> | undefined): ExpectedChanges {
  if (!oriented || oriented.length === 0) return base;
  const geometry = new Map<string, ExpectedGeometry>(base.geometry);
  for (const p of oriented) {
    const k = `${p.mesh}/${p.primitive}`, had = geometry.get(k);
    geometry.set(k, { ...(had ?? { kind: 'simplified', toleranceM: 1e-6 }), ...(p.normalsNegated ? { normalsMayFlip: true } : {}) });
  }
  return { ...base, geometry };
}
const count = (n: number): string => n.toLocaleString('en-US');
const mm = (m: number): string => String(Number((m * 1000).toFixed(2)));

/** Lines for "What was done". */
export function describeSimplification(report: SimplifyReport | null | undefined): string[] {
  if (!report) return [];
  const out: string[] = [];
  const parts = new Set(report.parts.map((p) => p.mesh)).size;
  if (parts > 0) {
    out.push(`Simplified ${parts} ${parts === 1 ? 'part' : 'parts'}: ${count(report.trianglesBefore)} \u2192 ${count(report.trianglesAfter)} triangles; largest shape change ${mm(report.maxDeviationM)} mm (limit ${mm(report.limitM)} mm).`);
  }
  if (report.message) out.push(report.message);
  for (const s of report.skipped) out.push(`Part ${s.mesh} was not simplified: ${s.reason}.`);
  return out;
}
