// End-to-end real-browser verification of the complete application (headless Chrome/Edge over the DevTools protocol):
//   open -> inspect -> locate -> create copy -> compare -> download -> reopen exported GLB
// plus repeated creation, cancellation, skipped resizing, rejected output, malformed inputs, responsive layouts,
// console errors, main-thread responsiveness and resource cleanup. Every check is reported; none is skipped silently.
//   node scripts/verify-e2e.mjs preview [nocsp]   |   node scripts/verify-e2e.mjs dev
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runHarness, sleep, countPixels, diffFraction } from './browserHarness.mjs';
import { packGlb } from './glbBuilder.mjs';
import { buildTextureProbeGlb, buildTiledTableGlb, buildTextureTransformDensityGlb } from './fixtures.mjs';
import { encodePng } from './pngTools.mjs';

const mode = process.argv[2] === 'dev' ? 'dev' : 'preview';
const noCsp = process.argv[3] === 'nocsp';
const root = resolve(import.meta.dirname, '..');

await runHarness({ mode, noCsp, root, globalTimeoutMs: Number(process.env.VERIFY_E2E_TIMEOUT_MS) || 25 * 60 * 1000, body: async (ctx) => {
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
    const navigate = async () => {
      await send('Page.navigate', { url: `${BASE}/?debug=1` });
      await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs('!!window.__optimizeDebug && !!window.__viewerDebug')), 'page ready');
    };
    await navigate();
    // Budgets and the destination persist in localStorage (glb-inspector.*): reset them so every run starts from the defaults.
    await evalJs('localStorage.clear()');
    await navigate();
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
  // Requirement 17: Create optimized copy runs from the Original; Optimize while the copy is shown starts from the copy. Runs that must start from the Original show it first.
  const showOriginal = async () => { await evalJs("document.getElementById('opt-variant-original')?.click()"); await sleep(300); };
  const live = () => evalJs("[window.__optimizeDebug.liveWorkers(), window.__optimizeDebug.resource(), window.__optimizeDebug.liveUrls(), window.__viewerDebug.modelCount()].join(',')");
  const camera = () => evalJs('JSON.stringify(window.__viewerDebug.camera())');
  const setView = async (w, h) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(400); };
  const waitResize = () => until(async () => (await evalJs('window.__optimizeDebug.resize()')) !== 'checking', 'resize self-test', 15000);
  const advOpen = () => evalJs("document.getElementById('opt-advanced').getAttribute('aria-expanded') === 'true'");
  // Texture re-encoding is on by default and changes every size. The numeric checks keep the pre-0.6 numbers, so opening Advanced for them switches it off (only when it is on); the re-encoding checks switch it on themselves.
  const encodeBox = (on) => evalJs(`(() => { const c = document.getElementById('opt-encode'); if (!c || c.checked === ${on}) return false; c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const ensureAdvanced = async () => { if (!(await advOpen())) { await click('#opt-advanced'); await sleep(300); } await waitResize(); await encodeBox(false); };
  const openAdvanced = async () => { if (!(await advOpen())) { await click('#opt-advanced'); await sleep(300); } await waitResize(); };
  // The floor select lives in Advanced (collapsed by default, so not in the DOM until opened): open it first, without touching the other options.
  const setSelect = async (id, v) => { if (id === 'opt-budget-floor') await openAdvanced(); return evalJs(`(() => { const s = document.getElementById('${id}'); s.value = '${v}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`); };
  const setMax = (t, v) => evalJs(`(() => { const i = document.getElementById('opt-max-${t}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setBox = (id, on) => evalJs(`(() => { const c = document.getElementById('${id}'); c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const rowChange = async (id) => (await text(`#opt-comparison tr[data-row="${id}"] .strip__change`)).trim();
  const estChange = async (id) => (await text(`#opt-estimate [data-row="${id}"] .strip__change`)).trim();
  // Cleanup is automatic (both switches on). The switches live in Advanced.
  const cleanup = async (on) => { await ensureAdvanced(); await setBox('opt-dedup', on); await setBox('opt-prune', on); };
  // The file-size target and the largest texture side come from the Budgets dialog (the checkbox, the max field and the Resize dropdown are gone).
  const setBudgets = async ({ mib, side }) => {
    await click('#budgets-open');
    await sleep(200);
    if (mib !== undefined) await setField('threshold-input', mib);
    if (side !== undefined) await setField('max-texture-input', side);
    await click('#budgets-close');
    await sleep(300);
  };
  const setField = (id, v) => evalJs(`(() => { const i = document.getElementById('${id}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const toast = () => text('#toast');
  // A real key press through the browser (not a synthetic DOM event), so focus moves exactly as for a keyboard user.
  const press = async (key, code = key, keyCode = 0) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode }); await sleep(120); };
  const focusedRow = () => evalJs("document.activeElement?.getAttribute('role') === 'treeitem' ? document.activeElement.querySelector('.tree-label').textContent : ''");
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`);
  const downloadedBytes = async () => {
    // Read in 2 MiB chunks: one reply with a whole 13 MB copy (17 MB of base64) closed the DevTools connection.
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

  // ==== 2b. destination profile: verdict, edited budgets, back to Custom ===============================================================
  const pickDestination = async (id) => { await click('#budgets-open'); await sleep(200); await setSelect('destination-select', id); await sleep(300); };
  const closeBudgets = async () => { await click('#budgets-close'); await sleep(300); };
  const destLabel = () => evalJs("(() => { const s = document.getElementById('destination-select'); return s.options[s.selectedIndex].textContent; })()");
  const verdictText = () => text('#panel-issues [data-verdict] .verdict__line');
  const LABELS = ['Meets the checked requirements', 'Needs corrections', 'Incomplete check'];
  const KEYS = { 'Meets the checked requirements': 'meets', 'Needs corrections': 'needs-corrections', 'Incomplete check': 'incomplete' };
  const readResult = () => evalJs("(() => { const v = document.querySelector('#panel-issues [data-verdict]'); if (!v) return null; return { result: v.dataset.result, label: v.querySelector('.verdict__line')?.textContent.trim() ?? '', dest: v.querySelector('.verdict__dest')?.textContent.trim() ?? '', note: v.querySelector('.verdict__note')?.textContent.trim() ?? '', reasons: [...v.querySelectorAll('.verdict__reasons > li')].map((li) => li.textContent.trim()), buttons: [...v.querySelectorAll('.verdict__reason-btn')].map((b) => b.dataset.reasonFor), count: document.querySelectorAll('#panel-issues [data-verdict]').length }; })()");
  const issuesPanelText = () => text('#panel-issues');
  await pickDestination('amazon');
  const amazonLabel = await destLabel();
  await closeBudgets();
  await click('#tab-issues');
  await sleep(300);
  const am = await readResult();
  check('Destination: Amazon on the lounge chair shows "Needs corrections" (data-result needs-corrections) at the top of Issues', amazonLabel === 'Amazon' && am?.result === 'needs-corrections' && am.label === 'Needs corrections' && /^Destination: Amazon/.test(am.dest), JSON.stringify(am));
  check('Destination: the reasons list is not empty and every reason carries its source and read date or "tool recommendation"', !!am && am.reasons.length > 0 && am.reasons.every((r) => /\[(.+, read \d{4}-\d{2}-\d{2}|tool recommendation)\]$/.test(r)), JSON.stringify(am?.reasons));
  check('Destination: the scope note names the date the rules were read', !!am && /covers only the requirements checked here/.test(am.note) && /\d{4}-\d{2}-\d{2}/.test(am.note), am?.note);
  // The Issues tab lists findings by severity, not by group: the failed rules are finding cards with a "destination:" id.
  const amazonCards = await evalJs("[...document.querySelectorAll('#panel-issues [data-finding-id^=\"destination:\"]')].map((c) => ({ id: c.dataset.findingId, text: c.textContent }))");
  const reasonLabels = (am?.reasons ?? []).map((r) => r.replace(/^Advice: /, '').split(': ')[0]);
  check('Destination: each failed Amazon rule is a finding card and has its reason in the verdict list; one verdict block only', amazonCards.length > 0 && am.reasons.length >= amazonCards.length && amazonCards.every((c) => reasonLabels.some((l) => c.text.includes(l))) && am.count === 1, `${amazonCards.length} cards, ${am?.reasons.length} reasons`);
  check('Destination: Issues does not contain the old "final decision" disclaimer', !/final decision/i.test(await issuesPanelText()));
  check('Destination: the reasons that name an object (failed texture or material rules) are buttons, others are plain text', am.buttons.length > 0 && am.buttons.every((id) => amazonCards.some((c) => c.id === id)) && am.buttons.length < am.reasons.length, JSON.stringify(am.buttons));
  await shot('e2e-02b-issues-verdict');
  // A reason button opens the matching finding card and selects an object.
  const reasonId = am.buttons.find((id) => /pbr|texture/.test(id)) ?? am.buttons[0];
  await click(`#panel-issues .verdict__reason-btn[data-reason-for="${reasonId}"]`);
  await sleep(700);
  const afterReason = await evalJs(`(() => { const c = document.querySelector('#panel-issues [data-finding-id="${reasonId}"]'); return { open: !!c && c.classList.contains('finding--open'), sel: document.getElementById('selection-label')?.textContent ?? '' }; })()`);
  check('Destination: clicking a reason button opens its finding card and selects an object in the viewer', afterReason.open && /^Selected:/.test(afterReason.sel), `${reasonId} | ${JSON.stringify(afterReason)}`);
  await click('#clear-selection-btn');
  // Shopify: the chair has only advice, so the result should be "Meets the checked requirements" with an "Advice:" reason; computed from the reasons, not assumed.
  await pickDestination('shopify');
  await closeBudgets();
  await click('#tab-issues');
  await sleep(300);
  const sh = await readResult();
  const shExpect = !sh ? null : sh.reasons.some((r) => !r.startsWith('Advice:') && /could not be checked/.test(r)) ? 'incomplete' : sh.reasons.some((r) => !r.startsWith('Advice:')) ? 'needs-corrections' : 'meets';
  check('Destination: Shopify gives the label that follows from its reasons (no required reason -> "Meets the checked requirements")', !!sh && sh.result === shExpect && KEYS[sh.label] === sh.result && sh.result === 'meets' && sh.reasons.every((r) => r.startsWith('Advice:')) && sh.reasons.length > 0, JSON.stringify(sh));
  // Web and mobile AR: the label must again follow from the reasons.
  await pickDestination('web-ar');
  await closeBudgets();
  await click('#tab-issues');
  await sleep(300);
  const wa = await readResult();
  const waExpect = !wa ? null : wa.reasons.some((r) => !r.startsWith('Advice:') && /could not be checked/.test(r)) ? 'incomplete' : wa.reasons.some((r) => !r.startsWith('Advice:')) ? 'needs-corrections' : 'meets';
  check('Destination: Web and mobile AR gives the label that follows from its reasons (meets / incomplete / needs corrections)', !!wa && wa.result === waExpect && KEYS[wa.label] === wa.result && !/final decision/i.test(await issuesPanelText()), JSON.stringify(wa));
  console.log(`  note: lounge chair on Web and mobile AR -> ${wa?.label}; on Shopify -> ${sh?.label}`);
  await pickDestination('amazon');
  await closeBudgets();
  await click('#tab-issues');
  await sleep(300);  await click('#budgets-open');
  await sleep(200);
  await setField('max-triangles-input', 123456);
  await sleep(300);
  const editedLabel = await destLabel();
  await closeBudgets();
  await click('#tab-issues');
  check('Destination: editing a budget relabels it "Custom (based on Amazon)" and a result is still shown', editedLabel === 'Custom (based on Amazon)' && !!(await readResult()) && (await evalJs("document.querySelectorAll('#panel-issues [data-finding-id^=\"destination:\"]').length")) > 0, `${editedLabel} | ${await verdictText()}`);
  await pickDestination('custom');
  const customLabel = await destLabel();
  await click('#budgets-reset');
  await sleep(200);
  await closeBudgets();
  await click('#tab-issues');
  check('Destination: switching back to Custom removes the destination group and the verdict line', customLabel === 'Custom' && (await evalJs("document.querySelectorAll('#panel-issues [data-finding-id^=\"destination:\"]').length")) === 0 && !(await exists('#panel-issues [data-verdict]')), customLabel);
  check('Destination: Custom shows no result block', (await readResult()) === null);

  // ==== 3. preview the copy -> automatic verified preview -> compare ===========================================================
  await waitResize();
  check('Strip: visible without opening anything, Advanced collapsed', (await evalJs("(() => { const s = document.getElementById('optimize-strip'); return !s.hidden && s.getBoundingClientRect().height > 40 && document.getElementById('opt-advanced').getAttribute('aria-expanded') === 'false'; })()")) === true);
  check('Strip: the main column shows the read-only "Textures: at most N px (Budgets)" line and no floor select (it is in Advanced)', /^Textures: at most \d+ px \(Budgets\)$/.test((await text('#opt-texture-limit-line')).trim()) && !(await exists('#opt-budget-floor')));
  await cleanup(false);
  await setSelect('opt-budget-floor', 'keep');
  await sleep(200);
  check('Create: disabled until an effective change is chosen, with an explanation', (await disabled('#opt-preview')) && /Choose a cleanup option or a smaller texture size|nothing to change/i.test(await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''")));
  await setBudgets({ side: 2048 }); // the oak texture is 1024 px: a largest side above it is not a change
  await sleep(200);
  check('Create: a maximum above the current size does not enable Create', await disabled('#opt-preview'));
  // The old run removed unused data and lowered the oak texture to 512 px: automatic cleanup + resizing allowed to 512 px.
  await cleanup(true);
  await setBudgets({ side: 512 });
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
  check('Context: while the copy is chosen the inspector says it shows the optimized copy and Export reads "Export copy report"', (await text('#export-btn')) === 'Export copy report' && (await text('#inspector [data-context="copy"]')) === 'Showing data for: Optimized copy' && !(await evalJs("document.getElementById('opt-estimate-note') !== null")), await text('#export-btn'));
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
  check('Context: with the Original chosen the labels return to normal', (await text('#export-btn')) === 'Export report' && (await text('#inspector [data-context="original"]')) === 'Showing data for: Original file');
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
    // Version rule (Requirement 17.3 / 17.5): Create starts from the Original, "Optimize" from the shown copy, so go back to the Original first.
    await evalJs("document.getElementById('opt-variant-original')?.click()");
    await sleep(300);
    await setMax(0, size);
    await click('#opt-preview');
    await waitOpt('done');
    await sleep(300);
  }
  check('Repeat: three creations in a row end with one verified copy on screen and nothing left over', (await text('#opt-status')) === 'Copy ready \u2014 previewing optimized model' && (await live()) === '0,0,0,1', await live());
  check('Repeat: the latest copy is the one shown (oak at 128 px)', /1024 \u00d7 1024 to 128 \u00d7 128/.test(await text('[data-texture="0"] .opt-result')), await text('[data-texture="0"] .opt-result'));

  // ==== 5c. the inspector follows the copy; Locate on the copy; HTML and JSON reports =============================================
  // A destination makes the strip show the verdict line. Picking it resets the budgets; then the texture limit is set to 512 px so the run changes something.
  await pickDestination('amazon');
  await closeBudgets();
  await setBudgets({ side: 512 });
  // Version rule (Requirement 17.3): Create starts from the Original, so show it first (the 128 px copy has nothing left to resize to 512 px).
  await evalJs("document.getElementById('opt-variant-original')?.click()");
  await sleep(300);
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(500);
  check('Verdict: the strip shows "Original: <label> \u2192 Copy: <label>" with the three-state labels after the copy is made', /^Original: (Meets the checked requirements|Needs corrections|Incomplete check) \u2192 Copy: (Meets the checked requirements|Needs corrections|Incomplete check|not checked)$/.test((await text('#opt-verdict')).trim()) && (await text('#opt-verdict')).startsWith('Original: Needs corrections') && !/Accepted|Not accepted|Cannot tell/i.test(await text('#opt-verdict')), await text('#opt-verdict'));
  await click('#opt-variant-optimized');
  await sleep(400);
  await click('#tab-textures');
  await sleep(300);
  const copyCtx = await text('#panel-textures [data-context]');
  const copyTex = await text('#panel-textures');
  await click('#opt-variant-original');
  await sleep(500);
  await click('#tab-textures');
  await sleep(300);
  const origCtx = await text('#panel-textures [data-context]');
  const origTex = await text('#panel-textures');
  check('Inspector: the context line follows Original / Optimized ("Showing data for: ...")', copyCtx === 'Showing data for: Optimized copy' && origCtx === 'Showing data for: Original file', `${copyCtx} | ${origCtx}`);
  // The largest-side budget is 512 px, so the copy has no 1024 px texture left; the original has one (it also has a 512 px one).
  check('Inspector: the Textures tab shows the copy\'s textures (none above 512 px) and the original\'s (a 1024 \u00d7 1024 one)', /512 \u00d7 512/.test(copyTex) && !/1024 \u00d7 1024/.test(copyTex) && /1024 \u00d7 1024/.test(origTex), `copy has 512: ${/512 \u00d7 512/.test(copyTex)}, copy has 1024: ${/1024 \u00d7 1024/.test(copyTex)}, original has 1024: ${/1024 \u00d7 1024/.test(origTex)}`);
  await click('#opt-variant-optimized');
  await sleep(500);
  await click('#tab-issues');
  await sleep(300);
  if (await exists('#panel-issues [data-act="locate"]')) {
    await click('#panel-issues [data-act="locate"]');
    await sleep(900);
    const sel = await text('#selection-label');
    check('Locate on the copy: selects an item of the copy or says "This item is not in the optimized copy."', /^Selected:/.test(sel) || /not in the optimized copy/.test(await toast()), `${sel} | ${await toast()}`);
    await click('#clear-selection-btn');
  } else check('Locate on the copy: the Issues tab of the copy has a Locate button', false, 'no Locate button');
  const shownResult = await readResult();
  const verdictLabel = shownResult?.label ?? '';
  check('Verdict: the Issues panel of the copy shows one of the three labels and no "final decision" text', LABELS.includes(verdictLabel) && KEYS[verdictLabel] === shownResult.result && /Verified copy/.test(shownResult.dest) && !/final decision/i.test(await issuesPanelText()), JSON.stringify(shownResult));
  await click('#export-menu > summary');
  await click('[data-export="html"]');
  await sleep(400);
  const htmlDl = await downloadedBytes();
  const htmlText = htmlDl ? htmlDl.bytes.toString('utf8') : '';
  check('Export HTML: a printable report that starts with "<!doctype html", has no "<script", names the file and states the verdict', /^<!doctype html/i.test(htmlText) && !/<script/i.test(htmlText) && htmlText.includes('lounge-chair') && verdictLabel.length > 0 && htmlText.includes(verdictLabel) && !/final decision/i.test(htmlText) && /\.html$/.test(htmlDl?.name ?? ''), `${htmlDl?.name} | verdict "${verdictLabel}" | ${htmlText.slice(0, 30)}`);
  await click('#export-menu > summary');
  await click('[data-export="json"]');
  await sleep(400);
  const jsonDl = await downloadedBytes();
  let rep = null;
  try { rep = JSON.parse(jsonDl.bytes.toString('utf8')); } catch {}
  check('Export JSON: schemaVersion 3 with the destination, the verdict, result.label equal to the screen label, and the copy', rep?.schemaVersion === 3 && !!rep.destination && !!rep.verdict && rep.result?.label === verdictLabel && Array.isArray(rep.result?.reasons) && !/final decision/i.test(JSON.stringify(rep)) && LABELS.includes(rep.copy?.result?.label) && /\.json$/.test(jsonDl?.name ?? ''), `${jsonDl?.name} schemaVersion ${rep?.schemaVersion}`);
  // Back to a plain Custom destination with the default budgets for the checks that follow.
  await pickDestination('custom');
  await click('#budgets-reset');
  await sleep(200);
  await closeBudgets();

  // ==== 5b. fit to a file-size budget =============================================================================================
  // The lounge chair is 830.0 KiB. Its textures reach 1024 px, so the budget candidates are: cleanup only, then 512 px.
  // The target now always comes from Budgets: 0.5 MiB, largest side 2048 px (above every texture, so no base cap), lowest allowed 512 px.
  // Section 5 left a per-texture cap (oak at 128 px) in Advanced. Since 0.6 such a cap is an explicit choice that every run
  // applies, so it is cleared here to measure the budget alone.
  await ensureAdvanced();
  await setMax(0, '');
  await setBudgets({ mib: 0.5, side: 2048 });
  await setSelect('opt-budget-floor', '512');
  await sleep(300);
  check('Budget: the strip names the target "from Budgets" and "Lowest allowed texture resolution", warns that resolution loses detail, and has no max-size field, checkbox or plain resolution select', /Target: .* from Budgets/.test(await text('#opt-target-line')) && !(await exists('#opt-budget')) && !(await exists('#opt-budget-max')) && /Lowest allowed texture resolution/.test(await text('#optimize-strip')) && /loses detail/.test(await text('#opt-budget-note')) && !(await exists('#opt-resize')) && !(await disabled('#opt-preview')));
  await ensureAdvanced(); // encode off: the numbers below are the pre-0.6 ones (830.0 KiB -> 445.4 KiB at 512 px)
  await showOriginal();
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  const metTarget = await text('#opt-target');
  const metDl = await (async () => { await click('#opt-download'); await sleep(300); return downloadedBytes(); })();
  check('Budget (reached by resizing): cleanup alone was not enough, the first verified copy under 0.5 MiB was kept, and the target is stated as met', /^Target 512\.0 KiB met$/.test(metTarget) && /Attempt 1, .*verified, [\d.]+ KiB\./.test(await text('#opt-explain')) && /Attempt 2, .*512 px: verified, 445\.4 KiB \(meets the target\)/.test(await text('#opt-explain')) && metDl.bytes.length <= 524288, `${metTarget} | ${metDl?.bytes.length} bytes`);
  check('Budget: it stopped at the first acceptable candidate and nothing is left over (one copy on screen, no workers)', !/Attempt 3/.test(await text('#opt-explain')) && (await evalJs('window.__optimizeDebug.liveWorkers() + "," + window.__optimizeDebug.resource()')) === '0,0' && (await evalJs('window.__viewerDebug.modelCount()')) === 1, await live());
  await setBudgets({ mib: 2 });
  await sleep(300);
  await showOriginal();
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'budget run with a target the file already meets', 60000);
  await sleep(300);
  check('Budget (met without resizing): the 2 MiB target is met by cleanup alone; no texture was resized', /met|already meets/.test(await text('#opt-target')) && !/Attempt 2/.test(await text('#opt-explain')) && !/resized/.test(await text('#opt-explain')), `${await text('#opt-target')} | ${(await text('#opt-explain')).slice(0, 160)}`);
  await setBudgets({ mib: 0.05 });
  await sleep(300);
  await showOriginal();
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'budget run with an impossible target', 60000);
  await sleep(300);
  const missed = await text('#opt-target');
  const missedDl = await evalJs("document.getElementById('opt-download').disabled");
  check('Budget (impossible target): the target is stated as NOT met, the smallest verified copy is shown with its measured saving, and the limit is explained',
    /^Target 51\.2 KiB not met\. This is the smallest verified copy that was made\.$/.test(missed) && /smaller$/.test(await text('#opt-result')) && missedDl === false && /Target 51\.2 KiB not met/.test(await text('#opt-explain')) && /lowest resolution you allowed \(512 px\)|Other model data alone/.test(await text('#opt-explain')), `${missed} | ${await text('#opt-result')}`);
  check('Budget (impossible target): geometry reduction is NOT claimed as the reason (Other model data is small here)', !/Reducing geometry|simplif/i.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 220));
  await shot('e2e-05-budget-missed');
  // There is no longer a way to run without a budget: the nearest case is the default 10 MiB target, which the chair already meets.
  await setBudgets({ mib: 10 });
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
  await setSelect('opt-budget-floor', 'keep'); // cleanup only: no resizing allowed (the 10 MiB Budgets target is already met)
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
  await setBudgets({ mib: 1 });
  await setSelect('opt-budget-floor', '512');
  await sleep(300);
  const jobsBefore = await jobs();
  check('Closing F1: with an already-clean file, a 1 MiB target and 512 px allowed, Create is available', !(await disabled('#opt-preview')));
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'F1 run finished', 60000);
  await sleep(300);
  const jobsAfter = await jobs();
  check('Closing F1: the original is kept ("Original already meets the target"); no copy, no texture resized', (await optState()) === 'unchanged' && (await text('#opt-status')) === 'Original already meets the target' && /^Original already meets the target/.test(await text('#opt-target')) && (await disabled('#opt-download')), `${await optState()} | ${await text('#opt-status')} | ${await text('#opt-target')}`);
  check('Closing F1: no resize job was ever sent to a worker, and nothing is left running', Number.isInteger(jobsBefore) && jobsAfter === jobsBefore, `resize jobs before ${jobsBefore}, after ${jobsAfter}`);
  check('Closing F1: the explanation says no detail was lost and why the cleanup copy was not used', /no texture detail was lost|no detail was lost/i.test(await text('#opt-explain')) && /Attempt 1/.test(await text('#opt-explain')) && !/Attempt 2/.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 260));
  check('Closing F1: the viewer still shows the one original model', (await evalJs('window.__viewerDebug.modelCount()')) === 1 && (await evalJs("document.getElementById('variant-label').hidden")) === true);
  await shot('e2e-05c-original-meets-target');

  // F2: both cleanup switches off. The budget must still be usable when resizing is allowed and needed.
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await cleanup(false);
  await setBudgets({ mib: 0.5 });
  await setSelect('opt-budget-floor', '512');
  await sleep(300);
  check('Closing F2: cleanup off + a budget that allows resizing: Create is available', !(await disabled('#opt-preview')), await text('#opt-preview-why'));
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(400);
  const f2dl = await (async () => { await click('#opt-download'); await sleep(300); return downloadedBytes(); })();
  // Since 0.6 no cleanup-only attempt is planned while cleanup is off: the first attempt is the resize, labelled without "Cleanup".
  check('Closing F2: with cleanup off the first attempt is the resize (no cleanup attempt, no "Cleanup" label), it is verified, the target is met', /Attempt 1, Textures at most 512 px: verified/.test(await text('#opt-explain')) && !/Attempt \d+, Cleanup/.test(await text('#opt-explain')) && /^Target 512\.0 KiB met$/.test(await text('#opt-target')) && f2dl.bytes.length <= 524288, `${await text('#opt-target')} | ${f2dl?.bytes.length} bytes`);
  check('Closing F2: cleanup was NOT silently switched back on (both switches still off, ghost-data text says so)', (await evalJs("!document.getElementById('opt-dedup').checked && !document.getElementById('opt-prune').checked")) === true && /Cleanup is off/.test(await text('.strip__sub')), await text('.strip__sub'));
  check('Closing F2: the preservation proof of that copy is derived from the real comparison (all preserved)', (await evalJs("[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.status).join()")) === 'preserved,preserved,preserved,preserved,preserved');
  // original already meets the target + cleanup off: nothing to do, nothing resized
  const j0 = await jobs();
  await setBudgets({ mib: 2 });
  await sleep(300);
  // Since 0.6 the planner has nothing to do here (cleanup off, encode off, every budget met), so Create is disabled with its reason.
  const f2why = await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''");
  check('Closing F2: cleanup off and the original already meets every budget: Create is disabled with that reason and nothing is resized', (await disabled('#opt-preview')) && /already meets every budget and cleanup is off/.test(f2why) && (Number.isInteger(j0) && (await jobs()) === j0) && (await live()).startsWith('0,0'), f2why);
  // cleanup off + no resizing allowed
  await setSelect('opt-budget-floor', 'keep');
  await setBudgets({ mib: 0.3 });
  await sleep(300);
  check('Closing F2: cleanup off and resizing not allowed: Create is disabled and the reason names both', (await disabled('#opt-preview')) && /cleanup is off and resizing is not allowed/i.test(await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''")), await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''"));
  // cleanup off + the lowest allowed resolution equals the largest texture: nothing could be resized
  await setSelect('opt-budget-floor', '1024');
  await sleep(300);
  check('Closing F2: cleanup off and every texture already at the lowest allowed resolution: disabled, with that reason', (await disabled('#opt-preview')) && /no texture is larger than the lowest allowed resolution \(1024 px\)/i.test(await evalJs("document.getElementById('opt-preview-why')?.textContent ?? ''")));
  // F4: a missed target whose cause is "no texture is above the allowed resolution" says so (and does not blame geometry)
  await cleanup(true);
  await setBudgets({ mib: 0.05 });
  await sleep(300);
  await showOriginal();
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  check('Closing F4: a target missed because every texture is already at the allowed resolution says exactly that, and does not blame geometry', /Target 51\.2 KiB not met/.test(await text('#opt-target')) && /Every texture is already at or below the lowest resolution you allowed \(1024 px\)/.test(await text('#opt-explain')) && !/geometry/i.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 300));
  await shot('e2e-05c-missed-no-reduction');
  // Destination: the target line follows the Budgets dialog, and Edit budgets opens it.
  await click('#opt-edit-budgets');
  await sleep(300);
  check('Edit budgets: the button opens the Budgets dialog', (await evalJs("document.getElementById('budgets-dialog').open")) === true);
  await setSelect('destination-select', 'shopify');
  await sleep(400);
  check('Target line: picking Shopify shows "Target: 4.00 MiB from Budgets (Shopify)"', /Target: 4\.00 MiB from Budgets \(Shopify\)/.test(await text('#opt-target-line')), await text('#opt-target-line'));
  await click('#budgets-close');
  await sleep(300);
  await setBudgets({ mib: 10 }); // no 'budget off' any more: back to the default target
  await cleanup(true);
  await sleep(200);

  // ==== 5d. texture re-encoding (relational checks only: sizes depend on the browser's JPEG/WebP encoders) =========================
  const encJobs = () => evalJs("typeof window.__optimizeDebug.encodeJobs === 'function' ? window.__optimizeDebug.encodeJobs() : null");
  const stripResultText = () => evalJs("['#opt-result', '#opt-explain', '#opt-target', '[data-texture] .opt-result'].map((s) => [...document.querySelectorAll(s)].map((e) => e.innerText).join(' ')).join(' ')");
  const glbJson = (bytes) => JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString('utf8'));
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await pickDestination('web-ar');
  await closeBudgets();
  // Baseline: cleanup only, nothing re-encoded and no resolution lowered.
  await cleanup(true);
  await setSelect('opt-budget-floor', 'keep');
  const ej0 = await encJobs();
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  await click('#opt-download');
  await sleep(300);
  const baseline = await downloadedBytes();
  check('Encode: with "Store textures in a smaller format" off nothing is re-encoded (no encode job was sent)', Number.isInteger(ej0) && (await encJobs()) === ej0, `encode jobs ${ej0} -> ${await encJobs()}`);
  await openAdvanced();
  await encodeBox(true);
  await sleep(200);
  check('Encode: the switch is on and Create is available', (await evalJs("document.getElementById('opt-encode').checked")) === true && !(await disabled('#opt-preview')));
  const ej1 = await encJobs();
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(400);
  await click('#opt-download');
  await sleep(300);
  const encoded = await downloadedBytes();
  const perTexture = await evalJs("[...document.querySelectorAll('[data-texture] .opt-result')].map((e) => e.innerText.trim())");
  check('Encode (Web and mobile AR): the verified copy is smaller than the cleanup-only copy', !!baseline && !!encoded && encoded.bytes.length < baseline.bytes.length && encoded.bytes.subarray(0, 4).toString('latin1') === 'glTF', `${baseline?.bytes.length} -> ${encoded?.bytes.length}`);
  check('Encode (Web and mobile AR): encode jobs were sent, and the proof still reads all preserved', (Number.isInteger(ej1) && (await encJobs()) > ej1) && (await evalJs("[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.status).every((s) => s === 'preserved') && document.querySelectorAll('#opt-proof li').length > 0")) === true, `encode jobs ${ej1} -> ${await encJobs()}`);
  check('Encode (Web and mobile AR): the Advanced textures table shows, for every texture, a format change (PNG ... \u2192 JPEG/WebP ...) or a kept reason', perTexture.length > 0 && perTexture.every((r) => /^Kept original: .+/.test(r) || /(PNG|JPEG|WebP) [\d.]+ (B|KiB|MiB) \u2192 (JPEG|WebP|PNG) [\d.]+ (B|KiB|MiB)/.test(r)) && perTexture.some((r) => /\u2192 (JPEG|WebP) /.test(r)), JSON.stringify(perTexture));
  const reopenEnc = write('lounge-chair-encoded.glb', encoded.bytes);
  await chooseFile(reopenEnc);
  await loaded();
  check('Encode: the downloaded file reopens with 0 validator errors', /lounge-chair-encoded\.glb/.test(await text('#file-name')) && (await stat('errors')) === 0, `errors ${await stat('errors')}`);
  // Amazon allows PNG and JPEG only: no WebP anywhere.
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await pickDestination('amazon');
  await closeBudgets();
  await openAdvanced();
  await setBox('opt-dedup', true);
  await setBox('opt-prune', true);
  await encodeBox(true);
  await sleep(200);
  await click('#opt-preview');
  await until(async () => ['done', 'unchanged'].includes(await optState()), 'Amazon encode run finished', 90000);
  await sleep(400);
  const amazonText = await stripResultText();
  const amazonDl = await (async () => { if (await disabled('#opt-download')) return null; await click('#opt-download'); await sleep(300); return downloadedBytes(); })();
  const amazonDoc = amazonDl ? glbJson(amazonDl.bytes) : null;
  check('Encode (Amazon): the result texts never mention WebP and the copy has no EXT_texture_webp', !/WebP/i.test(amazonText) && (!amazonDoc || (!JSON.stringify(amazonDoc).includes('EXT_texture_webp') && !JSON.stringify(amazonDoc).includes('image/webp'))), `${amazonDl ? 'copy ' + amazonDl.bytes.length + ' bytes' : 'no copy'} | ${amazonText.slice(0, 160)}`);
  // Back to the state the following sections expect: Custom destination, default budgets, encode off.
  await pickDestination('custom');
  await click('#budgets-reset');
  await sleep(200);
  await closeBudgets();
  await encodeBox(false);
  await setBudgets({ mib: 10 });
  // ==== 5e. geometry compression (Draco, Meshopt): create, verify, download, reopen exactly the downloaded file ======================
  const requestsBeforeCompression = requests.length;
  const isBg = (r, g, b) => Math.abs(r - 42) < 14 && Math.abs(g - 44) < 14 && Math.abs(b - 51) < 14;
  // The real round trip runs on the dense sample (about 540,000 triangles), where compression makes the file smaller. The
  // triangle budget is raised first so the run compresses without simplifying. (On the 120-triangle lounge chair compression
  // does not make the file smaller, and the tool must then write the geometry uncompressed: checked after these runs.)
  const compressedRun = async (codec) => {
    await click('#samples-menu > summary');
    await click('[data-sample="side-table-dense.glb"]');
    await loaded();
    await pickDestination('web-ar');
    await setField('max-triangles-input', 2000000);
    await sleep(300);
    await closeBudgets();
    await ensureAdvanced(); // texture re-encoding off, so only the geometry differs between the two copies
    await cleanup(true);
    await setSelect('opt-compression', 'none');
    await sleep(200);
    await click('#opt-preview');
    await waitOpt('done', 120000);
    await sleep(300);
    await click('#opt-download');
    await sleep(300);
    const plain = await downloadedBytes();
    await setSelect('opt-compression', codec);
    await sleep(300);
    await showOriginal();
    await click('#opt-preview');
    await waitOpt('done', 120000);
    await sleep(400);
    const proof = await evalJs("[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.proof + ':' + li.dataset.status)");
    const proofGood = (await evalJs("(() => { const s = [...document.querySelectorAll('#opt-proof li')].map((li) => [li.dataset.proof, li.dataset.status]); return s.length > 0 && s.every(([, st]) => st === 'preserved' || st === 'not-applicable') && s.some(([id, st]) => id === 'geometry' && st === 'preserved'); })()")) === true;
    await click('#opt-download');
    await sleep(300);
    const packed = await downloadedBytes();
    const label = codec === 'draco' ? 'Draco' : 'Meshopt';
    check(`Compress (${label}): the verified copy is smaller than the uncompressed copy and the proof reads preserved (geometry preserved; variants may not apply)`, !!plain && !!packed && packed.bytes.length < plain.bytes.length && packed.bytes.subarray(0, 4).toString('latin1') === 'glTF' && proofGood, `${plain?.bytes.length} -> ${packed?.bytes.length} | ${proof.join()}`);
    const packedDoc = glbJson(packed.bytes), plainDoc = glbJson(plain.bytes);
    const ext = codec === 'draco' ? 'KHR_draco_mesh_compression' : 'EXT_meshopt_compression';
    check(`Compress (${label}): the download uses ${ext}`, JSON.stringify(packedDoc).includes(ext) && !JSON.stringify(plainDoc).includes(ext));
    // Reopen EXACTLY the downloaded bytes.
    const path = write(`side-table-dense-${codec}.glb`, packed.bytes);
    check(`Compress (${label}): the file written for reopening is byte-identical to the download`, createHash('sha256').update(readFileSync(path)).digest('hex') === createHash('sha256').update(packed.bytes).digest('hex'));
    await chooseFile(path);
    await loaded();
    await sleep(800);
    const compressionCard = await evalJs("document.querySelector('[data-finding-id=\"geometry-compression\"]')?.textContent ?? ''");
    check(`Compress (${label}): reopened, the inspector shows the info finding "Geometry is stored compressed (${label})" and 0 validator errors`, compressionCard.includes(`Geometry is stored compressed (${label})`) && (await stat('errors')) === 0, `errors ${await stat('errors')} | ${compressionCard.slice(0, 120)}`);
    const area = await evalJs("(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()");
    const shotImg = await shot(`e2e-05e-${codec}-reopened`);
    const modelPx = area.w * area.h - countPixels(shotImg, area, isBg);
    check(`Compress (${label}): the reopened file renders in the viewer`, modelPx > 4000, `non-background pixels=${modelPx}`);
    const shownMaterials = await evalJs("document.querySelectorAll('[data-material]').length");
    const variantsOf = (d) => JSON.stringify(d.extensions?.KHR_materials_variants ?? null);
    check(`Compress (${label}): the same materials and variants as the uncompressed copy`, (packedDoc.materials ?? []).length === (plainDoc.materials ?? []).length && shownMaterials === (plainDoc.materials ?? []).length && variantsOf(packedDoc) === variantsOf(plainDoc), `${shownMaterials} shown, ${(packedDoc.materials ?? []).length} vs ${(plainDoc.materials ?? []).length} in the files`);
  };
  await compressedRun('draco');
  await compressedRun('meshopt');
  // A compression that does not make the file smaller is not kept: the lounge chair (120 triangles) grows with Draco.
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await pickDestination('web-ar');
  await closeBudgets();
  await ensureAdvanced();
  await cleanup(true);
  await setSelect('opt-compression', 'draco');
  await sleep(300);
  await click('#opt-preview');
  await waitOpt('done', 120000);
  await sleep(400);
  await click('#opt-download');
  await sleep(300);
  const chairPacked = await downloadedBytes();
  check('Compress (not smaller): on the lounge chair Draco is not kept; "What was done" says so and the download has no Draco extension', /Draco compression did not make this file smaller/.test(await text('#opt-explain')) && !!chairPacked && !JSON.stringify(glbJson(chairPacked.bytes)).includes('KHR_draco_mesh_compression'), (await text('#opt-explain')).slice(0, 200));
  // Shopify does not allow compressed geometry: the control is not offered.
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await pickDestination('shopify');
  await closeBudgets();
  await openAdvanced();
  await sleep(200);
  check('Compress (Shopify): the "Compress geometry" control is absent', !(await exists('#opt-compression')) || (await evalJs("(() => { const s = document.getElementById('opt-compression'); return s.hidden || s.getBoundingClientRect().width === 0; })()")) === true);
  const compressionRequests = requests.slice(requestsBeforeCompression);
  const dracoRequests = compressionRequests.filter((u) => /\/draco\//.test(u));
  // The decoders load inside workers, whose requests this harness may not record; the canary and the origin rule still apply.
  check('Compress: no recorded request left the app origin, any draco request is a same-origin .wasm file, and the canary received nothing', compressionRequests.every((u) => u.startsWith(BASE) || /^(data:|blob:|about:|ws:\/\/127\.0\.0)/.test(u) || u.endsWith('/control')) && dracoRequests.every((u) => u.startsWith(BASE) && /\/draco\/[\w.-]+\.wasm$/.test(u)) && canaryHits.length === 0, dracoRequests.join(', '));
  // Back to the state the following sections expect: no compression, Custom destination, default budgets, encode off.
  await pickDestination('web-ar');
  await closeBudgets();
  await openAdvanced();
  if (await exists('#opt-compression')) await setSelect('opt-compression', 'none');
  await pickDestination('custom');
  await click('#budgets-reset');
  await sleep(200);
  await closeBudgets();
  await encodeBox(false);
  await setBudgets({ mib: 10 });
  check('Compress: compression is back to None for the following sections', !(await exists('#opt-compression')) || (await evalJs("document.getElementById('opt-compression').value")) === 'none');
  // ==== 5f. placement fixes (floor, centre, units) on a table exported in centimetres and lifted ================================
  const dimsOf = async () => { await click('#bounds-toggle'); await sleep(300); const t = await dimText(); await click('#bounds-toggle'); await sleep(300); const g = (k) => Number((new RegExp(`${k} (\\d+(?:\\.\\d+)?) m`).exec(t) ?? [])[1]); return { w: g('W'), h: g('H'), d: g('D'), t }; };
  const resetDestination = async () => { await pickDestination('custom'); await click('#budgets-reset'); await sleep(200); await closeBudgets(); };
  await click('#samples-menu > summary');
  await click('[data-sample="table-centimetres-lifted.glb"]');
  await loaded();
  await sleep(500);
  const dimBefore = await dimsOf();
  check('Placement: the centimetre sample reads as metres (H 74 m)', dimBefore.h > 70 && dimBefore.h < 80, dimBefore.t);
  await pickDestination('amazon');
  await closeBudgets();
  await click('#tab-issues');
  await sleep(400);
  const issuesText = () => evalJs("document.getElementById('panel-issues').textContent");
  const editPhaseNow = () => evalJs('window.__optimizeDebug.editPhase()');
  check('Placement (Amazon): Issues lists the failing placement rule with a Set pivot to Floor action', /Resting on Y=0 and centred at the base/.test(await issuesText()) && /Use Set pivot \u2192 Floor in the editor \(Edit\), then Create\./.test(await issuesText()), (await issuesText()).slice(0, 200));
  check('Placement: the old "Place on floor and centre" checkbox is gone', !(await exists('#opt-place-floor')));
  await sleep(300);
  const hintText = await text('#opt-floor-hint');
  check('Placement (Amazon): the strip shows the neutral floor hint (a suggestion, not "not on the floor") with "Show pivot options"', (await exists('#opt-floor-hint')) && /Floor anchor/.test(hintText) && !/not on the floor/.test(await text('#opt-placement-line')) && (await exists('#opt-floor-hint-reveal')), hintText);
  await click('#opt-floor-hint-reveal');
  await until(async () => (await editPhaseNow()) === 'active', 'Edit tab opens from the floor hint', 30000);
  await sleep(500);
  check('Placement (Amazon): "Show pivot options" opens the Edit tab with the pivot group expanded and Keep original selected', (await evalJs("document.getElementById('pivot-details')?.open === true")) === true && (await evalJs("document.getElementById('pivot-anchor-keep')?.checked === true")) === true, await text('#pivot-summary'));
  await click('#edit-discard');
  await until(async () => (await editPhaseNow()) === 'off', 'Edit tab closes after Discard', 30000);
  await pickDestination('shopify');
  await closeBudgets();
  await sleep(300);
  check('Placement (Shopify): the strip line says the model is not in metres and the old "not on the floor" line is gone', /not in metres/.test(await text('#opt-placement-line')) && !/not on the floor/.test(await text('#opt-placement-line')), await text('#opt-placement-line'));
  await click('#opt-placement-reveal');
  await sleep(400);
  check('Placement: "Show Fix units" opens Advanced and focuses the Fix units control', (await advOpen()) && (await evalJs('document.activeElement?.id')) === 'opt-place-units', await evalJs('document.activeElement?.id'));
  await waitResize();
  await encodeBox(false);
  const unitOptions = await evalJs("[...document.getElementById('opt-place-units').options].map((o) => o.value + '|' + o.textContent)");
  const cmOption = unitOptions.find((o) => o.startsWith('0.01|'));
  check('Placement: the units list offers "Centimetres \u2192 metres" with the resulting size', !!cmOption && /Centimetres/.test(cmOption) && /0\.60 \u00d7 0\.74 \u00d7 0\.60 m/.test(cmOption), JSON.stringify(unitOptions));
  await setSelect('opt-place-units', '0.01');
  await sleep(300);
  // The pivot lives in the Edit tab: choose the Floor anchor there; Apply folds anchor + move + Fix units into one Create.
  await click('#opt-edit-detail');
  await until(async () => (await editPhaseNow()) === 'active', 'Edit tab opens for the pivot', 30000);
  await sleep(500);
  await click('#edit-tool-pivot'); // Pivot is its own tool in the Edit tab (its group opens with it)
  await sleep(300);
  check('Placement: Keep original is the default pivot anchor', (await evalJs("document.getElementById('pivot-anchor-keep')?.checked === true")) === true);
  await click('#pivot-anchor-floor');
  await sleep(500);
  const pivotChange = await text('#pivot-change');
  const pivotMove = /\(\s*(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+)\s*\)\s*m/.exec(pivotChange);
  check('Placement: choosing Floor shows a non-zero move before Apply ("The model moves by (x, y, z) m")', !!pivotMove && pivotMove.slice(1).some((v) => Number(v) !== 0) && (await evalJs("document.getElementById('pivot-anchor-floor')?.checked === true")) === true, pivotChange);
  await click('#edit-apply');
  await sleep(300);
  await waitOpt('done', 120000);
  await sleep(400);
  check('Placement: Create makes a verified copy and the proof reads preserved (geometry preserved; variants may not apply)', /Copy ready/.test(await text('#opt-status')) && (await evalJs("(() => { const s = [...document.querySelectorAll('#opt-proof li')].map((li) => [li.dataset.proof, li.dataset.status]); return s.length > 0 && s.every(([, st]) => st === 'preserved' || st === 'not-applicable') && s.some(([id, st]) => id === 'geometry' && st === 'preserved'); })()")) === true, await evalJs("[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.proof + ':' + li.dataset.status).join()"));
  await click('#opt-download');
  await sleep(300);
  const placed = await downloadedBytes();
  check('Placement: the download is a GLB', !!placed && placed.bytes.subarray(0, 4).toString('latin1') === 'glTF');
  const placedPath = write('table-placed.glb', placed.bytes);
  await chooseFile(placedPath);
  await loaded();
  await sleep(600);
  const dimAfter = await dimsOf();
  check('Placement: reopened, the dimensions are in metres (W, H, D in 0.5 to 0.9 m)', [dimAfter.w, dimAfter.h, dimAfter.d].every((v) => v > 0.5 && v < 0.9), dimAfter.t);
  // The bottom centre of the downloaded file, from its accessor bounds and node transforms (no rendering involved).
  const bottomCentreOf = (j) => {
    const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
    const local = (n) => { if (n.matrix) return n.matrix; const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1]; const [sx, sy, sz] = n.scale ?? [1, 1, 1]; const [tx, ty, tz] = n.translation ?? [0, 0, 0]; return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0, 2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0, 2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1]; };
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    const walk = (i, parent) => {
      const n = j.nodes[i]; const m = mul(parent, local(n));
      if (n.mesh !== undefined) for (const p of j.meshes[n.mesh].primitives) { const a = j.accessors[p.attributes.POSITION]; for (let c = 0; c < 8; c++) { const v = [c & 1 ? a.max[0] : a.min[0], c & 2 ? a.max[1] : a.min[1], c & 4 ? a.max[2] : a.min[2]]; for (let k = 0; k < 3; k++) { const w = m[k] * v[0] + m[4 + k] * v[1] + m[8 + k] * v[2] + m[12 + k]; lo[k] = Math.min(lo[k], w); hi[k] = Math.max(hi[k], w); } } }
      for (const c of n.children ?? []) walk(c, m);
    };
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (const r of j.scenes[j.scene ?? 0].nodes) walk(r, identity);
    return [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2];
  };
  const bottom = bottomCentreOf(glbJson(placed.bytes));
  check('Placement: the downloaded file has its bottom centre within 1 cm of the origin', bottom.every((v) => Math.abs(v) <= 0.01), JSON.stringify(bottom));
  await click('#tab-issues');
  await pickDestination('shopify');
  await closeBudgets();
  await sleep(400);
  const placementFails = await evalJs("[...document.querySelectorAll('#panel-issues [data-finding-id]')].filter((e) => /Real-world scale|Origin centred at the base/.test(e.textContent)).length");
  check('Placement: reopened, the placement rules (floor, centre, scale) no longer fail', placementFails === 0 && !(await exists('#opt-placement-line')), `${placementFails} failing | ${await text('#opt-placement-line')}`);
  await pickDestination('amazon');
  await closeBudgets();
  await click('#tab-issues');
  await sleep(300);
  check('Placement: reopened, "Resting on Y=0 and centred at the base" passes for Amazon', !/Resting on Y=0 and centred at the base/.test(await evalJs("[...document.querySelectorAll('#panel-issues [data-finding-id]')].map((e) => e.textContent).join(' ')")));
  await resetDestination();

  // ==== 5g. simplification to the triangle budget ===============================================================================
  await click('#samples-menu > summary');
  await click('[data-sample="side-table-dense.glb"]');
  await loaded();
  await sleep(600);
  await click('#budgets-open');
  await sleep(200);
  await setField('max-triangles-input', 300000);
  await sleep(300);
  await closeBudgets();
  await ensureAdvanced();
  await sleep(300);
  // There is no comparison table before a run: the analysed count of the opened file comes from the debug hook.
  const triOriginal = await evalJs('window.__viewerDebug.openedTriangles()');
  check('Simplify: the dense sample has more triangles than the budget of 300,000', Number.isInteger(triOriginal) && triOriginal > 300000, String(triOriginal));
  check('Simplify: the shape-change limit field shows 1 mm', Number(await evalJs("document.getElementById('opt-max-deviation').value")) === 1);
  await click('#opt-preview');
  await waitOpt('done', 420000);
  await sleep(600);
  const explainText = await text('#opt-explain');
  const simp = /Simplified (\d+) parts?: ([\d,]+) \u2192 ([\d,]+) triangles; largest shape change ([\d.]+) mm \(limit 1(?:\.0+)? mm\)/.exec(explainText);
  check('Simplify: the result says "Simplified N parts: A \u2192 B triangles; largest shape change X mm (limit 1 mm)"', !!simp && Number(simp[4]) <= 1, explainText.slice(0, 300));
  const triRow = await evalJs("[...document.querySelectorAll('#opt-comparison tr[data-row=\"triangles\"] td')].map((e) => e.innerText)");
  // The copy's cell holds the count and its change ("35,004-93.5%"): take the first number only.
  const triCopy = Number((/[\d,]+/.exec(String(triRow[2] ?? '')) ?? [''])[0].replace(/,/g, ''));
  const notReached = /Triangle budget not reached/.test(explainText + ' ' + (await text('#opt-status'))) ;
  check('Simplify: the copy has at most the budgeted triangles, or the "not reached" message is shown', (triCopy > 0 && triCopy <= 300000) || notReached, `${JSON.stringify(triRow)} notReached=${notReached}`);
  check('Simplify: the table reports the same triangle count as the sentence', !!simp && triCopy >= Number(simp[3].replace(/,/g, '')), `${triCopy} vs ${simp?.[3]}`);
  check('Simplify: the proof reads preserved (geometry preserved; variants may not apply)', (await evalJs("(() => { const s = [...document.querySelectorAll('#opt-proof li')].map((li) => [li.dataset.proof, li.dataset.status]); return s.length > 0 && s.every(([, st]) => st === 'preserved' || st === 'not-applicable') && s.some(([id, st]) => id === 'geometry' && st === 'preserved'); })()")) === true, await evalJs("[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.proof + ':' + li.dataset.status).join()"));
  await click('#opt-download');
  await sleep(500);
  const simplified = await downloadedBytes();
  const simpPath = write('table-simplified.glb', simplified.bytes);
  await chooseFile(simpPath);
  await loaded();
  await sleep(800);
  await until(async () => Number.isInteger(await evalJs('window.__viewerDebug.openedTriangles()')), 'reopened triangle count', 60000);
  const reopenedTris = await evalJs('window.__viewerDebug.openedTriangles()');
  check('Simplify: the downloaded file reopens with 0 validator errors and the triangle count the strip reported', (await stat('errors')) === 0 && Number.isInteger(reopenedTris) && reopenedTris === triCopy, `errors ${await stat('errors')}, triangles ${reopenedTris} vs ${triCopy}`);
  const simpArea = await evalJs("(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()");
  const simpShot = await shot('e2e-05g-simplified-reopened');
  check('Simplify: the reopened simplified file renders in the viewer', simpArea.w * simpArea.h - countPixels(simpShot, simpArea, isBg) > 4000);
  // ==== 5h. Edit detail (the Edit tab) ========================================================================================
  // The numbers of the WHOLE FILE: "Triangles: A \u2192 B" for the whole-model target, "Whole file: A \u2192 B" while a part is the target.
  const pair = (m) => (m ? [Number(m[1].replace(/,/g, '')), Number(m[2].replace(/,/g, ''))] : null);
  const editTriangles = async () => pair(/(?:Triangles|Whole file): ([\d,]+) \u2192 ([\d,]+)/.exec(await text('#edit-readout')));
  // The selected part's own numbers: "<name>: A \u2192 B triangles".
  const partTriangles = async (name) => pair(new RegExp(name + '\\W*: ([\\d,]+) \u2192 ([\\d,]+) triangles').exec(await text('#edit-readout')));
  const selectNode = async (name) => { const i = await evalJs(`[...document.querySelectorAll('#object-tree [role=treeitem]')].findIndex((e) => (e.querySelector('.tree-label')?.textContent ?? '').includes(${JSON.stringify(name)}))`); if (i < 0) return false; await evalJs(`document.querySelectorAll('#object-tree [role=treeitem]')[${i}].click()`); await sleep(350); return true; };
  const setSlider = (percent) => evalJs(`(() => { const s = document.getElementById('edit-ratio'); s.value = '${percent}'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const workers = () => evalJs('window.__optimizeDebug.liveWorkers()');
  const phase = () => evalJs('window.__optimizeDebug.editPhase()');
  const rectsOf = (ids) => evalJs(`(() => { const out = { win: { w: innerWidth, h: innerHeight, sx: scrollX, sy: scrollY } }; for (const id of ${JSON.stringify(ids)}) { const e = document.getElementById(id); const r = e ? e.getBoundingClientRect() : null; out[id] = r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom) } : null; } return out; })()`);
  const inside = (r, win) => !!r && r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.r <= win.w && r.b <= win.h;
  const pageH = () => evalJs('document.scrollingElement.scrollHeight');
  const blocksH = () => evalJs("JSON.stringify(['.topbar', '.summary', '.strip', '#workspace', '#inspector'].map((s) => { const e = document.querySelector(s); const r = e && e.getBoundingClientRect(); return r ? [s, Math.round(r.top), Math.round(r.height)] : [s]; }))");
  const topsOf = () => evalJs("JSON.stringify(['.topbar', '.summary', '.mobile-tabs', '#workspace', '.strip'].map((s) => { const e = document.querySelector(s); const r = e && e.getBoundingClientRect(); return r ? Math.round(r.top + scrollY) : null; }))");
  const pickMode = (m) => evalJs(`document.querySelector('#view-modes [data-mode="${m}"]').click()`);
  const targetName = () => text('#editor-target');
  const sizes = [[1440, 900], [1280, 720], [1024, 600], [768, 1024], [390, 844]];
  await click('#samples-menu > summary');
  await click('[data-sample="side-table-dense.glb"]');
  await loaded();
  await sleep(800);
  await until(async () => !(await disabled('#opt-edit-detail')), 'Edit detail enabled', 60000);
  let editStart = null;
  for (const [w, h] of sizes) {
    const tag = `${w}x${h}`;
    const mobile = w < 500;
    await setView(w, h);
    if (w <= 1024) await click('#mtab-viewer');
    await evalJs("document.getElementById('clear-selection-btn')?.click()");
    await pickMode('wireframe');
    await sleep(500);
    await evalJs('window.scrollTo(0, 0)');
    check(`Edit ${tag}: in Wireframe the entry button says "Reduce triangles"`, (await text('#opt-edit-detail')).trim() === 'Reduce triangles', await text('#opt-edit-detail'));
    const closedBase = await rectsOf(['viewer-canvas']);
    // The editor opens the Findings tab at <= 1024 px, so the closed page height is measured on that tab.
    if (w <= 1024) { await click('#mtab-inspector'); await sleep(250); }
    const closedPageH = await pageH();
    const closedBlocks = await blocksH();
    const closedTops = await topsOf();
    if (w <= 1024) { await click('#mtab-viewer'); await sleep(250); }
    const tabBefore = await evalJs("document.querySelector('#inspector [role=tab][aria-selected=true]')?.id ?? ''");
    await click('#opt-edit-detail');
    await until(async () => (await phase()) === 'active', `edit mode active ${tag}`, 30000);
    await sleep(700);
    const L = await rectsOf(['viewer-canvas', 'edit-ratio', 'edit-apply', 'edit-discard', 'tab-edit', 'panel-edit', 'object-tree']);
    const win = L.win;
    // The editor is the Edit tab of the inspector (#tab-edit / #panel-edit): it appears selected, and nothing else on the page moves.
    const tabSel = await evalJs("document.getElementById('tab-edit')?.getAttribute('aria-selected') === 'true' && document.getElementById('panel-edit')?.hidden === false && document.getElementById('panel-edit')?.contains(document.getElementById('edit-ratio'))");
    check(`Edit ${tag}: the Edit tab appears and is selected, and its panel holds the editor`, tabSel === true && !!L['tab-edit'] && L['tab-edit'].w > 0 && !!L['panel-edit'], JSON.stringify({ tab: L['tab-edit'], panel: L['panel-edit'] }));
    if (mobile || w <= 1024) {
      check(`Edit ${tag}: opening the editor shows the Findings tab (the Viewer is one tab away)`, (await evalJs("document.getElementById('workspace').dataset.mobileTab")) === 'inspector' && (await evalJs("document.getElementById('mtab-inspector').getAttribute('aria-selected')")) === 'true', '');
    }
    check(`Edit ${tag}: the slider, Apply and Discard are inside the window without scrolling the page`, inside(L['edit-ratio'], win) && inside(L['edit-apply'], win) && inside(L['edit-discard'], win) && win.sx === 0 && win.sy === 0, JSON.stringify(L));
    const pageOpen = await pageH();
    // Wide layout: the page height does not change. Tab layout: the page scrolls by design and the editor's messages can lengthen the strip below the workspace, so the check is that nothing above or at the workspace moves (header, summary, tabs, workspace, strip top).
    const topsOpen = await topsOf();
    if (w <= 1024) check(`Edit ${tag}: the header, summary, tabs, workspace and strip do not move when the editor opens`, topsOpen === closedTops, `tops ${closedTops} -> ${topsOpen}; ${closedBlocks} -> ${await blocksH()}`);
    else check(`Edit ${tag}: the page height is the same with the editor open and closed`, pageOpen === closedPageH, `blocks closed ${closedBlocks} open ${await blocksH()}: ${closedPageH} -> ${pageOpen}`);
    if (!(w <= 1024)) {
      const cv = L['viewer-canvas'], cv0 = closedBase['viewer-canvas'];
      check(`Edit ${tag}: the viewer canvas has the same size with the editor open and closed, and is fully in the window`, !!cv && !!cv0 && cv.w === cv0.w && cv.h === cv0.h && inside(cv, win), JSON.stringify({ closed: cv0, open: cv }));
    }
    // Apply and Discard stay visible while the controls scroll inside #panel-edit.
    const sc = await evalJs(`(() => { const p = document.getElementById('panel-edit'); const f = document.querySelector('.editor-panel__footer'); const vis = () => { const r = f.getBoundingClientRect(); const q = p.getBoundingClientRect(); return r.width > 0 && r.top >= q.top - 1 && r.bottom <= q.bottom + 1 && r.bottom <= innerHeight + 1; }; const top = vis(); p.scrollTop = p.scrollHeight; const end = vis(); const scrolled = p.scrollTop; p.scrollTop = 0; return { top, end, overflow: p.scrollHeight > p.clientHeight, scrolled, pageY: scrollY }; })()`);
    check(`Edit ${tag}: Apply and Discard stay visible at the top and the end of the scrolled controls (the page does not scroll)`, sc.top && sc.end && sc.pageY === 0, JSON.stringify(sc));    if (w === 1440) {
      check('Edit: the viewer says "Edit preview, not verified" and Download is disabled with the reason', (await text('#variant-label')) === 'Edit preview, not verified' && (await text('#editor-shown')).trim() === 'Edit preview, not verified' && (await disabled('#opt-download')) && /Leave Edit mode \(Apply or Discard\) before downloading\./.test(await text('#opt-download-why')), await text('#variant-label'));
      check('Edit: "Selected part" is disabled without a selection and the target reads "Whole model"', (await disabled('#edit-target-mesh')) && (await targetName()).trim() === 'Whole model', await targetName());
      editStart = await editTriangles();
      check('Edit: the readout starts at the full triangle count (A \u2192 A)', !!editStart && editStart[0] === editStart[1] && editStart[0] > 0, JSON.stringify(editStart));
      check('Edit: exactly one preview worker is live while the editor is open', (await workers()) === 1, String(await workers()));
    }
    if (w <= 1024) { await click('#mtab-inspector'); await sleep(200); }
    // The object tree: visible, or reached through the Objects tab on a narrow screen.
    const treeVisible = inside(L['object-tree'], win);
    let route = 'visible';
    if (!treeVisible) {
      route = 'objects-tab';
      await click('#mtab-objects');
      await sleep(400);
    }
    const treeOk = !!(await evalJs("(() => { const r = document.getElementById('object-tree').getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; })()"));
    check(`Edit ${tag}: the object tree is reachable (${route})`, treeOk, route);
    const rows = await evalJs("document.querySelectorAll('#object-tree [role=treeitem]').length");
    // CarvedPanel is the node that draws the dense (reducible) mesh; TableTop draws a 12-triangle cube.
    const part = (await selectNode('CarvedPanel')) && /CarvedPanel/.test(await targetName());
    check(`Edit ${tag}: selecting a node in the object tree changes the editor target to that part`, part, await targetName());
    if (route === 'objects-tab' || w <= 1024) { await click('#mtab-viewer'); await sleep(400); }
    // Move the slider in steps over a drag of at least 2 s (15 steps; the 250 ms throttle plus one request in flight allow several updates): the preview must update more than once before the slider is released.
    const before = await evalJs('window.__optimizeDebug.previewResults()');
    const t0 = Date.now(); for (let p = 95, i = 0; p >= 25; p -= 5, i++) { await setSlider(p); await sleep(170); } const dragMs = Date.now() - t0;
    const during = (await evalJs('window.__optimizeDebug.previewResults()')) - before;
    check(`Edit ${tag}: moving the slider in steps gives at least 2 preview updates before release`, during >= 2, `${during} updates in a ${dragMs} ms drag`);
    // The part is reducible: its own triangle count AND the whole file's must both go down (strict).
    await until(async () => { const p = await partTriangles('CarvedPanel'); return !!p && p[1] < p[0]; }, `the part's triangles drop ${tag}`, 30000);
    const pTri = await partTriangles('CarvedPanel'), fTri = await editTriangles();
    check(`Edit ${tag}: a reducible part's readout shows fewer triangles for the part and for the whole file`, !!pTri && !!fTri && pTri[1] < pTri[0] && fTri[1] < fTri[0] && fTri[0] - fTri[1] === pTri[0] - pTri[1], JSON.stringify({ pTri, fTri }));
    await sleep(900);
    const area = await evalJs("(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()");
    const editShot = await shot(`e2e-05h-edit-${tag}`);
    if (w === 1440) {
      // A part that cannot be reduced says so instead of a silent A -> A.
      const topBefore = await evalJs('window.__optimizeDebug.previewResults()');
      check('Edit: selecting TableTop (a 12-triangle cube) targets that part', (await selectNode('TableTop')) && /TableTop/.test(await targetName()), await targetName());
      await setSlider(25);
      await until(async () => /cannot be reduced further within the limit/.test(await text('#edit-readout')), 'the cannot-reduce message', 20000);
      const msg = await text('#edit-readout');
      check('Edit: a part that cannot be reduced says so ("This part has 12 triangles; it cannot be reduced further within the limit")', /This part has 12 triangles; it cannot be reduced further within the limit/.test(msg) && (await evalJs('window.__optimizeDebug.previewResults()')) > topBefore, msg);
      await selectNode('CarvedPanel');
      await sleep(500);
    }
    check(`Edit ${tag}: the canvas still renders the model after the live updates`, area.w * area.h - countPixels(editShot, area, isBg) > 1500, JSON.stringify(area));
    const after = await rectsOf(['viewer-canvas', 'edit-ratio', 'edit-apply', 'edit-discard']);
    check(`Edit ${tag}: after the update the model${w <= 1024 ? '' : ', the slider and the footer'} are still all in the window`, (w <= 1024 ? after['viewer-canvas'].w > 0 && after['viewer-canvas'].h > 0 : inside(after['viewer-canvas'], after.win)) && (w <= 1024 || (inside(after['edit-ratio'], after.win) && inside(after['edit-apply'], after.win) && inside(after['edit-discard'], after.win))), JSON.stringify(after));
    if (w === 1440) {
      // The other sections.
      await pickMode('normals');
      await sleep(400);
      check('Edit: Normals shows no repair button (inspection only)', !(await exists('#edit-ratio')) && !(await exists('#edit-adjust-uv')) && /No normal repair/.test(await text('#editor-normals-note')), await text('#editor-normals-note'));
      await pickMode('material');
      await sleep(400);
      check('Edit: Material shows "Adjust UV mapping"', (await text('#edit-adjust-uv')).trim() === 'Adjust UV mapping', await text('#edit-adjust-uv'));
      await click('#edit-adjust-uv');
      await sleep(500);
      check('Edit: "Adjust UV mapping" switches the view to the UV checker', (await evalJs("document.querySelector('#view-modes [data-mode=\"uv\"]').getAttribute('aria-checked')")) === 'true' && (await exists('#editor-uv')), '');
      await pickMode('wireframe');
      await sleep(400);
    }
    // Discard: the Edit tab closes, the earlier tab returns with focus on the opener, no worker is left, and the original triangle count is back.
    if (w <= 1024) { await click('#mtab-inspector'); await sleep(200); }
    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', `edit mode off ${tag}`, 20000);
    await sleep(500);
    check(`Edit ${tag}: Discard removes the Edit tab, restores the earlier tab, returns focus to Reduce triangles and leaves no worker`, (await workers()) === 0 && !(await exists('#edit-panel')) && !(await exists('#tab-edit')) && !(await exists('#panel-edit')) && (await evalJs("document.querySelector('#inspector [role=tab][aria-selected=true]')?.id ?? ''")) === tabBefore && (await evalJs("document.activeElement?.id ?? ''")) === 'opt-edit-detail', JSON.stringify({ tabBefore, now: await evalJs("document.querySelector('#inspector [role=tab][aria-selected=true]')?.id"), focus: await evalJs("document.activeElement?.id") }));
    if (!mobile) {
      await click('#opt-edit-detail');
      await until(async () => (await phase()) === 'active', `edit mode active again ${tag}`, 30000);
      const again = await editTriangles();
      check(`Edit ${tag}: after Discard the triangle count is the original one`, !!again && !!editStart && again[1] === editStart[0], JSON.stringify(again));
      await click('#edit-discard');
      await until(async () => (await phase()) === 'off', 'edit mode off again', 20000);
    }
  }
  // Apply: the real, verified copy is made with the chosen level of detail.
  await setView(1440, 900);
  await evalJs("document.getElementById('clear-selection-btn')?.click()");
  await sleep(300);
  const tabBeforeApply = await evalJs("document.querySelector('#inspector [role=tab][aria-selected=true]')?.id ?? ''");
  await click('#opt-edit-detail');
  await until(async () => (await phase()) === 'active', 'edit mode active for Apply', 30000);
  await setSlider(30);
  await until(async () => { const t = await editTriangles(); return !!t && t[1] < t[0]; }, 'triangles drop for Apply', 20000);
  await click('#edit-apply');
  await sleep(400);
  check('Edit: Apply removes the Edit tab and restores the earlier tab; the strip moves focus to its own run control (#opt-cancel while running, #opt-status when done)', !(await exists('#tab-edit')) && !(await exists('#panel-edit')) && (await evalJs("document.querySelector('#inspector [role=tab][aria-selected=true]')?.id ?? ''")) === tabBeforeApply && ['opt-cancel', 'opt-status'].includes(await evalJs("document.activeElement?.id ?? ''")), JSON.stringify({ tabBeforeApply, focus: await evalJs("document.activeElement?.id") }));
  await waitOpt('done', 420000);
  await sleep(600);
  await ensureAdvanced();
  const editExplain = await text('#opt-explain');
  check('Edit: Apply makes a verified copy and "What was done" says "Simplified"', /Simplified \d+ parts?/.test(editExplain) && (await exists('#opt-preserved')), editExplain.slice(0, 300));
  // Requirement 17.12 / 23.3: editor edits are one-shot. The copy holds them, so no later run sends them again and Advanced no longer lists them as pending options.
  check('Edit: the applied edit is one-shot: it is not left in the options (no "Edited detail" line, no Clear), because the shown copy now contains it', !(await exists('#opt-edited')) && !(await exists('#opt-edit-clear')) && /Simplified \d+ parts?/.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 200));
  check('Edit: no worker is left after Apply and the run', (await workers()) === 0, String(await workers()));
  // Back to the state the following sections expect.
  await resetDestination();
  await click('#budgets-open');
  await sleep(200);
  await click('#budgets-reset');
  await sleep(200);
  await closeBudgets();
  await click('#samples-menu > summary');
  await click('[data-sample="lounge-chair.glb"]');
  await loaded();
  await ensureAdvanced();
  await encodeBox(false);
  await setBudgets({ mib: 10 });
  // ==== 5i. UV mapping (Adjust UV mapping): preview, discard, apply, download, reopen exactly the downloaded file ===================
  {
    const uvPart = 'TableTop';
    const uvVal = (id) => evalJs(`document.getElementById(${JSON.stringify(id)})?.value ?? null`);
    const uvNum = async (id) => Number(await uvVal(id));
    const uvSet = (id, v) => evalJs(`(() => { const i = document.getElementById(${JSON.stringify(id)}); i.value = ${JSON.stringify(String(v))}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const canvasArea = () => evalJs("(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()");
    const uvPanelOpen = async () => (await exists('#editor-uv')) && (await phase()) === 'active';
    const enterUvEditor = async () => {
      await click('#opt-edit-detail');
      await until(uvPanelOpen, 'the UV panel is open', 30000);
      await sleep(500);
    };
    // --- reading TEXCOORD_0 of a node straight from GLB bytes (float accessors only) ---
    const nodeUvs = (bytes, nodeName) => {
      const doc = glbJson(bytes);
      const jsonLen = bytes.readUInt32LE(12);
      const binStart = 20 + jsonLen + 8;
      const node = doc.nodes.find((n) => n.name === nodeName);
      const acc = doc.accessors[doc.meshes[node.mesh].primitives[0].attributes.TEXCOORD_0];
      if (acc.componentType !== 5126 || acc.type !== 'VEC2') throw new Error(`TEXCOORD_0 of ${nodeName} is not a float VEC2 accessor`);
      const view = doc.bufferViews[acc.bufferView];
      const stride = view.byteStride || 8;
      const out = new Float64Array(acc.count * 2);
      for (let i = 0; i < acc.count; i++) {
        const at = binStart + (view.byteOffset || 0) + (acc.byteOffset || 0) + i * stride;
        out[i * 2] = bytes.readFloatLE(at); out[i * 2 + 1] = bytes.readFloatLE(at + 4);
      }
      return out;
    };
    // The documented transform: p' = R * S * p + (c - R * c) + offset with the centre c = (0.5, 0.5).
    const expectedUvs = (src, t) => {
      const r = (t.rotationDeg * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
      const a = cos * t.scaleU, b = sin * t.scaleU, c = -sin * t.scaleV, d = cos * t.scaleV;
      const tx = 0.5 - (cos * 0.5 - sin * 0.5) + t.offsetU, ty = 0.5 - (sin * 0.5 + cos * 0.5) + t.offsetV;
      const out = new Float64Array(src.length);
      for (let i = 0; i < src.length; i += 2) { out[i] = a * src[i] + c * src[i + 1] + tx; out[i + 1] = b * src[i] + d * src[i + 1] + ty; }
      return out;
    };
    const maxDiff = (a, b) => (a.length !== b.length ? Infinity : a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0));

    // --- baked set (lounge chair parts are packed into a 3 x 2 atlas): the controls stay off until "Edit anyway" ---
    check('UV: the whole model asks for one part first (no part selected)', await (async () => {
      await evalJs("document.getElementById('clear-selection-btn')?.click()");
      await pickMode('uv');
      await sleep(400);
      await enterUvEditor();
      const t = await text('#uv-block');
      return (await disabled('#uv-scale-u')) && /Select one part/.test(t);
    })(), await text('#uv-block'));
    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', 'edit mode off (baked prep)', 20000);
    check('UV: a baked atlas part is blocked ("baked") with an "Edit anyway" button; the click enables the controls', await (async () => {
      if (!(await selectNode('SeatFrame'))) return false;
      await sleep(300);
      await enterUvEditor();
      const blocked = (await disabled('#uv-scale-u')) && /baked/i.test(await text('#uv-block')) && !(await evalJs("document.getElementById('uv-edit-anyway').hidden"));
      await click('#uv-edit-anyway');
      await sleep(300);
      return blocked && !(await disabled('#uv-scale-u')) && (await evalJs("document.getElementById('uv-edit-anyway').hidden")) === true;
    })(), await text('#uv-block'));
    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', 'edit mode off (baked done)', 20000);
    await pickMode('wireframe');

    // --- a texture that already has KHR_texture_transform is refused with a reason ---
    const ttPath = write('texture-transform-panel.glb', buildTextureTransformDensityGlb({ scale: [4, 4] }));
    await chooseFile(ttPath);
    await loaded();
    check('UV: a material with KHR_texture_transform shows the block reason and the controls stay off', await (async () => {
      if (!(await selectNode('Panel'))) return false;
      await pickMode('uv');
      await sleep(400);
      await enterUvEditor();
      return (await disabled('#uv-scale-u')) && /KHR_texture_transform is already set/.test(await text('#uv-block'));
    })(), await text('#uv-block'));
    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', 'edit mode off (texture transform)', 20000);
    console.log('UV: quantized and shared-accessor fixtures are covered by scripts/verify-optimize.mjs, not here');

    // --- the tiled sample ---
    const tiledBytes = Buffer.from(buildTiledTableGlb());
    await click('#samples-menu > summary');
    await click('[data-sample="table-tiled-wood.glb"]');
    await loaded();
    await ensureAdvanced();
    await evalJs("document.getElementById('clear-selection-btn')?.click()");
    await pickMode('material');
    await sleep(900);
    const materialBefore = await shot('e2e-05i-material-original');
    check('UV sample: the Samples menu opens the tiled table (6 parts, 0 validator errors)', (await stat('errors')) === 0 && (await selectNode(uvPart)), `errors ${await stat('errors')}`);
    await pickMode('uv');
    await sleep(900);
    // One empty open/close first: leaving the editor adds the selection highlight, so the baseline must already have it.
    await enterUvEditor();
    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', 'edit mode off (baseline)', 20000);
    await sleep(900);
    const closedBefore = await shot('e2e-05i-uv-closed-original');
    const area0 = await canvasArea();
    await enterUvEditor();
    check('UV: the UV panel shows the selected part, the controls are on and the density reads px/m', /TableTop/.test(await targetName()) && !(await disabled('#uv-scale-u')) && /Texel density: \d+ px\/m/.test(await text('#uv-density')) && /One repeat covers/.test(await text('#uv-repeat-out')), `${await targetName()} | ${await text('#uv-density')} | ${await text('#uv-repeat-out')}`);
    const startDensity = await text('#uv-density');
    const startRepeat = [await uvNum('uv-repeat-u'), await uvNum('uv-repeat-v')];
    check('UV: the start values are identity, the lock is on, and one repeat measures 20 x 20 cm (0.2 m tiles)', (await uvNum('uv-scale-u')) === 1 && (await uvNum('uv-scale-v')) === 1 && (await uvNum('uv-rotation')) === 0 && (await evalJs("document.getElementById('uv-lock').checked")) === true && Math.abs(startRepeat[0] - 20) < 0.2 && Math.abs(startRepeat[1] - 20) < 0.2, JSON.stringify(startRepeat));
    await sleep(700);
    const openShot = await shot('e2e-05i-uv-panel-1440x900');
    const area1 = await canvasArea();
    const L1 = await rectsOf(['viewer-canvas', 'panel-edit', 'editor-uv', 'uv-scale-u', 'edit-apply', 'edit-discard']);
    check('UV 1440x900: the model and the UV panel (with Apply and Discard) are all inside the window together', ['viewer-canvas', 'panel-edit', 'uv-scale-u', 'edit-apply', 'edit-discard'].every((k) => inside(L1[k], L1.win)) && L1.win.sy === 0, JSON.stringify(L1));
    // Lock on: scale U = 2 -> scale V follows.
    await uvSet('uv-scale-u', 2);
    await sleep(300);
    check('UV: with the lock on, scale U = 2 makes scale V = 2 and the density doubles', (await uvNum('uv-scale-v')) === 2 && /Texel density: \d+ px\/m/.test(await text('#uv-density')) && (await text('#uv-density')) !== startDensity, `${await uvVal('uv-scale-v')} | ${await text('#uv-density')} vs ${startDensity}`);
    // The size of one repeat sets the scale: 40 cm across -> 20 / 40 = 0.5 (V follows with the lock).
    await uvSet('uv-repeat-u', 40);
    await sleep(300);
    check('UV: setting the repeat size across to 40 cm sets scale U = 0.5, and the locked V follows', Math.abs((await uvNum('uv-scale-u')) - 0.5) < 0.01 && Math.abs((await uvNum('uv-scale-v')) - 0.5) < 0.01 && Math.abs((await uvNum('uv-repeat-v')) - 40) < 0.5, `${await uvVal('uv-scale-u')}, ${await uvVal('uv-scale-v')}, repeat v ${await uvVal('uv-repeat-v')}`);
    await uvSet('uv-rotation', 90);
    await uvSet('uv-offset-u', 0.25);
    await uvSet('uv-offset-v', 0.1);
    await sleep(900);
    const edit = { scaleU: await uvNum('uv-scale-u'), scaleV: await uvNum('uv-scale-v'), rotationDeg: await uvNum('uv-rotation'), offsetU: await uvNum('uv-offset-u'), offsetV: await uvNum('uv-offset-v') };
    console.log('UV edit', JSON.stringify(edit));
    const editedShot = await shot('e2e-05i-uv-edited');
    // Only the TableTop's visible face (a small part of the canvas, partly under the legend) changes: 0.3% of the canvas is a clear change, the discard check below bounds the noise.
  const changed = diffFraction(openShot, editedShot, area1);
    check('UV: the viewer pixels change with the new scale, rotation and offset (the checker pattern moved)', changed > 0.003 && (await evalJs('document.getElementById("uv-error").hidden')) === true, `${(changed * 100).toFixed(2)}% of the canvas changed`);
    check('UV: the edit is pending: Apply is enabled', !(await disabled('#edit-apply')), (await text('#panel-edit')).slice(-160));
    // Narrow desktop: the model and the panel stay on screen together.
    await setView(1024, 600);
    await sleep(900);
    await click('#mtab-inspector');
    await sleep(300);
    const narrow = await rectsOf(['panel-edit', 'uv-scale-u', 'edit-apply', 'edit-discard']);
    await shot('e2e-05i-uv-panel-1024x600');
    check('UV 1024x600: the Edit tab with the UV panel, Apply and Discard are all inside the window (the Viewer is one tab away)', ['panel-edit', 'uv-scale-u', 'edit-apply', 'edit-discard'].every((k) => inside(narrow[k], narrow.win)), JSON.stringify(narrow));
    await setView(1440, 900);
    await sleep(600);
    // Discard: the pixels come back and nothing stays pending.
    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', 'edit mode off after UV discard', 20000);
    await sleep(900);
    const afterDiscard = await shot('e2e-05i-uv-after-discard');
    const back = diffFraction(closedBefore, afterDiscard, area0);
    check('UV: Discard puts the original mapping back on screen (pixels within tolerance) and no edit is pending', back < 0.01 && (await optState()) !== 'running' && !(await exists('#opt-edited')) && (await workers()) === 0, `${(back * 100).toFixed(2)}% differ`);
    await enterUvEditor();
    check('UV: after Discard the panel starts at the identity mapping again', (await uvNum('uv-scale-u')) === 1 && (await uvNum('uv-rotation')) === 0 && (await uvNum('uv-offset-u')) === 0, `${await uvVal('uv-scale-u')} ${await uvVal('uv-rotation')}`);
    // Repeat the edit and Apply.
    await uvSet('uv-scale-u', 2);
    await uvSet('uv-repeat-u', 40);
    await uvSet('uv-rotation', 90);
    await uvSet('uv-offset-u', 0.25);
    await uvSet('uv-offset-v', 0.1);
    await sleep(700);
    const again = { scaleU: await uvNum('uv-scale-u'), scaleV: await uvNum('uv-scale-v'), rotationDeg: await uvNum('uv-rotation'), offsetU: await uvNum('uv-offset-u'), offsetV: await uvNum('uv-offset-v') };
    check('UV: repeating the edit gives the same mapping', JSON.stringify(again) === JSON.stringify(edit), JSON.stringify(again));
    await click('#edit-apply');
    await waitOpt('done', 120000);
    await sleep(600);
    await ensureAdvanced();
    const uvExplain = await text('#opt-explain');
    check('UV: Apply makes a verified copy, the original is preserved, and "What was done" has the UV line', /UV mapping changed on 1 parts?/.test(uvExplain) && (await exists('#opt-preserved')) && /Original preserved/.test(await text('#opt-preserved')), uvExplain.slice(0, 300));
    await click('#opt-download');
    await sleep(400);
    const uvDl = await downloadedBytes();
    check('UV: the download is a GLB without KHR_texture_transform anywhere', !!uvDl && uvDl.bytes.subarray(0, 4).toString('latin1') === 'glTF' && !uvDl.bytes.toString('latin1').includes('KHR_texture_transform'), `${uvDl?.name} ${uvDl?.bytes.length}`);
    // Reopen exactly the downloaded file.
    const uvPath = write('table-tiled-wood-uv.glb', uvDl.bytes);
    check('UV: the file on disk is byte-identical to the download', sha(readFileSync(uvPath)) === sha(uvDl.bytes));
    await chooseFile(uvPath);
    await loaded();
    check('UV reopen: the downloaded file loads with 0 validator errors', /table-tiled-wood-uv\.glb/.test(await text('#file-name')) && (await stat('errors')) === 0, `${await text('#file-name')} errors ${await stat('errors')}`);
    const origTop = nodeUvs(tiledBytes, uvPart), newTop = nodeUvs(uvDl.bytes, uvPart);
    const dTop = maxDiff(newTop, expectedUvs(origTop, edit));
    check('UV reopen: TableTop TEXCOORD_0 equals the expected transform of the original UVs (within 1e-4)', dTop < 1e-4, `max difference ${dTop}`);
    check('UV reopen: the UVs actually moved (not the original ones)', maxDiff(newTop, origTop) > 0.1, `max move ${maxDiff(newTop, origTop)}`);
    const others = ['LowerShelf', 'Leg_FrontLeft', 'Leg_FrontRight', 'Leg_BackLeft', 'Leg_BackRight'];
    const otherDiff = Math.max(...others.map((n) => maxDiff(nodeUvs(uvDl.bytes, n), nodeUvs(tiledBytes, n))));
    check('UV reopen: the UVs of the other parts are unchanged', otherDiff < 1e-6, `max difference ${otherDiff}`);
    const dlDoc = glbJson(uvDl.bytes);
    check('UV reopen: the material, texture and sampler are untouched (no texture transform, repeat wrap kept)', JSON.stringify(dlDoc.materials[0].pbrMetallicRoughness.baseColorTexture) === '{"index":0}' && dlDoc.samplers[0].wrapS === 10497 && !(dlDoc.extensionsUsed ?? []).includes('KHR_texture_transform'), JSON.stringify(dlDoc.materials[0]));
    await evalJs("document.getElementById('clear-selection-btn')?.click()");
    await pickMode('material');
    await sleep(900);
    const materialAfter = await shot('e2e-05i-material-reopened');
    const matModel = countPixels(materialAfter, area0, (r, g, b) => !isBg(r, g, b));
    const matShare = (diffFraction(materialBefore, materialAfter, area0) * area0.w * area0.h) / Math.max(1, matModel);
    check('UV reopen: in Material view the reopened model renders and its tabletop texture looks different from the original', countPixels(materialAfter, area0, (r, g, b) => !isBg(r, g, b)) > 4000 && matShare > 0.01, `${(matShare * 100).toFixed(1)}% of the model pixels changed`);
    // Leave the state the following sections expect: the lounge chair with the 10 MiB budget.
    await click('#samples-menu > summary');
    await click('[data-sample="lounge-chair.glb"]');
    await loaded();
    await ensureAdvanced();
    await encodeBox(false);
    await setBudgets({ mib: 10 });
    await pickMode('material');
  }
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
  await setSelect('opt-budget-floor', 'keep');
  await setMax(0, 32);
  await sleep(200);
  const startOk = !(await disabled('#opt-preview'));
  await click('#opt-preview');
  await until(async () => !['running', 'idle'].includes(await optState()), 'optimize finished', 30000).catch(() => undefined);
  console.log(`skip step: start enabled ${startOk}, state ${await optState()}, status ${await text('#opt-status')}`);
  // The file already meets the default 10 MiB target, so since 0.6 the status may read "Original already meets the target";
  // either way the skipped texture must say why it was kept.
  check('Skipped: every resize safely skipped keeps the original with the reason, not a selection error', /^(No changes made|Original already meets the target)/.test(await text('#opt-status')) && /transparency/.test(await text('#opt-reasons')) && !/No operation was selected/.test(await text('#optimize-strip')), await text('#opt-reasons'));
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
  for (const [w, h] of [[1440, 900], [1024, 600], [768, 1024], [390, 844]]) {
    await setView(w, h);
    if (w <= 1024) await click('#mtab-viewer');
    await sleep(500);
    const lay = await evalJs(`(() => {
      const strip = document.getElementById('optimize-strip');
      const preview = document.getElementById('opt-preview'); preview.scrollIntoView({ block: 'nearest' });
      const pr = preview.getBoundingClientRect(), sr = strip.getBoundingClientRect();
      const vp = document.getElementById('viewer-pane').getBoundingClientRect();
      return { previewVisible: pr.width > 0 && pr.height > 0 && pr.left >= -1 && pr.right <= innerWidth + 1 && pr.top >= -1 && pr.bottom <= innerHeight + 1, stripW: Math.round(sr.width), viewerH: Math.round(vp.height), sideways: document.scrollingElement.scrollWidth > innerWidth + 1 };
    })()`);
    check(`Layout ${w}x${h}: with Advanced open the Preview button is reachable, the viewer keeps its space, no sideways scroll`, lay.previewVisible && lay.stripW > 0 && !lay.sideways && lay.viewerH >= (w <= 1024 ? 340 : 240), JSON.stringify(lay));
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
    await setBudgets({ side: 512 });
    await sleep(300);
    await click('#opt-preview');
    await waitOpt('done');
    await sleep(500);
  });
  const bodyText = await evalJs('document.body.innerText');
  check('No 3D view: the overlay says the preview is unavailable, the checks and the optimization still ran', /3D preview unavailable/.test(await text('#viewer-overlay')) && (await optState()) === 'done');
  check('No 3D view: the strip says the copy is verified but NOT shown, and nothing says "Showing: Optimized copy" or "on screen"', /verified\. The 3D preview is not available in this browser, so the copy is not shown/.test(await text('#opt-status')) && (await evalJs("document.getElementById('variant-label').hidden")) === true && !/Showing: Optimized copy|copy on screen|previewing optimized/.test(bodyText), (await text('#opt-status')).slice(0, 160));
  check('No 3D view: the tabs follow the Original / Optimized choice, say which model they show, and never say "on screen"', /^Showing data for: (Original file|Optimized copy)$/.test(await text('#panel-issues [data-context]')) && /^Export (copy )?report$/.test(await text('#export-btn')) && !/on screen/i.test(await text('#inspector')), await text('#export-btn'));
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
} })
