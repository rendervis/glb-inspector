// Printable HTML version of the inspection report. Pure: no scripts, no external resources, every value escaped.
import type { EvidenceValue, Finding, Severity } from './analysis/types';
import type { Rule } from './profiles/types';
import type { Report } from './report';
import { formatBytes } from './sizeCheck';

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const e = escapeHtml;
const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const SEVERITIES: Array<{ id: Severity; title: string }> = [
  { id: 'error', title: 'Errors' }, { id: 'warning', title: 'Warnings' }, { id: 'review', title: 'Review' }, { id: 'info', title: 'Info' },
];

/** Only http and https links become anchors. */
function link(url: string, text: string): string {
  let ok = false;
  try { const u = new URL(url); ok = u.protocol === 'https:' || u.protocol === 'http:'; } catch { ok = false; }
  return ok ? `<a href="${e(url)}" rel="noopener noreferrer">${e(text)}</a>` : e(text);
}

function sourceHtml(source: Rule['source']): string {
  if (source === 'tool-recommendation') return 'Tool recommendation';
  const via = source.via ? ` (via ${e(source.via)})` : '';
  return `${link(source.url, source.title)}${via}, read ${e(source.read)}`;
}

const evidenceValue = (v: EvidenceValue): string => (Array.isArray(v) ? (v as unknown[]).join(', ') : String(v));

function findingHtml(f: Finding): string {
  const ev = Object.entries(f.evidence);
  return `<li class="finding"><h4>${e(f.title)}</h4><p>${e(f.summary)}</p>` +
    (ev.length ? `<ul class="evidence">${ev.map(([k, v]) => `<li><b>${e(k)}:</b> ${e(evidenceValue(v))}</li>`).join('')}</ul>` : '') +
    `<p class="action"><b>Suggested action:</b> ${e(f.action)}</p></li>`;
}

const CSS = `
@page { size: A4; margin: 15mm; }
* { box-sizing: border-box; }
body { font: 11pt/1.45 system-ui, -apple-system, "Segoe UI", Arial, sans-serif; color: #1c1b22; background: #fff; margin: 0 auto; max-width: 190mm; padding: 12mm 8mm; }
h1 { font-size: 20pt; margin: 0 0 .3em; }
h2 { font-size: 14pt; margin: 1.4em 0 .4em; border-bottom: 2px solid #5b3fd6; padding-bottom: .15em; }
h3 { font-size: 12pt; margin: 1em 0 .3em; }
h4 { font-size: 11pt; margin: 0 0 .15em; }
table { border-collapse: collapse; width: 100%; font-size: 10pt; }
th, td { border: 1px solid #b9b5c6; padding: .25em .5em; text-align: left; vertical-align: top; }
th { background: #efecf8; }
dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: .15em 1em; margin: .5em 0; }
dl.meta dt { font-weight: 700; }
dl.meta dd { margin: 0; }
.verdict { font-size: 14pt; font-weight: 700; }
.note, .disclaimer { color: #4a4757; font-size: 10pt; }
ul.findings { list-style: none; padding: 0; margin: 0; }
li.finding { border-left: 4px solid #5b3fd6; padding: .3em .7em; margin: .5em 0; break-inside: avoid; }
ul.evidence { margin: .2em 0; padding-left: 1.2em; font-size: 10pt; }
.action { margin: .2em 0 0; }
img.shot { max-width: 100%; height: auto; border: 1px solid #b9b5c6; }
a { color: #3b2aa8; }
@media print { body { padding: 0; max-width: none; } a { color: inherit; text-decoration: underline; } h2 { break-after: avoid; } tr { break-inside: avoid; } }
`;

export function reportHtml(report: Report, screenshot?: string | null): string {
  const out: string[] = [];
  const name = report.file.name;
  out.push(`<h1>GLB Inspector report</h1>`);
  out.push(`<dl class="meta"><dt>File</dt><dd>${e(name)}</dd>` +
    `<dt>Size</dt><dd>${report.file.sizeBytes === null ? 'unknown' : `${e(formatBytes(report.file.sizeBytes))} (${e(report.file.sizeBytes)} bytes)`}</dd>` +
    `<dt>Date</dt><dd>${e(report.generatedAt)}</dd>` +
    `<dt>Tool</dt><dd>${e(report.tool.name)} ${e(report.tool.version)}</dd></dl>`);
  out.push(`<p class="note">${e(report.privacy)}</p>`);

  if (screenshot && PNG_DATA_URL.test(screenshot)) out.push(`<h2>Viewer</h2><img class="shot" alt="Screenshot of the 3D viewer" src="${screenshot}">`);

  const d = report.destination;
  if (d && report.verdict) {
    out.push(`<h2>Destination: ${e(d.label)}</h2>`);
    const res = report.result;
    if (res) {
      out.push(`<p class="verdict">${e(res.label)}</p>`);
      out.push(`<p class="note">${e(res.scopeNote)}</p>`);
      if (res.reasons.length) out.push(`<h3>Reasons</h3><ul class="reasons">${res.reasons.map((x) => `<li>${e(x)}</li>`).join('')}</ul>`);
    }
    const open = d.rules.filter((r) => r.status !== 'pass');
    const passed = d.rules.filter((r) => r.status === 'pass').length;
    if (open.length) {
      out.push(`<table><thead><tr><th>Rule</th><th>Result</th><th>Value</th><th>Limit</th><th>Kind</th><th>Source</th></tr></thead><tbody>` +
        open.map((r) => `<tr><td>${e(r.label)}</td><td>${r.status === 'fail' ? 'Failed' : 'Incomplete check'}</td><td>${e(r.value ?? 'unknown')}</td><td>${e(r.limit ?? '\u2013')}</td><td>${e(r.kind)}</td><td>${sourceHtml(r.source)}</td></tr>`).join('') +
        `</tbody></table>`);
    }
    out.push(`<p>${e(passed)} of ${e(d.rules.length)} rules passed.</p>`);
  }

  out.push(`<h2>Summary</h2>`);
  const s = report.summary;
  out.push(`<p>${e(s.errors)} errors, ${e(s.warnings)} warnings, ${e(s.review)} to review, ${e(s.info)} info. ${e(s.passed)} checks passed, ${e(s.notChecked)} not checked${s.partial ? `, ${e(s.partial)} partly checked` : ''}.</p>`);

  out.push(`<h2>Issues</h2>`);
  let any = false;
  for (const sev of SEVERITIES) {
    const list = report.findings.filter((f) => f.severity === sev.id);
    if (!list.length) continue;
    any = true;
    out.push(`<h3>${sev.title} (${list.length})</h3><ul class="findings">${list.map(findingHtml).join('')}</ul>`);
  }
  if (!any) out.push('<p>No issues were found by the checks that ran.</p>');
  if (report.coverage.notChecked.length) {
    out.push(`<h3>Not checked</h3><ul>${report.coverage.notChecked.map((c) => `<li>${e(c.title)}: ${e(c.reason)}</li>`).join('')}</ul>`);
  }

  const c = report.copy;
  if (c) {
    out.push(`<h2>Optimized copy</h2>`);
    const vs = c.originalBytes === null ? '' : ` (original ${e(formatBytes(c.originalBytes))}${c.originalBytes > 0 ? `, ${e(Math.round((1 - c.bytes / c.originalBytes) * 100))}% smaller` : ''})`;
    out.push(`<dl class="meta"><dt>File</dt><dd>${e(c.fileName)}</dd><dt>Size</dt><dd>${e(formatBytes(c.bytes))}${vs}</dd>` +
      `<dt>Result</dt><dd>${c.result ? e(c.result.label) : 'not checked'}</dd></dl>`);
    if (c.result) out.push(`<p class="note">${e(c.result.scopeNote)}</p>` + (c.result.reasons.length ? `<ul class="reasons">${c.result.reasons.map((x) => `<li>${e(x)}</li>`).join('')}</ul>` : ''));
    if (c.proof.length) out.push(`<h3>Proof of preservation</h3><ul>${c.proof.map((p) => `<li>${e(p.id)}: ${e(p.status)}</li>`).join('')}</ul>`);
    if (c.changes.length) out.push(`<h3>Changes</h3><ul>${c.changes.map((x) => `<li>${e(x)}</li>`).join('')}</ul>`);
  }

  out.push(`<h2>Limitations</h2><ul>${report.limitations.map((x) => `<li>${e(x)}</li>`).join('')}</ul>`);
  out.push(`<p class="disclaimer">${e(report.disclaimer)}</p>`);

  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${e(`GLB Inspector report \u2014 ${name}`)}</title><style>${CSS}</style></head><body>\n${out.join('\n')}\n</body></html>\n`;
}
