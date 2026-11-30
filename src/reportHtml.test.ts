import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import { buildCleanTexturedGlb } from '../scripts/fixtures.mjs';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { decodePng } from '../scripts/pngTools.mjs';
import { measureGlb } from './analysis/measure';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import { runKhronosValidator } from './analysis/validatorAdapter';
import type { Finding } from './analysis/types';
import type { InspectorState } from './controller';
import { buildInspection } from './inspection';
import { destinationForInspection } from './inspectionContext';
import { buildReport, reportHtmlFileName, type Report, type ReportCopy } from './report';
import { reportHtml } from './reportHtml';
import { DEFAULT_BUDGETS, type Destination } from './settings';
import { parsedOf } from './testUtils';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };
const XSS = '<img src=x onerror=alert(1)>';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

async function baseReport(destination: Destination = { id: 'amazon' }, copy?: ReportCopy): Promise<Report> {
  const buffer = toArrayBuffer(buildCleanTexturedGlb());
  const scene = new Group();
  const state: InspectorState = { status: 'ready', fileName: 'chair.glb', fileSize: buffer.byteLength, scene, model: parsedOf(scene), buffer };
  const measurements = await measureGlb(buffer, { decodeImage, validate: runKhronosValidator });
  const dest = destinationForInspection(destination);
  const inspection = buildInspection({ state, analysis: { status: 'done', measurements }, budgets: DEFAULT_BUDGETS, source: sourceModelFor(buffer), ...(dest ? { destination: dest } : {}) })!;
  return buildReport({ inspection, budgets: DEFAULT_BUDGETS, generatedAt: '2026-11-12T10:00:00.000Z', destination, copy: copy ?? null });
}

const finding = (over: Partial<Finding>): Finding => ({
  id: 'x', checkId: 'x', severity: 'warning', title: 't', summary: 's', evidence: {}, targets: [], action: 'a', source: 'inspector', ...over,
});

describe('printable HTML report', () => {
  it('is a standalone document with no script and no external resource', async () => {
    const html = reportHtml(await baseReport(), PNG);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<title>GLB Inspector report \u2014 chair.glb</title>');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link\b|@import|url\(/i);
    expect(html).toContain('@media print');
  });

  it('shows the Amazon result with the scope note and no platform disclaimer', async () => {
    const r = await baseReport();
    const html = reportHtml(r);
    expect(html).toContain('Destination: Amazon');
    expect(html).toContain(r.result!.label);
    expect(html).not.toContain('final decision');
    expect(html).toContain('This result covers only the requirements checked here');
    expect(html).toContain(r.destination!.rulesRead!);
  });

  it('keeps hostile names as text', async () => {
    const r = await baseReport();
    r.file.name = XSS;
    r.findings = [finding({ title: XSS, summary: XSS, evidence: { material: XSS }, action: XSS, severity: 'error' })];
    const html = reportHtml(r);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<h3>Errors (1)</h3>');
  });

  it('links only http and https sources', async () => {
    const r = await baseReport();
    const src = { title: 'Evil', url: 'javascript:alert(1)', read: '2026-01-01' };
    r.destination!.rules = [
      { ruleId: 'a', label: 'A', kind: 'required', status: 'fail', value: '1', limit: '0', source: src },
      { ruleId: 'b', label: 'B', kind: 'required', status: 'fail', value: '1', limit: '0', source: { ...src, title: 'Good', url: 'https://example.com/p?a=1&b=2' } },
    ];
    const html = reportHtml(r);
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain('Evil');
    expect(html).toContain('<a href="https://example.com/p?a=1&amp;b=2"');
  });

  it('drops a screenshot that is not a PNG data URL', async () => {
    const r = await baseReport();
    expect(reportHtml(r, PNG)).toContain(`<img class="shot"`);
    for (const bad of ['data:image/svg+xml;base64,AAAA', 'https://example.com/a.png', `${PNG}" onerror="x`, '', null]) expect(reportHtml(r, bad)).not.toContain('<img');
  });

  it('includes the copy section only when a copy exists', async () => {
    expect(reportHtml(await baseReport())).not.toContain('Optimized copy');
    const copy: ReportCopy = { fileName: 'chair.optimized.glb', bytes: 500_000, originalBytes: 1_000_000, verdict: 'accepted', proof: [{ id: 'parts', status: 'preserved' }], changes: ['Resized 1 image.'] };
    const html = reportHtml(await baseReport({ id: 'amazon' }, copy));
    expect(html).toContain('Optimized copy');
    expect(html).toContain('50% smaller');
    expect(html).toContain('Resized 1 image.');
    expect(html).toContain('parts: preserved');
  });

  it('names the file like the JSON report', () => {
    expect(reportHtmlFileName('lounge-chair.glb')).toBe('lounge-chair.inspection.html');
  });
});
