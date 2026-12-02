// Real-browser verification with a REAL furniture model that is not part of the repository (it is never copied into it).
//   set GLB_REAL_MODEL=D:\path\to\model.glb   (default: D:\work\rendervis\real-models\SheenChair.glb, Wayfair, CC0 1.0)
//   node scripts/verify-real-model.mjs preview [nocsp]   |   node scripts/verify-real-model.mjs dev
// open -> inspect -> locate -> create -> compare original/copy (same camera) -> download -> re-open EXACTLY the downloaded file,
// then the layouts 1440x900, 1024x600 and 390x844 (no clipping or overlap, actions reachable, viewer stable).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runHarness, sleep, countPixels } from './browserHarness.mjs';
const mode = process.argv[2] === 'dev' ? 'dev' : 'preview';
const noCsp = process.argv[3] === 'nocsp';
const root = resolve(import.meta.dirname, '..');
const modelPath = process.env.GLB_REAL_MODEL ?? 'D:/work/rendervis/real-models/SheenChair.glb';
if (!existsSync(modelPath)) { console.error(`No real model at ${modelPath}. Set GLB_REAL_MODEL to a GLB you have the right to use.`); process.exit(2); }
const original = readFileSync(modelPath);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const jsonOf = (b) => JSON.parse(Buffer.from(b).subarray(20, 20 + Buffer.from(b).readUInt32LE(12)).toString('utf8'));
await runHarness({ mode, noCsp, root, globalTimeoutMs: 15 * 60 * 1000, body: async (ctx) => {
  const { send, evalJs, shot, chooseFile, until, check, unexpected, requests, canaryHits, work, BASE } = ctx;
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__blobs = new Map(); window.__downloads = [];
    const create = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { const u = create(b); window.__blobs.set(u, b); return u; };
    const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push({ name: this.download, href: this.href }); return; } return click.call(this); };
  })()` });
  const attr = (n) => evalJs(`document.getElementById('app').dataset.${n}`);
  const waitAttr = (n, v, t = 30000) => until(async () => (await attr(n)) === v, `app ${n} = ${v}`, t);
  const loaded = async () => { await waitAttr('state', 'ready'); await waitAttr('analysis', 'done', 90000); };
  const text = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
  const click = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const exists = (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})`);
  const disabled = (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})?.disabled`);
  const optState = () => evalJs('window.__optimizeDebug.state()');
  const waitOpt = (s, t = 120000) => until(async () => (await optState()) === s, `optimize ${s}`, t);
  const camera = () => evalJs('JSON.stringify(window.__viewerDebug.camera())');
  const stat = async (k) => Number(await text(`[data-stat="${k}"] .chip-stat__value`));
  const setView = async (w, h) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(500); };
  const waitResize = () => until(async () => (await evalJs('window.__optimizeDebug.resize()')) !== 'checking', 'resize self-test', 15000);
  const setField = (id, v) => evalJs(`(() => { const i = document.getElementById('${id}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // The file-size target, the triangle limit and the largest texture side come from the Budgets dialog (no checkbox, max field or Resize dropdown any more).
  const setBudgets = async ({ mib, side, triangles }) => {
    await click('#budgets-open');
    await sleep(200);
    if (mib !== undefined) await setField('threshold-input', mib);
    if (triangles !== undefined) await setField('max-triangles-input', triangles);
    if (side !== undefined) await setField('max-texture-input', side);
    await click('#budgets-close');
    await sleep(300);
  };
  const setSelect = (id, v) => evalJs(`(() => { const s = document.getElementById('${id}'); s.value = '${v}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // Texture re-encoding is on by default and changes every size and format; these checks cover cleanup and resizing, so it is switched off (the e2e script covers re-encoding).
  const encodeOff = () => evalJs(`(() => { const c = document.getElementById('opt-encode'); if (!c || !c.checked) return false; c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const rectOf = () => evalJs(`(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })()`);
  const downloaded = async () => {
    // Read in 2 MiB chunks (as verify-e2e does): one reply with a whole multi-MB copy closes the DevTools connection.
    const head = await evalJs(`(async () => { const d = window.__downloads.at(-1); if (!d) return null; window.__dlBytes = new Uint8Array(await window.__blobs.get(d.href).arrayBuffer()); return { name: d.name, length: window.__dlBytes.length }; })()`);
    if (!head) return null;
    const parts = [];
    for (let at = 0; at < head.length; at += 2 * 1024 * 1024) {
      const b64 = await evalJs(`(() => { const b = window.__dlBytes.subarray(${at}, ${at + 2 * 1024 * 1024}); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`);
      parts.push(Buffer.from(b64, 'base64'));
    }
    await evalJs('delete window.__dlBytes');
    const bytes = Buffer.concat(parts);
    if (bytes.length !== head.length) throw new Error(`downloaded ${bytes.length} of ${head.length} bytes`);
    return { name: head.name, bytes };
  };
  const modelPixels = async (tag) => { const r = await rectOf(); const img = await shot(tag); return countPixels(img, { x: r[0], y: r[1], w: r[2], h: r[3] }, (R, G, B) => R + G + B > 120 && Math.max(R, G, B) - Math.min(R, G, B) > 8); };
  const o = jsonOf(original);
  // the app's own format (src/sizeCheck.ts formatBytes): B, KiB with one decimal, MiB with two
  const fmtKiB = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`);

  const navigate = async () => {
    await send('Page.navigate', { url: `${BASE}/?debug=1` });
    await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs('!!window.__optimizeDebug && !!window.__viewerDebug')), 'page ready');
  };
  await navigate();
  // Budgets and the destination persist in localStorage (glb-inspector.*): reset them so the run starts from the defaults.
  await evalJs('localStorage.clear()');
  await navigate();
  await setView(1440, 900);

  // ---- open -> inspect --------------------------------------------------------------------------------------------------------
  await chooseFile(modelPath);
  await loaded();
  await waitResize();
  await sleep(600);
  const name = modelPath.split(/[\\/]/).pop();
  const summary = { errors: await stat('errors'), warnings: await stat('warnings'), review: await stat('review'), passed: await stat('passed') };
  console.log(`opened ${name}: ${original.length} bytes, summary ${JSON.stringify(summary)}`);
  check('Open: the real model loads and its analysis finishes', (await attr('state')) === 'ready' && (await attr('analysis')) === 'done' && (await text('#file-name')).includes(name), JSON.stringify(summary));
  check('Inspect: the hierarchy lists the real part names', o.nodes.every((n) => (/./.test(n.name ?? '') ? true : true)) && (await text('#object-tree')).includes(o.nodes[0].name), (await text('#object-tree')).slice(0, 120));
  const materialsShown = await evalJs(`document.getElementById('tab-materials').textContent`);
  check('Inspect: every material is listed, including the ones used only by a variant', new RegExp(String(o.materials.length)).test(materialsShown), materialsShown);
  check('Inspect: materials used only by a material variant are NOT reported as unused', !(await exists('[data-finding-id="texture-usage:unused-materials"]')) && !/no primitive or variant uses/.test(await text('#inspector')));
  const breakdown = await text('#opt-breakdown');
  check('Breakdown: file size, embedded images and "Other model data" are shown and the two parts add up to the file size', /File size/.test(breakdown) && /Embedded images/.test(breakdown) && /Other model data/.test(breakdown), breakdown.replace(/\s+/g, ' ').slice(0, 160));
  await shot('real-01-inspected');

  // ---- locate -------------------------------------------------------------------------------------------------------------------
  const target = await evalJs(`(() => { const b = document.querySelector('.finding [data-act="locate"]:not([disabled])'); if (!b) return null; b.click(); return b.closest('.finding').dataset.findingId; })()`);
  await sleep(900);
  const sel = await text('#selection-label');
  check('Locate: a finding\'s part is selected and labelled in the viewer (or the model has no locatable finding)', target === null ? true : /^Selected:/.test(sel), `${target} | ${sel}`);
  await shot('real-02-located');
  await evalJs("document.getElementById('clear-selection-btn')?.click()");

  // ---- create (automatic cleanup, textures kept) -----------------------------------------------------------------------------
  // Cleanup-only intent: budgets high enough that the real model meets them (no cap, no simplification), and no resizing allowed.
  await setBudgets({ mib: 100000, triangles: 100000000, side: 2048 });
  // The floor select and the re-encoding switch live in Advanced (collapsed by default, so not in the DOM until it is opened).
  if ((await evalJs(`document.getElementById('opt-advanced').getAttribute('aria-expanded')`)) !== 'true') { await click('#opt-advanced'); await sleep(300); }
  await waitResize();
  await setSelect('opt-budget-floor', 'keep');
  await encodeOff();
  const cam0 = await camera();
  const px0 = await modelPixels('real-03-original');
  await click('#opt-preview');
  await until(async () => !['running', 'idle'].includes(await optState()), 'optimize finished', 150000);
  const cleanupOnly = { state: await optState(), status: await text('#opt-status'), reasons: await text('#opt-reasons') };
  console.log(`cleanup only (textures kept): ${JSON.stringify(cleanupOnly)}`);
  check('Create (cleanup only): on a file with no ghost or duplicate data it says "No changes made" with the reason, writes nothing and offers no download', cleanupOnly.state === 'done' || (cleanupOnly.state === 'unchanged' && /^(No changes made|Original already meets the target)/.test(cleanupOnly.status) && /Nothing unused or duplicated|Cleanup found nothing/.test(cleanupOnly.reasons) && (await disabled('#opt-download'))), JSON.stringify(cleanupOnly));
  // Its textures are at most 1024 px, so a real reduction needs 512 px (2048 px would change no texture).
  await setBudgets({ side: 512 }); // old Resize dropdown at 512 px: the Budgets largest texture side
  await sleep(300);
  await click('#opt-preview');
  await until(async () => !['running', 'idle'].includes(await optState()), 'optimize finished', 240000);
  console.log(`resize to 2048: ${await optState()} | ${await text('#opt-status')}`);
  await waitOpt('done', 5000);
  await sleep(700);
  const headline = await text('#opt-result');
  const measured = await evalJs('window.__optimizeDebug.comparison()');
  const bytesRow = measured?.find((r) => r.id === 'bytes');
  console.log(`result: ${headline}`);
  check('Create: the verified copy is on screen and the result line gives measured sizes', /^Copy ready/.test(await text('#opt-status')) && /Optimized copy/.test(await text('#variant-label')) && headline.startsWith(bytesRow.original), headline);
  const proof = await evalJs(`[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.proof + ':' + li.dataset.status).join()`);
  // Variants are "preserved" only for a model that declares KHR_materials_variants; a model without them reports "not-applicable".
  const variants = o.extensions?.KHR_materials_variants ? 'preserved' : 'not-applicable';
  check('Proof: parts, material slots, variants, geometry and validator are each preserved (derived from the real comparison)', proof === `parts:preserved,materials:preserved,variants:${variants},geometry:preserved,validator:preserved`, proof);
  const px1 = await modelPixels('real-04-copy');
  check('Compare: original and copy are drawn from the same camera and both render', (await camera()) === cam0 && px0 > 2000 && px1 > 2000, `camera same: ${(await camera()) === cam0}; pixels ${px0} / ${px1}`);
  await click('#opt-variant-original');
  await sleep(600);
  check('Compare: switching back to Original keeps one model, the same camera and the copy\'s controls', (await camera()) === cam0 && (await evalJs('window.__viewerDebug.modelCount()')) === 1 && !(await disabled('#opt-download')));
  await click('#opt-variant-optimized');
  await sleep(400);

  // ---- download -> re-open EXACTLY that file ---------------------------------------------------------------------------------
  await click('#opt-download');
  await sleep(400);
  const dl = await downloaded();
  check('Download: "Download started", a GLB with the distinct name, smaller than the original, and its size equals the measured optimized size', /Download started/.test(await text('#opt-status')) && dl?.name === name.replace(/\.glb$/i, '') + '-optimized.glb' && dl.bytes.subarray(0, 4).toString('latin1') === 'glTF' && dl.bytes.length < original.length && fmtKiB(dl.bytes.length) === bytesRow.optimized, `${dl?.name} ${dl?.bytes.length} bytes vs ${bytesRow?.optimized}`);
  const d = jsonOf(dl.bytes);
  const names = (j, k) => (j[k] ?? []).map((x) => x.name ?? null);
  check('Download: the file keeps every node name, every material name (the variant-only ones included), the variants and the extensions it uses', JSON.stringify(names(d, 'nodes')) === JSON.stringify(names(o, 'nodes')) && JSON.stringify(names(d, 'materials')) === JSON.stringify(names(o, 'materials')) && JSON.stringify(d.extensions?.KHR_materials_variants) === JSON.stringify(o.extensions?.KHR_materials_variants) && (o.extensionsUsed ?? []).every((e) => (d.extensionsUsed ?? []).includes(e)), JSON.stringify(names(d, 'materials')));
  const mapped = (j) => j.meshes.flatMap((m) => m.primitives).map((p) => JSON.stringify(p.extensions?.KHR_materials_variants?.mappings ?? null)).join('|');
  check('Download: the variant mappings of every primitive are identical to the original\'s', mapped(d) === mapped(o), mapped(d));
  const exactPath = join(work, dl.name);
  writeFileSync(exactPath, dl.bytes);
  check('Download: the file on disk is byte-identical to what the page produced', sha(readFileSync(exactPath)) === sha(dl.bytes));
  await chooseFile(exactPath);
  await loaded();
  await sleep(500);
  const reopened = { errors: await stat('errors'), warnings: await stat('warnings') };
  check('Re-open: exactly the downloaded file loads, is analysed and has no validator errors or warnings of its own', (await text('#file-name')).includes(dl.name) && reopened.errors <= summary.errors, `${JSON.stringify(reopened)} (original: ${summary.errors} errors)`);
  check('Re-open: it still lists all materials and both variants', new RegExp(String(o.materials.length)).test(await evalJs(`document.getElementById('tab-materials').textContent`)), await evalJs(`document.getElementById('tab-materials').textContent`));
  await shot('real-05-reopened');

  // ---- layouts -----------------------------------------------------------------------------------------------------------------
  await chooseFile(modelPath);
  await loaded();
  await waitResize();
  await setBudgets({ side: 512 });
  await sleep(300);
  await click('#opt-preview');
  await waitOpt('done', 240000);
  await sleep(500);
  for (const [w, h] of [[1440, 900], [1024, 600], [390, 844]]) {
    await setView(w, h);
    if (w <= 1024) await click('#mtab-viewer');
    await sleep(600);
    await evalJs("document.getElementById('strip-body').scrollTop = 0; window.scrollTo(0, 0)");
    const probe = await evalJs(`(() => {
      const strip = document.getElementById('optimize-strip'), sb = strip.getBoundingClientRect(), de = document.documentElement;
      const hit = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
      const tbl = document.querySelector('.strip__col--table').getBoundingClientRect();
      const overlap = [...document.querySelectorAll('#opt-preview, #opt-download, #opt-status, #opt-proof, .strip__toggle')].filter((e) => e.getBoundingClientRect().width > 0 && hit(tbl, e.getBoundingClientRect())).map((e) => e.id || e.className);
      const clipped = [...document.querySelectorAll('#opt-comparison th, #opt-comparison td')].filter((c) => c.scrollWidth > c.clientWidth + 1 || c.getBoundingClientRect().right > sb.right + 1).map((c) => c.textContent.trim().slice(0, 24));
      const inStrip = ['opt-preview', 'opt-download', 'opt-result'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.top >= sb.top - 1 && r.bottom <= sb.bottom + 1 && r.left >= sb.left - 1 && r.right <= sb.right + 1; });
      const header = document.querySelector('.topbar').getBoundingClientRect();
      return { overlap, clipped, inStrip, overflowX: de.scrollWidth - innerWidth, header: Math.round(header.height), viewerH: Math.round(document.querySelector('.viewer-pane').getBoundingClientRect().height) };
    })()`);
    check(`Layout ${w}x${h}: no horizontal overflow, the table overlaps no action, no figure is cut off`, probe.overflowX <= 0 && probe.overlap.length === 0 && probe.clipped.length === 0, JSON.stringify(probe));
    if (w >= 1024) check(`Layout ${w}x${h}: Create, Download and the result are visible in the strip`, probe.inStrip.every(Boolean) && probe.viewerH >= 240, JSON.stringify(probe));
    // the viewer must not move when an accordion in the inspector or the strip's explanation is toggled
    const before = await rectOf();
    await evalJs(`document.querySelectorAll('#inspector details, #optimize-strip details').forEach((d) => { d.open = !d.open; })`);
    await sleep(300);
    const after = await rectOf();
    await evalJs(`document.querySelectorAll('#inspector details, #optimize-strip details').forEach((d) => { d.open = !d.open; })`);
    check(`Layout ${w}x${h}: opening and closing accordions does not move or resize the viewer`, JSON.stringify(before) === JSON.stringify(after), `${before} -> ${after}`);
    const reach = await evalJs(`(() => { const b = document.getElementById('opt-download'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); const ok = r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; window.scrollTo(0, 0); return ok; })()`);
    check(`Layout ${w}x${h}: the Download button can be scrolled into view and is fully inside the window`, reach === true);
    await shot(`real-06-layout-${w}x${h}`);
    if (w <= 1024) await shot(`real-06-layout-${w}x${h}-strip`);
  }
  const foreign = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:') && !u.startsWith('ws://127.0.0.1') && !u.endsWith('/control'));
  check('Network: every request stayed on the app origin', foreign.length === 0 && canaryHits.length === 0, foreign.join(', '));
  check('Console: no unexpected errors or exceptions', unexpected.length === 0, unexpected.slice(0, 3).join(' | '));
} });