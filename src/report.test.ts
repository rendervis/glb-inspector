import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import pkg from '../package.json';
import { buildCorruptTextureGlb, buildDefectsDemoGlb, buildCleanTexturedGlb } from '../scripts/fixtures.mjs';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { decodePng } from '../scripts/pngTools.mjs';
import { measureGlb } from './analysis/measure';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import { runKhronosValidator } from './analysis/validatorAdapter';
import type { InspectorState } from './controller';
import { NOT_IMPLEMENTED, buildInspection, type AnalysisState } from './inspection';
import { REPORT_DISCLAIMER, REPORT_SCHEMA, buildReport, reportFileName, serializeReport } from './report';
import { DEFAULT_BUDGETS } from './settings';
import { parsedOf } from './testUtils';
import { APP_VERSION } from './version';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };

async function inspectionOf(glb: Uint8Array, analysisKind: 'done' | 'running' = 'done') {
  const buffer = toArrayBuffer(glb);
  const scene = new Group();
  const state: InspectorState = { status: 'ready', fileName: 'chair.glb', fileSize: buffer.byteLength, scene, model: parsedOf(scene), buffer };
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  const analysis: AnalysisState = analysisKind === 'done' ? { status: 'done', measurements } : { status: 'running', stage: 'Geometry', fraction: 0.4 };
  return buildInspection({ state, analysis, budgets: DEFAULT_BUDGETS, source: sourceModelFor(buffer) })!;
}

const at = '2026-11-12T10:00:00.000Z';

describe('inspection report', () => {
  it('contains real findings, metrics, settings, coverage and limitations', async () => {
    const inspection = await inspectionOf(buildDefectsDemoGlb());
    const r = buildReport({ inspection, budgets: { ...DEFAULT_BUDGETS, maxTriangles: 50_000 }, generatedAt: at });
    expect(r).toMatchObject({ schema: REPORT_SCHEMA, schemaVersion: 1, generatedAt: at, file: { name: 'chair.glb' }, analysis: 'complete' });
    expect(r.tool).toMatchObject({ name: 'GLB Inspector', version: APP_VERSION });
    expect(r.tool.khronosValidatorVersion).toBeTruthy();
    expect(r.settings.budgets.maxTriangles).toBe(50_000);
    expect(r.metrics!.counts).toMatchObject({ materials: 4, textures: 3, images: 3 });
    expect(r.metrics!.textures.map((t) => [t.width, t.height, t.decode])).toEqual([[32, 32, 'ok'], [32, 32, 'failed'], [2560, 256, 'ok']]);
    expect(r.findings.map((f) => f.id)).toEqual(expect.arrayContaining(['uv-missing:mesh=0:prim=0:set=0', 'texture-decode:image=1']));
    expect(r.summary.errors).toBe(r.findings.filter((f) => f.severity === 'error').length);
    expect(r.checks.flatMap((c) => c.findingIds).sort()).toEqual(r.findings.map((f) => f.id).sort());
    expect(r.validator).toMatchObject({ numErrors: expect.any(Number), duplicatesSuppressed: ['MESH_PRIMITIVE_TOO_FEW_TEXCOORDS'] });
    expect(r.limitations.length).toBeGreaterThan(2);
  });

  it('lists every check that was not performed, with its reason', async () => {
    const r = buildReport({ inspection: await inspectionOf(buildCleanTexturedGlb()), budgets: DEFAULT_BUDGETS, generatedAt: at });
    for (const n of NOT_IMPLEMENTED) {
      expect(r.coverage.notChecked).toContainEqual({ id: n.id, title: n.title, reason: n.reason });
      expect(r.coverage.checked).not.toContain(n.id);
    }
    expect(r.summary.notChecked).toBe(r.coverage.notChecked.length);
    expect(r.checks.every((c) => c.status !== ('pending' as string))).toBe(true);
  });

  it('an export taken mid-analysis never reports pending checks as passed', async () => {
    const r = buildReport({ inspection: await inspectionOf(buildCleanTexturedGlb(), 'running'), budgets: DEFAULT_BUDGETS, generatedAt: at });
    const validator = r.checks.find((c) => c.id === 'khronos-validator')!;
    expect(validator).toMatchObject({ status: 'not-checked', reason: expect.stringContaining('had not finished') });
    expect(r.analysis).toBe('pending');
    expect(r.coverage.checked).not.toContain('khronos-validator');
  });

  it('records a texture failure as an error finding', async () => {
    const r = buildReport({ inspection: await inspectionOf(buildCorruptTextureGlb()), budgets: DEFAULT_BUDGETS, generatedAt: at });
    expect(r.findings.find((f) => f.id === 'texture-decode:image=0')).toMatchObject({ severity: 'error', checkId: 'texture-decode' });
    expect(r.summary.errors).toBeGreaterThanOrEqual(1);
  });

  it('serialises to JSON that round-trips and carries the disclaimer, without certification claims', async () => {
    const r = buildReport({ inspection: await inspectionOf(buildCleanTexturedGlb()), budgets: DEFAULT_BUDGETS, generatedAt: at });
    const text = serializeReport(r);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(r)));
    expect(r.disclaimer).toBe(REPORT_DISCLAIMER);
    expect(REPORT_DISCLAIMER).toMatch(/do not certify/);
    expect(text).not.toMatch(/AR[- ]ready|certified|approved for/i);
  });

  it('names the file safely', () => {
    expect(reportFileName('lounge-chair.glb')).toBe('lounge-chair.inspection.json');
    expect(reportFileName('a/b\\c:d?.GLB')).toBe('a_b_c_d_.inspection.json');
    expect(reportFileName('.glb')).toBe('model.inspection.json');
  });

  it('the app version matches package.json', () => {
    expect(APP_VERSION).toBe(pkg.version);
  });
});