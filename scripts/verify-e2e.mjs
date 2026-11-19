// End-to-end real-browser verification of the complete application (headless Chrome/Edge over the DevTools protocol):
//   open -> inspect -> locate -> create copy -> compare -> download -> reopen exported GLB
// plus repeated creation, cancellation, skipped resizing, rejected output, malformed inputs, responsive layouts,
// console errors, main-thread responsiveness and resource cleanup. Every check is reported; none is skipped silently.
//   node scripts/verify-e2e.mjs preview [nocsp]   |   node scripts/verify-e2e.mjs dev
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runHarness, sleep, countPixels } from './browserHarness.mjs';
import { packGlb } from './glbBuilder.mjs';
import { buildTextureProbeGlb } from './fixtures.mjs';
import { encodePng } from './pngTools.mjs';

const mode = process.argv[2] === 'dev' ? 'dev' : 'preview';
const noCsp = process.argv[3] === 'nocsp';
const root = resolve(import.meta.dirname, '..');

await runHarness({ mode, noCsp, root, globalTimeoutMs: 10 * 60 * 1000, body: async (ctx) => {
  const { send, evalJs, shot, chooseFile, until, check, expecting, unexpected, requests, canaryHits, work, BASE } = ctx;

  // ---- fixtures ----------------------------------------------------------------------------------------------------------
  const write = (name, bytes) => { const p = join(work, name); writeFileSync(p, bytes); return p; };
  const malformed = {
    random: write('random.glb', Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 2654435761) & 255))),
    truncated: write('truncated.glb', Buffer.from('glTF\u0002\u0000\u0000\u0000', 'latin1')),
    accessorBomb: write('accessor-bomb.glb', packGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }], accessors: [{ count: 3, type: 'VEC3', componentType: 5126 }, { count: 100000000, type: 'VEC3', componentType: 5126 }] }, null)),
    hiddenCycle: write('hidden-cycle.glb', packGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }, { nodes: [1] }], nodes: [{ name: 'ok' }, { name: 'a', children: [2] }, { name: 'b', children: [1] }] }, null)),
  };
  // a normal map with transparency: the resize worker must keep it (a canvas would corrupt it) -> "No changes made"
  const na = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < na.length; i += 4) na.set([128, 128, 255, (i / 4) % 64 === 5 ? 200 : 255], i);
  const skipPath = write('skip.glb', buildTextureProbeGlb([{ bytes: encodePng(64, 64, na), mimeType: 'image/png', slot: 'normalTexture' }]));

  // ---- page with instrumentation (installed before the app runs) ----------------------------------------------------------
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__longTasks = [];
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__longTasks.push(Math.round(e.duration)); }).observe({ type: 'longtask', buffered: true }); } catch {}
    window.__blobs = new Map(); window.__downloads = [];
    const create = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { const u = create(b); window.__blobs.set(u, b); return u; };
    const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push({ name: this.download, href: this.href }); return; } return click.call(this); };
    // Tampering hook for the rejected-output check: rename a node inside the copy the transform worker returns.
    const W = window.Worker;
    window.Worker = class extends W {
      set onmessage(fn) { super.onmessage = (e) => { if (window.__tamper && e.data && e.data.type === 'transformed') { const b = new Uint8Array(e.data.bytes); const s = new TextDecoder().decode(b.subarray(20, 20 + new DataView(b.buffer).getUint32(12, true))); const i = s.indexOf('"SeatFrame"'); if (i >= 0) b[20 + i + 5] = 'x'.charCodeAt(0); } fn(e); }; }
      get onmessage() { return super.onmessage; }
    };
  })()` });
  const loadPage = async () => {
    await send('Page.navigate', { url: `${BASE}/?debug=1` });
    await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs('!!window.__optimizeDebug && !!window.__viewerDebug')), 'page ready');
  };
  const attr = (n) => evalJs(`document.getElementById('app').dataset.${n}`);
  const waitAttr = (n, v, t = 30000) => until(async () => (await attr(n)) === v, `app ${n} = ${v}`, t);
  const loaded = async () => { await waitAttr('state', 'ready'); await waitAttr('analysis', 'done', 60000); };
  const text = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
  const click = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const exists = (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})`);
  const disabled = (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})?.disabled`);
  const optState = () => evalJs('window.__optimizeDebug.state()');
  const waitOpt = (s, t = 90000) => until(async () => (await optState()) === s, `optimize ${s}`, t);
  const live = () => evalJs("[window.__optimizeDebug.liveWorkers(), window.__optimizeDebug.resource(), window.__optimizeDebug.liveUrls(), window.__viewerDebug.modelCount()].join(',')");
  const camera = () => evalJs('JSON.stringify(window.__viewerDebug.camera())');
  const setView = async (w, h) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(400); };
  const waitResize = () => until(async () => (await evalJs('window.__optimizeDebug.resize()')) !== 'checking', 'resize self-test', 15000);
  const advOpen = () => evalJs("document.getElementById('opt-advanced').getAttribute('aria-expanded') === 'true'");
  const ensureAdvanced = async () => { if (!(await advOpen())) { await click('#opt-advanced'); await sleep(300); } await waitResize(); };
  const setSelect = (id, v) => evalJs(`(() => { const s = document.getElementById('${id}'); s.value = '${v}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setMax = (t, v) => evalJs(`(() => { const i = document.getElementById('opt-max-${t}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setBox = (id, on) => evalJs(`(() => { const c = document.getElementById('${id}'); c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const rowChange = async (id) => (await text(`#opt-comparison tr[data-row="${id}"] .strip__change`)).trim();
  const estChange = async (id) => (await text(`#opt-estimate [data-row="${id}"] .strip__change`)).trim();
  // Cleanup is automatic (both switches on). The switches live in Advanced.
  const cleanup = async (on) => { await ensureAdvanced(); await setBox('opt-dedup', on); await setBox('opt-prune', on); };
  const setField = (id, v) => evalJs(`(() => { const i = document.getElementById('${id}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const toast = () => text('#toast');
  // A real key press through the browser (not a synthetic DOM event), so focus moves exactly as for a keyboard user.
  const press = async (key, code = key, keyCode = 0) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode }); await sleep(120); };
  const focusedRow = () => evalJs("document.activeElement?.getAttribute('role') === 'treeitem' ? document.activeElement.querySelector('.tree-label').textContent : ''");
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`);
  const downloadedBytes = async () => {
    const d = await evalJs(`(async () => { const d = window.__downloads.at(-1); if (!d) return null; const b = new Uint8Array(await window.__blobs.get(d.href).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return { name: d.name, b64: btoa(s) }; })()`);
    return d && { name: d.name, bytes: Buffer.from(d.b64, 'base64') };
  };

  await loadPage();
  await setView(1440, 900);

  // ==== 1. open -> inspect ====================================================================================================
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await sleep(600);
  const stat = async (k) => Number(await text(`[data-stat="${k}"] .chip-stat__value`));
  check('Open: the lounge chair loads and is analysed (state ready, analysis done)', (await attr('state')) === 'ready' && (await attr('analysis')) === 'done');
  check('Inspect: no errors or warnings; the leg joints are review items, never errors', (await stat('errors')) === 0 && (await stat('warnings')) === 0 && (await stat('review')) >= 4, `errors ${await stat('errors')}, warnings ${await stat('warnings')}, review ${await stat('review')}`);
  check('Inspect: the hierarchy lists the named parts', /Leg_FrontLeft/.test(await text('#object-tree')) && /SeatCushion/.test(await text('#object-tree')));
  // Keyboard, without any click on the tree: Search -> Tab -> arrows.
  await evalJs("document.getElementById('object-search').focus()");
  await press('Tab', 'Tab', 9);
  const rowsShown = await evalJs("[...document.querySelectorAll('#object-tree [role=treeitem] .tree-label')].map((e) => e.textContent)");
  const first = await focusedRow();
  await press('ArrowDown', 'ArrowDown', 40);
  const second = await focusedRow();
  await press('End', 'End', 35);
  const last = await focusedRow();
  await press('Home', 'Home', 36);
  const home = await focusedRow();
  check('Keyboard: Tab from Search reaches the tree, and ArrowDown/End/Home move focus without a prior click', first === rowsShown[0] && second === rowsShown[1] && last === rowsShown.at(-1) && home === rowsShown[0], `${first} -> ${second} -> ${last} -> ${home}`);
  await press('ArrowDown', 'ArrowDown', 40);
  await press('Enter', 'Enter', 13);
  await sleep(300);
  check('Keyboard: Enter selects the focused part', (await text('#selection-label')).includes(rowsShown[1]), await text('#selection-label'));
  await click('#clear-selection-btn');
  const dimText = () => evalJs("[...document.querySelectorAll('.bounds-label')].map((e) => e.textContent).join(' ') + ' ' + document.getElementById('dim-readout').textContent");
  const dimDefault = await dimText();
  check('Inspect: dimension lines show only the height by default (H 0.821 m)', /H 0\.821 m/.test(dimDefault) && !/\b[WD] 0\.\d{3} m/.test(dimDefault), dimDefault);
  await click('#bounds-toggle'); await sleep(300);
  const dimAll = await dimText();
  check('Inspect: Width and depth adds W 0.780 m and D 0.736 m', /H 0\.821 m/.test(dimAll) && /W 0\.780 m/.test(dimAll) && /D 0\.736 m/.test(dimAll), dimAll);
  await click('#bounds-toggle'); await sleep(300);
  await shot('e2e-01-inspect');

  // ==== 2. locate ===============================================================================================================
  const legFinding = await evalJs(`[...document.querySelectorAll('[data-finding-id^="part-intersection:"]')].map((e) => e.dataset.findingId)[0] ?? ''`);
  check('Locate: an intersection review item exists with evidence', !!legFinding, legFinding);
  const cardSel = `[data-finding-id="${legFinding}"]`;
  check('Cards: no card is expanded by default, the header is not a button, and Object chips and a Locate button are visible without opening anything', (await evalJs(`(() => {
    const c = document.querySelector('${cardSel}'); const t = c.querySelector('.finding__toggle'); const body = c.querySelector('.finding__body');
    const vis = (e) => !!e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
    return !!document.querySelector('.finding__head') && c.querySelector('.finding__head').tagName !== 'BUTTON' && t.getAttribute('aria-expanded') === 'false' && body.hidden && !document.querySelector('.finding__toggle[aria-expanded="true"]') && vis(c.querySelector('.chip')) && vis(c.querySelector('[data-act="locate"]'));
  })()`)) === true);
  await click(`${cardSel} .finding__toggle`);
  await sleep(200);
  check('Cards: the Details toggle expands the card (aria-expanded, aria-controls body) and reveals the evidence; a second activation collapses it', (await evalJs(`(() => {
    const c = document.querySelector('${cardSel}'); const t = c.querySelector('.finding__toggle'); const body = document.getElementById(t.getAttribute('aria-controls'));
    const open = t.getAttribute('aria-expanded') === 'true' && !!body && !body.hidden && body.innerText.trim().length > 0 && c.contains(body);
    t.click();
    return open && t.getAttribute('aria-expanded') === 'false' && body.hidden;
  })()`)) === true);
  await click(`[data-finding-id="${legFinding}"] [data-act="locate"]`);
  await sleep(900);
  const selected = await text('#selection-label');
  const targetNames = await evalJs(`[...document.querySelectorAll('[data-finding-id="${legFinding}"] [data-act="locate"]')].length ? JSON.parse(JSON.stringify([...document.querySelectorAll('[data-finding-id="${legFinding}"] .finding__targets li, [data-finding-id="${legFinding}"] [data-target]')].map((e) => e.textContent))) : []`);
  check('Locate: "Locate object" selects a part named by the finding and labels it', /^Selected: Node \d+ “\w+”/.test(selected) && targetNames.some((t) => t.includes(selected.replace('Selected: ', '').trim()) || selected.includes(t.trim())), `${selected} | targets ${targetNames.join(', ')}`);
  const vp = await evalJs("(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()");
  const img = await shot('e2e-02-locate');
  const violet = countPixels(img, vp, (r, g, b) => b - g > 35 && r - g > 25 && b > 100);
  check('Locate: the selected part is highlighted in the viewer', violet > 200, `${violet} highlighted pixels`);
  await click('#clear-selection-btn');
  const normalsCard = await evalJs(`[...document.querySelectorAll('[data-finding-id^="winding-consistency:"]')].map((e) => e.dataset.findingId)[0] ?? ''`);
  if (normalsCard) {
    await click(`[data-finding-id="${normalsCard}"] [data-act="inspect-normals"]`);
    await sleep(500);
    check('Cards: "Inspect normals" selects the object and switches the viewer to Normals mode', (await evalJs(`document.querySelector('[data-mode="normals"]').getAttribute('aria-checked')`)) === 'true' && /^Selected:/.test(await text('#selection-label')));
    await click('[data-mode="material"]');
    await click('#clear-selection-btn');
  } else console.log('  note: the lounge chair has no winding-consistency card; Inspect normals is covered by verify-browser');

  // ==== 3. preview the copy -> automatic verified preview -> compare ===========================================================
  await waitResize();
  check('Strip: visible without opening anything, Advanced collapsed', (await evalJs("(() => { const s = document.getElementById('optimize-strip'); return !s.hidden && s.getBoundingClientRect().height > 40 && document.getElementById('opt-advanced').getAttribute('aria-expanded') === 'false'; })()")) === true);
  await cleanup(false);
  await setSelect('opt-resize', 'keep');
  await sleep(200);
  check('Create: disabled until an effective change is chosen, with an explanation', (await disabled('#opt-preview')) && /Choose a cleanup option or a smaller texture size/.test(await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''")));
  await setSelect('opt-resize', '2048'); // the oak texture is 1024 px: not a change
  await sleep(200);
  check('Create: a maximum above the current size does not enable Create', await disabled('#opt-preview'));
  // The old run removed unused data and lowered the oak texture to 512 px: automatic cleanup + resizing allowed to 512 px.
  await cleanup(true);
  await setSelect('opt-resize', '512');
  await sleep(300);
  check('Create: enabled once the plan really changes something, and the estimate (marked "~") already shows a smaller file', !(await disabled('#opt-preview')) && /^~-/.test(await estChange('fileBytes')) && (await evalJs("document.querySelectorAll('#opt-estimate [data-estimate]').length")) === 2, await estChange('fileBytes'));
  const brk = await evalJs("[...document.querySelectorAll('#opt-breakdown [data-part]')].map((d) => d.dataset.part + '=' + d.querySelector('dd').textContent.trim()).join(' ')");
  check('Breakdown: file size, unique embedded images and "Other model data" are shown before the run, and images + other equal the file size', /total=830\.0 KiB/.test(brk) && /images=/.test(brk) && /other=/.test(brk), brk);
  check('Estimate: labelled "Estimated ...", changed values carry "~", and a visible note says the real result is measured when the copy is created',
    (await text('#opt-estimate dt')) === 'Estimated texture data' && (await evalJs("(() => { const n = document.getElementById('opt-estimate-note'); const r = n?.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0 && /measured when you create/.test(n.textContent); })()")) === true
      && (await text('#opt-estimate [data-row="fileBytes"] dd')).trim().startsWith('~') && !(await exists('#opt-comparison')), await text('#opt-estimate [data-row="fileBytes"] dd'));
  const camBefore = await camera();
  await evalJs('window.__longTasks.length = 0');
  const t0 = Date.now();
  await click('#opt-preview');
  await waitOpt('done');
  const runMs = Date.now() - t0;
  await sleep(500);
  const longest = await evalJs('Math.max(0, ...window.__longTasks)');
  check('Create: "Copy ready \u2014 previewing optimized model" appears only after verification, and the copy is on screen', (await text('#opt-status')) === 'Copy ready \u2014 previewing optimized model' && /Optimized copy/.test(await text('#variant-label')), await text('#opt-status'));
  check('Context: while the copy is on screen the inspector says it describes the original and Export reads "Export original report"', (await text('#export-btn')) === 'Export original report' && /Findings for the original file/.test(await text('#inspector [data-context="original"]')) && !(await evalJs("document.getElementById('opt-estimate-note') !== null")), await text('#export-btn'));
  check('Compare: exactly one model rendered, the camera was not moved by the comparison', (await evalJs('window.__viewerDebug.modelCount()')) === 1 && (await camera()) === camBefore);
  const measuredRows = await evalJs('window.__optimizeDebug.comparison()');
  const sizeRow = measuredRows?.find((r) => r.id === 'bytes');
  const sizeChange = await rowChange('fileBytes');
  console.log(`measured file size row: ${JSON.stringify(sizeRow)}, strip change ${sizeChange}`);
  check('Compare: measured before/after rows (column "Optimized", none an estimate), a smaller file size with its change percent, preserved identities', (await text('#opt-column')) === 'Optimized' && (await evalJs("document.querySelectorAll('#opt-comparison tbody tr').length")) === 4 && (await evalJs("document.querySelectorAll('#opt-comparison [data-estimate]').length")) === 0 && sizeChange === '-46.3%' && sizeRow.original === '830.0 KiB' && sizeRow.optimized === '445.4 KiB' && !!sizeRow && (await evalJs('window.__optimizeDebug.semantics()')).every((c) => c.status !== 'changed'), `${JSON.stringify(sizeRow)} ${sizeChange}`);
  const headline = await text('#opt-result');
  check('Result: the dominant line is "Original size \u2192 Optimized size \u00b7 X% smaller" with the measured sizes', headline === '830.0 KiB \u2192 445.4 KiB \u00b7 46.3% smaller', headline);
  const proofItems = await evalJs(`[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.proof + ':' + li.dataset.status)`);
  check('Proof: parts, material slots, variants, geometry and validator are each "preserved", derived from the real verification', proofItems.join() === 'parts:preserved,materials:preserved,variants:preserved,geometry:preserved,validator:preserved', proofItems.join());
  const overlap = await evalJs(`(() => { const hit = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1; const t = document.querySelector('.strip__col--table').getBoundingClientRect(); return [...document.querySelectorAll('#opt-preview, #opt-download, #opt-status, #opt-proof, .strip__toggle')].filter((e) => e.getBoundingClientRect().width > 0 && hit(t, e.getBoundingClientRect())).map((e) => e.id || e.className); })()`);
  check('Layout 1440x900: the measured table does not overlap the actions, the status or the proof', overlap.length === 0, JSON.stringify(overlap));
  const clipped = await evalJs(`(() => { const s = document.getElementById('optimize-strip').getBoundingClientRect(); return [...document.querySelectorAll('#opt-comparison th, #opt-comparison td')].filter((c) => c.scrollWidth > c.clientWidth + 1 || c.getBoundingClientRect().right > s.right + 1).map((c) => c.textContent.trim().slice(0, 24)); })()`);
  check('Layout 1440x900: no figure of the measured table is cut off', clipped.length === 0, JSON.stringify(clipped));
  check('Compare: the seat and back fabric slots are still separate (equal values are not merged)', (await evalJs("window.__optimizeDebug.semantics().find((c) => c.id === 'material-identity')?.status")) === 'preserved');
  check('Compare: "Original preserved" badge, Original/Optimized toggle, Download and Discard are in the always-visible strip', /Original preserved/.test(await text('#opt-preserved')) && (await exists('#optimize-strip #opt-variant-original')) && (await exists('#optimize-strip #opt-download')) && !(await disabled('#opt-download')));
  check('Responsiveness: the main thread had no long task over 1.5 s during the whole preview-and-verify run', longest < 1500, `longest task ${longest} ms, whole run ${runMs} ms (software rendering)`);
  await shot('e2e-03-compare');
  await click('#opt-variant-original');
  await sleep(500);
  await shot('e2e-03-compare-original');
  check('Compare: the Original shows from the same camera (position, target, zoom, fov) as the Optimized copy', (await camera()) === camBefore);
  check('Context: with the Original on screen the labels return to normal', (await text('#export-btn')) === 'Export report' && !(await exists('#inspector [data-context="original"]')));
  check('Compare: switching to Original keeps the copy and its controls', /showing the original/.test(await text('#opt-status')) && !(await disabled('#opt-download')) && (await evalJs('window.__viewerDebug.modelCount()')) === 1);
  await click('#opt-variant-optimized');
  await sleep(300);
  // ==== 4. download -> reopen ===================================================================================================
  await click('#opt-download');
  await sleep(300);
  const dl = await downloadedBytes();
  check('Download: says "Download started" (it cannot know the file was saved), with the distinct file name', /^Download started: lounge-chair-optimized\.glb/.test(await toast()) && !/Saved/.test(await toast()), await toast());
  check('Download: the strip status says "Download started" and the "Original preserved" badge is still shown', (await text('#opt-status')) === 'Download started' && /Original preserved/.test(await text('#opt-preserved')), await text('#opt-status'));
  check('Download: the bytes are a smaller GLB with a distinct name', dl?.name === 'lounge-chair-optimized.glb' && dl.bytes.length > 1000 && dl.bytes.subarray(0, 4).toString('latin1') === 'glTF', `${dl?.name} ${dl?.bytes.length} bytes`);
  console.log(`downloaded ${dl?.name} ${dl?.bytes.length} bytes (previous expectation 468916)`);
  check('Download: the file size equals the measured optimized size the strip showed', !!sizeRow && !!dl && sizeRow.optimized === fmtBytes(dl.bytes.length), `${sizeRow?.optimized} vs ${dl?.bytes.length}`);
  const reopen = write('lounge-chair-optimized.glb', dl.bytes);
  await chooseFile(reopen);
  await loaded();
  check('Reopen: the exported GLB loads, is re-inspected, and has no errors or warnings', /lounge-chair-optimized\.glb/.test(await text('#file-name')) && (await stat('errors')) === 0 && (await stat('warnings')) === 0);
  check('Reopen: opening another file removed the previous copy, its URLs and workers', (await live()) === '0,0,0,1', await live());
  await shot('e2e-04-reopened');

  // ==== 5. repeated creation =====================================================================================================
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await cleanup(true);
  for (const size of [512, 256, 128]) {
    await setMax(0, size);
    await click('#opt-preview');
    await waitOpt('done');
    await sleep(300);
  }
  check('Repeat: three creations in a row end with one verified copy on screen and nothing left over', (await text('#opt-status')) === 'Copy ready \u2014 previewing optimized model' && (await live()) === '0,0,0,1', await live());
  check('Repeat: the latest copy is the one shown (oak at 128 px)', /1024 \u00d7 1024 to 128 \u00d7 128/.test(await text('[data-texture="0"] .opt-result')), await text('[data-texture="0"] .opt-result'));

  // ==== 5b. fit to a file-size budget =============================================================================================
  // The lounge chair is 830.0 KiB. Its textures reach 1024 px, so the budget candidates are: cleanup only, then 512 px.
  await setSelect('opt-resize', 'keep');
  await setBox('opt-budget', true);
  await setSelect('opt-budget-floor', '512');
  await setField('opt-budget-max', '0.5');
  await sleep(300);
  check('Budget: the controls name "Maximum file size (MiB)" and "Lowest allowed texture resolution", warn that resolution loses detail, and replace the plain resolution select', /Maximum file size \(MiB\)/.test(await text('#optimize-strip')) && /Lowest allowed texture resolution/.test(await text('#optimize-strip')) && /loses detail/.test(await text('#opt-budget-note')) && !(await exists('#opt-resize')) && !(await disabled('#opt-preview')));
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  const metTarget = await text('#opt-target');
  const metDl = await (async () => { await click('#opt-download'); await sleep(300); return downloadedBytes(); })();
  check('Budget (reached by resizing): cleanup alone was not enough, the first verified copy under 0.5 MiB was kept, and the target is stated as met', /^Target 512\.0 KiB met$/.test(metTarget) && /Attempt 1, .*verified, [\d.]+ KiB\./.test(await text('#opt-explain')) && /Attempt 2, .*512 px: verified, 445\.4 KiB \(meets the target\)/.test(await text('#opt-explain')) && metDl.bytes.length <= 524288, `${metTarget} | ${metDl?.bytes.length} bytes`);
  check('Budget: it stopped at the first acceptable candidate and nothing is left over (one copy on screen, no workers)', !/Attempt 3/.test(await text('#opt-explain')) && (await evalJs('window.__optimizeDebug.liveWorkers() + "," + window.__optimizeDebug.resource()')) === '0,0' && (await evalJs('window.__viewerDebug.modelCount()')) === 1, await live());
  await setField('opt-budget-max', '2');
  await sleep(300);
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'budget run with a target the file already meets', 60000);
  await sleep(300);
  check('Budget (met without resizing): the 2 MiB target is met by cleanup alone; no texture was resized', /met|already meets/.test(await text('#opt-target')) && !/Attempt 2/.test(await text('#opt-explain')) && !/resized/.test(await text('#opt-explain')), `${await text('#opt-target')} | ${(await text('#opt-explain')).slice(0, 160)}`);
  await setField('opt-budget-max', '0.05');
  await sleep(300);
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'budget run with an impossible target', 60000);
  await sleep(300);
  const missed = await text('#opt-target');
  const missedDl = await evalJs("document.getElementById('opt-download').disabled");
  check('Budget (impossible target): the target is stated as NOT met, the smallest verified copy is shown with its measured saving, and the limit is explained',
    /^Target 51\.2 KiB not met\. This is the smallest verified copy that was made\.$/.test(missed) && /smaller$/.test(await text('#opt-result')) && missedDl === false && /Target 51\.2 KiB not met/.test(await text('#opt-explain')) && /lowest resolution you allowed \(512 px\)|Other model data alone/.test(await text('#opt-explain')), `${missed} | ${await text('#opt-result')}`);
  check('Budget (impossible target): geometry reduction is NOT claimed as the reason (Other model data is small here)', !/Reducing geometry|simplif/i.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 220));
  await shot('e2e-05-budget-missed');
  await setBox('opt-budget', false);
  await sleep(200);

  // ==== 5c. closing round (review F1, F2, F4) ====================================================================================
  // F1: a file that is already under the target must not lose resolution. The input is a file this very app produced and
  // downloaded (cleanup only), re-opened byte for byte.
  const jobs = () => evalJs("typeof window.__optimizeDebug.resizeJobs === 'function' ? window.__optimizeDebug.resizeJobs() : null");
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await cleanup(true);
  await setSelect('opt-resize', 'keep');
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  await click('#opt-download');
  await sleep(300);
  const cleaned = await downloadedBytes();
  const cleanedPath = write('lounge-chair-cleaned.glb', cleaned.bytes);
  check('Closing: cleanup alone (resolution kept) downloads a smaller verified GLB, and the file on disk is byte-identical to the download', cleaned.bytes.length < 849924 && sha(readFileSync(cleanedPath)) === sha(cleaned.bytes), `${cleaned.bytes.length} bytes`);
  await chooseFile(cleanedPath);
  await loaded();
  check('Closing: the downloaded file is re-opened exactly as saved (name and size shown)', /lounge-chair-cleaned\.glb/.test(await text('#file-name')) && (await text('#file-size')).length > 0, await text('#file-name'));
  await setBox('opt-budget', true);
  await setField('opt-budget-max', '1');
  await setSelect('opt-budget-floor', '512');
  await sleep(300);
  const jobsBefore = await jobs();
  check('Closing F1: with an already-clean file, a 1 MiB target and 512 px allowed, Create is available', !(await disabled('#opt-preview')));
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'F1 run finished', 60000);
  await sleep(300);
  const jobsAfter = await jobs();
  check('Closing F1: the original is kept ("Original already meets the target"); no copy, no texture resized', (await optState()) === 'unchanged' && (await text('#opt-status')) === 'Original already meets the target' && /^Original already meets the target/.test(await text('#opt-target')) && (await disabled('#opt-download')), `${await optState()} | ${await text('#opt-status')} | ${await text('#opt-target')}`);
  check('Closing F1: no resize job was ever sent to a worker, and nothing is left running', jobsBefore === null || jobsAfter === jobsBefore, `resize jobs before ${jobsBefore}, after ${jobsAfter}`);
  check('Closing F1: the explanation says no detail was lost and why the cleanup copy was not used', /no texture detail was lost|no detail was lost/i.test(await text('#opt-explain')) && /Attempt 1/.test(await text('#opt-explain')) && !/Attempt 2/.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 260));
  check('Closing F1: the viewer still shows the one original model', (await evalJs('window.__viewerDebug.modelCount()')) === 1 && (await evalJs("document.getElementById('variant-label').hidden")) === true);
  await shot('e2e-05c-original-meets-target');

  // F2: both cleanup switches off. The budget must still be usable when resizing is allowed and needed.
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await cleanup(false);
  await setBox('opt-budget', true);
  await setField('opt-budget-max', '0.5');
  await setSelect('opt-budget-floor', '512');
  await sleep(300);
  check('Closing F2: cleanup off + a budget that allows resizing: Create is available', !(await disabled('#opt-preview')), await text('#opt-preview-why'));
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(400);
  const f2dl = await (async () => { await click('#opt-download'); await sleep(300); return downloadedBytes(); })();
  check('Closing F2: the cleanup-only attempt was skipped without operations, the resize attempt was verified, the target is met', /Attempt 1, .*skipped: Cleanup is switched off/.test(await text('#opt-explain')) && /Attempt 2, .*512 px: verified/.test(await text('#opt-explain')) && /^Target 512\.0 KiB met$/.test(await text('#opt-target')) && f2dl.bytes.length <= 524288, `${await text('#opt-target')} | ${f2dl?.bytes.length} bytes`);
  check('Closing F2: cleanup was NOT silently switched back on (both switches still off, ghost-data text says so)', (await evalJs("!document.getElementById('opt-dedup').checked && !document.getElementById('opt-prune').checked")) === true && /Cleanup is off/.test(await text('.strip__sub')), await text('.strip__sub'));
  check('Closing F2: the preservation proof of that copy is derived from the real comparison (all preserved)', (await evalJs("[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.status).join()")) === 'preserved,preserved,preserved,preserved,preserved');
  // original already meets the target + cleanup off: nothing to do, nothing resized
  const j0 = await jobs();
  await setField('opt-budget-max', '2');
  await sleep(300);
  await click('#opt-preview');
  await until(async () => (await optState()) === 'unchanged', 'F2 original meets target', 30000);
  await sleep(200);
  check('Closing F2: cleanup off and the original already meets the target: it is kept and nothing is resized', (await text('#opt-status')) === 'Original already meets the target' && (j0 === null || (await jobs()) === j0) && (await live()).startsWith('0,0'), await text('#opt-status'));
  // cleanup off + no resizing allowed
  await setSelect('opt-budget-floor', 'keep');
  await setField('opt-budget-max', '0.3');
  await sleep(300);
  check('Closing F2: cleanup off and resizing not allowed: Create is disabled and the reason names both', (await disabled('#opt-preview')) && /cleanup is off and resizing is not allowed/i.test(await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''")), await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''"));
  // cleanup off + the lowest allowed resolution equals the largest texture: nothing could be resized
  await setSelect('opt-budget-floor', '1024');
  await sleep(300);
  check('Closing F2: cleanup off and every texture already at the lowest allowed resolution: disabled, with that reason', (await disabled('#opt-preview')) && /no texture is larger than the lowest allowed resolution \(1024 px\)/i.test(await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''")));
  // F4: a missed target whose cause is "no texture is above the allowed resolution" says so (and does not blame geometry)
  await cleanup(true);
  await setField('opt-budget-max', '0.05');
  await sleep(300);
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  check('Closing F4: a target missed because every texture is already at the allowed resolution says exactly that, and does not blame geometry', /Target 51\.2 KiB not met/.test(await text('#opt-target')) && /Every texture is already at or below the lowest resolution you allowed \(1024 px\)/.test(await text('#opt-explain')) && !/geometry/i.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 300));
  await shot('e2e-05c-missed-no-reduction');
  await setBox('opt-budget', false);
  await cleanup(true);
  await sleep(200);

  // ==== 6. cancellation ===========================================================================================================
  await setMax(0, 64);
  await evalJs("document.getElementById('opt-preview').click(); setTimeout(() => document.getElementById('opt-cancel')?.click(), 30);");
  await waitOpt('cancelled', 20000);
  await sleep(300);
  check('Cancel: the run stops, nothing is kept, no stale copy is shown, and every worker is gone', /Cancelled/.test(await text('#opt-status')) && (await live()) === '0,0,0,1' && (await evalJs("document.getElementById('variant-label').hidden")), await live());
  check('Cancel: focus is not lost (it is on Preview or the status line)', ['opt-preview', 'opt-status'].includes(await evalJs('document.activeElement?.id')));

  // ==== 7. rejected output (the copy is tampered with after the worker made it) ===============================================
  await evalJs('window.__tamper = true');
  await setMax(0, 256);
  await click('#opt-preview');
  await waitOpt('done');
  await evalJs('window.__tamper = false');
  await sleep(300);
  check('Rejected: verification catches the changed node name and says why; the copy is not put on screen', /failed verification.*Node names and hierarchy changed/.test(await text('#opt-status')) && !/Optimized copy/.test(await text('#variant-label')), await text('#opt-status'));
  const before = (await evalJs('window.__downloads.length'));
  check('Rejected: the Download button is disabled', await disabled('#opt-download'));
  await evalJs('window.__optimizeDebug.forceDownload()');
  await sleep(200);
  check('Rejected: forcing the download path anyway creates no file and no Blob URL (enforced by the session)', (await evalJs('window.__downloads.length')) === before && (await evalJs('window.__optimizeDebug.liveUrls()')) === 0 && /cannot be downloaded/.test(await toast()), await toast());
  await ensureAdvanced();
  if (!(await disabled('#opt-discard'))) await click('#opt-discard');

  // ==== 8. skipped resizing -> "No changes made" ===================================================================================
  await chooseFile(skipPath);
  await loaded();
  await cleanup(false); // this step tests resizing alone
  await setSelect('opt-resize', 'keep');
  await setMax(0, 32);
  await sleep(200);
  const startOk = !(await disabled('#opt-preview'));
  await click('#opt-preview');
  await until(async () => !['running', 'idle'].includes(await optState()), 'optimize finished', 30000).catch(() => undefined);
  console.log(`skip step: start enabled ${startOk}, state ${await optState()}, status ${await text('#opt-status')}`);
  check('Skipped: every resize safely skipped shows "No changes made" with the reason, not a selection error', /^No changes made/.test(await text('#opt-status')) && /transparency/.test(await text('#opt-reasons')) && !/No operation was selected/.test(await text('#optimize-strip')), await text('#opt-reasons'));
  check('Skipped: no copy, no download, nothing left over', (await disabled('#opt-download')) && (await live()) === '0,0,0,1', await live());

  // ==== 9. malformed inputs ===========================================================================================================
  const results = {};
  for (const [name, path] of Object.entries(malformed)) {
    await chooseFile(path);
    await until(async () => ['invalid', 'rejected', 'error'].includes(await attr('state')), `${name} refused`, 20000);
    results[name] = await attr('state');
  }
  check('Malformed: random bytes and a truncated header are invalid; an accessor bomb and a hidden cycle are rejected before the loader', results.random === 'invalid' && results.truncated === 'invalid' && results.accessorBomb === 'rejected' && results.hiddenCycle === 'rejected', JSON.stringify(results));
  check('Malformed: the overlay names the safety limits that refused them', /maxNodeDepth/.test(await text('#viewer-overlay')));
  check('Malformed: the page is still responsive afterwards', (await evalJs('new Promise((r) => requestAnimationFrame(() => r(true)))')) === true);
  await shot('e2e-09-malformed');

  // ==== 10. responsive layouts with the strip and Advanced open ==================================================================================
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await ensureAdvanced();
  for (const [w, h] of [[1440, 900], [1024, 600], [390, 844]]) {
    await setView(w, h);
    if (w < 900) await click('#mtab-viewer');
    await sleep(500);
    const lay = await evalJs(`(() => {
      const strip = document.getElementById('optimize-strip');
      const preview = document.getElementById('opt-preview'); preview.scrollIntoView({ block: 'nearest' });
      const pr = preview.getBoundingClientRect(), sr = strip.getBoundingClientRect();
      const vp = document.getElementById('viewer-pane').getBoundingClientRect();
      return { previewVisible: pr.width > 0 && pr.height > 0 && pr.left >= -1 && pr.right <= innerWidth + 1 && pr.top >= -1 && pr.bottom <= innerHeight + 1, stripW: Math.round(sr.width), viewerH: Math.round(vp.height), sideways: document.scrollingElement.scrollWidth > innerWidth + 1 };
    })()`);
    check(`Layout ${w}x${h}: with Advanced open the Preview button is reachable, the viewer keeps its space, no sideways scroll`, lay.previewVisible && lay.stripW > 0 && !lay.sideways && lay.viewerH >= (w < 900 ? 340 : 240), JSON.stringify(lay));
    await evalJs('window.scrollTo(0, 0)');
    await shot(`e2e-10-layout-${w}x${h}`);
    if (w < 500) {
      // Mobile flow, part 1: the strip is reachable by scrolling, its columns stack, and nothing scrolls sideways.
      const stripLay = await evalJs(`(() => {
        const strip = document.getElementById('optimize-strip'); strip.scrollIntoView({ block: 'start' });
        const inView = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1; };
        const cols = [...strip.querySelectorAll('.strip__main > .strip__col')].map((c) => c.getBoundingClientRect());
        const stacked = cols.length >= 2 && cols.every((c, i) => Math.abs(c.left - cols[0].left) <= 1 && (i === 0 || c.top >= cols[i - 1].bottom - 1));
        const se = document.scrollingElement;
        return { preview: inView(document.getElementById('opt-preview')), download: inView(document.getElementById('opt-download')), stacked, cols: cols.length, sideways: se.scrollWidth > innerWidth + 1 || strip.scrollWidth > strip.clientWidth + 1 };
      })()`);
      check(`Mobile ${w}x${h}: the optimize strip scrolls into view, Preview and Download are within the width, its columns stack, no sideways scroll`, stripLay.preview && stripLay.download && stripLay.stacked && !stripLay.sideways, JSON.stringify(stripLay));
      const tableLay = await evalJs(`(() => {
        const strip = document.getElementById('optimize-strip'), table = document.querySelector('.strip__col--table');
        const sr = strip.getBoundingClientRect(), tr = table.getBoundingClientRect();
        const cells = [...table.querySelectorAll('dt, dd')];
        const bad = cells.filter((c) => { const r = c.getBoundingClientRect(); return r.right > sr.right + 1 || r.right > tr.right + 1 || r.left < sr.left - 1 || c.scrollWidth > c.clientWidth + 1; }).map((c) => c.textContent.trim().slice(0, 20));
        return { cells: cells.length, bad, tableRight: Math.round(tr.right), stripRight: Math.round(sr.right) };
      })()`);
      check(`Mobile ${w}x${h}: every figure of the size breakdown and estimate is fully inside the strip (nothing is clipped)`, tableLay.cells >= 8 && tableLay.bad.length === 0, JSON.stringify(tableLay));
      await shot(`e2e-10-strip-${w}x${h}`);
      await evalJs('window.scrollTo(0, 0)');
      await click('#mtab-inspector');
      await sleep(400);
      const acts = await evalJs(`(() => [...document.querySelectorAll('.finding [data-act="locate"], .finding [data-act="resize-options"], .finding [data-act="inspect-normals"]')].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right <= innerWidth + 1; }).length)()`);
      const toggles = await evalJs(`[...document.querySelectorAll('.finding__toggle')].filter((b) => b.getBoundingClientRect().width > 0).length`);
      check(`Layout ${w}x${h}: the Findings tab still shows card actions and Details toggles`, acts >= 1 && toggles >= 1, `${acts} action buttons, ${toggles} Details toggles`);
      await shot(`e2e-10-findings-${w}x${h}`);
      // Mobile flow, part 2: "Locate object" on a Findings card returns to the viewer with the target selected.
      await evalJs("document.getElementById('clear-selection-btn')?.click()");
      await evalJs(`document.querySelector('.finding [data-act="locate"]').click()`);
      await sleep(900);
      const back = await evalJs(`({ tab: document.querySelector('.workspace').dataset.mobileTab, shown: (() => { const r = document.getElementById('viewer-pane').getBoundingClientRect(); return r.width > 0 && r.height > 0; })(), label: document.getElementById('selection-label').innerText })`);
      check(`Mobile ${w}x${h}: "Locate object" on the Findings tab switches back to the viewer with the target selected`, back.tab === 'viewer' && back.shown && /^Selected:/.test(back.label), JSON.stringify(back));
      await evalJs('window.scrollTo(0, 0)');
      await shot(`e2e-10-located-${w}x${h}`);
      await click('#clear-selection-btn');
      await click('#mtab-viewer');
    }
  }
  await setView(1440, 900);

  // ==== 11. no working 3D view: nothing claims that the copy is on screen ======================================================
  // WebGL is made unavailable for the page (getContext returns null for webgl), as in a browser without it.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (type, ...a) { if (/webgl/i.test(String(type))) return null; return g.call(this, type, ...a); }; })()` });
  await expecting('no-webgl', [/WebGL|webgl|context/i], async () => {
    await loadPage();
    await setView(1440, 900);
    await click('#samples-menu > summary');
    await click('[data-sample="lounge-chair.glb"]');
    await loaded();
    await waitResize();
    await cleanup(true);
    await setSelect('opt-resize', '512');
    await sleep(300);
    await click('#opt-preview');
    await waitOpt('done');
    await sleep(500);
  });
  const bodyText = await evalJs('document.body.innerText');
  check('No 3D view: the overlay says the preview is unavailable, the checks and the optimization still ran', /3D preview unavailable/.test(await text('#viewer-overlay')) && (await optState()) === 'done');
  check('No 3D view: the strip says the copy is verified but NOT shown, and nothing says "Showing: Optimized copy" or "on screen"', /verified\. The 3D preview is not available in this browser, so the copy is not shown/.test(await text('#opt-status')) && (await evalJs("document.getElementById('variant-label').hidden")) === true && !/Showing: Optimized copy|copy on screen|previewing optimized/.test(bodyText), (await text('#opt-status')).slice(0, 160));
  check('No 3D view: the inspector carries no "optimized copy on screen" note and Export stays "Export report"', !(await exists('#inspector [data-context="original"]')) && (await text('#export-btn')) === 'Export report', await text('#export-btn'));
  check('No 3D view: the verified copy can still be downloaded', !(await disabled('#opt-download')));
  await click('#opt-download');
  await sleep(300);
  const noGlDl = await downloadedBytes();
  check('No 3D view: the download is the verified copy (smaller than the 830.0 KiB original)', noGlDl?.name === 'lounge-chair-optimized.glb' && noGlDl.bytes.length < 849924, `${noGlDl?.bytes.length}`);
  await shot('e2e-11-no-webgl');

  // ==== whole session ==================================================================================================================
  const foreign = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:') && !u.startsWith('ws://127.0.0.1') && !u.endsWith('/control'));
  check('Network: every request stayed on the app origin; the canary received nothing', foreign.length === 0 && canaryHits.length === 0, foreign.join(', '));
  check('Console: no unexpected errors, exceptions or CSP violations during the whole run', unexpected.length === 0, unexpected.slice(0, 3).join(' | '));
} });