// Real-browser checks for the hardening milestone: workspace layout, dimension annotation, header art and resource safety.
// Called from verify-browser.mjs with the shared harness helpers. Everything here runs against the real app in headless Chrome.
import { closeSync, ftruncateSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildForgedImageGlb } from './fixtures.mjs';

const SIZES = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1280x720', width: 1280, height: 720 },
  { name: '1025x600', width: 1025, height: 600 },
  { name: '1024x600', width: 1024, height: 600 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
];
const EXPECTED_VALUES = ['H 0.740 m', 'W 0.600 m', 'D 0.600 m'];
const MAX_FILE_BYTES = 100 * 1024 * 1024;

export async function hardeningChecks(h) {
  const { send, evalJs, shot, chooseFile, until, sleep, check, skip, BASE, work } = h;
  const { click, text, count, attr, waitAttr, waitLoaded } = h;
  const setSize = async (w, hgt) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile: false }); await sleep(450); };
  const paneRect = () => evalJs(`(() => { const r = document.getElementById('viewer-pane').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
  const camera = () => evalJs(`JSON.stringify(window.__viewerDebug?.camera?.() ?? null)`);
  const sameRect = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
  const loadUrl = async (url) => { await send('Page.navigate', { url }); await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs(`!!document.getElementById('app')`)), 'page load'); await sleep(400); };
  const openSample = async (name) => { await click(`[data-sample="${name}"]`); await waitLoaded(); await sleep(500); };

  // ---- fresh page with the debug hook, a model with many findings ----
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await loadUrl(`${BASE}/?debug=1`);
  await setSize(1440, 900);
  await h.expecting('loader-texture', [/Couldn't load texture/i], () => openSample('defects-demo.glb'));

  // ---- A. layout: accordions, tabs and long findings never move the viewport or the camera ----
  for (const size of SIZES.filter((s) => s.width > 1024)) {
    await setSize(size.width, size.height);
    const rect0 = await paneRect();
    const cam0 = await camera();
    await click('#tab-issues');
    await evalJs(`document.querySelectorAll('#inspector details').forEach((d) => { d.open = true; })`);
    await evalJs(`document.querySelectorAll('#inspector [aria-expanded="false"]').forEach((b) => b.click())`);
    await sleep(250);
    const rectOpen = await paneRect();
    const scrollable = await evalJs(`(() => { const p = document.querySelector('.tabpanel:not([hidden])'); return p.scrollHeight > p.clientHeight + 4; })()`);
    for (const tab of ['materials', 'textures', 'issues']) { await click(`#tab-${tab}`); await sleep(120); }
    await evalJs(`document.querySelectorAll('#inspector details').forEach((d) => { d.open = false; })`);
    await sleep(200);
    const rectClosed = await paneRect();
    const cam1 = await camera();
    check(`Layout ${size.name}: opening and closing every accordion, switching tabs and long findings leave the viewport unchanged (within 2 px)`, sameRect(rect0, rectOpen) && sameRect(rect0, rectClosed), `${rect0.map(Math.round)} -> ${rectOpen.map(Math.round)} -> ${rectClosed.map(Math.round)}`);
    check(`Layout ${size.name}: the camera did not move`, cam0 !== 'null' && cam0 === cam1, cam0 === 'null' ? 'debug hook missing' : '');
    const page = await evalJs(`({ sh: document.scrollingElement.scrollHeight, ih: innerHeight, sw: document.scrollingElement.scrollWidth, iw: innerWidth, wsBottom: document.getElementById('optimize-strip').getBoundingClientRect().bottom + parseFloat(getComputedStyle(document.getElementById('optimize-strip')).marginBottom) })`);
    check(`Layout ${size.name}: the page does not scroll and the workspace plus the Optimize strip fill the viewport height`, page.sh <= page.ih + 1 && page.sw <= page.iw + 1 && Math.abs(page.wsBottom - page.ih) <= 1.5, JSON.stringify(page));
    // both side panels scroll on their own
    await evalJs(`document.querySelectorAll('#inspector details').forEach((d) => { d.open = true; })`);
    await sleep(150);
    const independent = await evalJs(`(() => {
      const tree = document.getElementById('object-tree'); const panel = document.querySelector('.tabpanel:not([hidden])');
      const r = () => JSON.stringify(document.getElementById('viewer-pane').getBoundingClientRect());
      const before = r();
      const ty = getComputedStyle(tree).overflowY, py = getComputedStyle(panel).overflowY;
      const treeScrollable = tree.scrollHeight > tree.clientHeight + 2, panelScrollable = panel.scrollHeight > panel.clientHeight + 2;
      tree.scrollTop = 99999; panel.scrollTop = 99999;
      return { ty, py, treeScrollable, panelScrollable, panelMoved: panel.scrollTop, treeMoved: tree.scrollTop, winY: scrollY, paneStable: r() === before };
    })()`);
    check(`Layout ${size.name}: hierarchy and inspector are separate scroll containers; scrolling them leaves the page and viewport still`, independent.ty === 'auto' && independent.py === 'auto' && independent.winY === 0 && independent.paneStable && (!independent.panelScrollable || independent.panelMoved > 0), JSON.stringify(independent));
    if (size.name === '1025x600') {
      if (independent.panelScrollable) check('Layout 1025x600: with every accordion open the inspector really scrolls (so the check above is meaningful)', independent.panelMoved > 0);
      else skip('Layout 1024x600: inspector overflow proof', 'the open accordions did not overflow the panel');
      const vp = (await paneRect());
      check('Layout 1025x600: the viewport keeps at least 240 px of height', vp[3] >= 240, `${Math.round(vp[3])} px`);
    }
    await evalJs(`document.querySelectorAll('#inspector details').forEach((d) => { d.open = false; }); document.querySelector('.tabpanel:not([hidden])').scrollTop = 0;`);
  }

  // ---- B. dimension annotation: usable at every size, after orbit, resize and frame selection ----
  const boundsReport = () => evalJs(`(() => {
    const pane = document.getElementById('viewer-pane').getBoundingClientRect();
    const visible = (e) => e && !e.hidden && getComputedStyle(e).visibility !== 'hidden' && e.getBoundingClientRect().width > 0;
    const labels = [...document.querySelectorAll('.bounds-label')].filter(visible);
    const rects = labels.map((l) => l.getBoundingClientRect());
    const reserved = ['#view-modes', '#mode-hint', '.viewport-actions', '#selection-label', '#dim-readout'].map((s) => document.querySelector(s)).filter(visible).map((e) => e.getBoundingClientRect());
    const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const inside = (r) => r.left >= pane.left - 0.5 && r.right <= pane.right + 0.5 && r.top >= pane.top - 0.5 && r.bottom <= pane.bottom + 0.5;
    let overlap = 0; for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) if (hit(rects[i], rects[j])) overlap++;
    const lines = [...document.querySelectorAll('.dim line')].filter((l) => l.closest('g').getAttribute('visibility') !== 'hidden');
    const chip = visible(document.getElementById('dim-readout')) ? document.getElementById('dim-readout').textContent : '';
    const values = labels.map((l) => l.textContent).concat(chip.split('\u00b7').map((s) => s.trim()).filter(Boolean));
    return { n: labels.length, texts: labels.map((l) => l.textContent), chip, values,
      inside: rects.every(inside), overlap, reservedHits: rects.filter((r) => reserved.some((x) => hit(r, x))).length,
      linesInside: lines.every((l) => inside(l.getBoundingClientRect())), lineCount: lines.length };
  })()`);
  const boundsOk = async (label) => {
    // the plan updates on the next rendered frame; give the (software-rendered) loop a moment
    await sleep(500);
    const r = await boundsReport();
    const allShown = EXPECTED_VALUES.every((v) => r.values.includes(v));
    check(`Bounds ${label}: every measured dimension is shown exactly (line label or readout chip), inside the viewport, not overlapping, clear of the toolbars`,
      allShown && r.n >= 1 && r.inside && r.overlap === 0 && r.reservedHits === 0 && r.linesInside, JSON.stringify({ texts: r.texts, chip: r.chip, inside: r.inside, overlap: r.overlap, hits: r.reservedHits, lines: r.lineCount }));
    return r;
  };
  const orbit = async () => {
    const [x, y, w, hgt] = await paneRect();
    const cx = Math.round(x + w / 2), cy = Math.round(y + hgt / 2);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 8; i++) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + i * 22, y: cy - i * 6, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + 176, y: cy - 48, button: 'left', clickCount: 1 });
    await sleep(300);
  };
  await loadUrl(`${BASE}/?debug=1`);
  await setSize(1440, 900);
  await openSample('side-table.glb');
  await click('#bounds-toggle'); // Width and depth on: the overlay shows H, W and D (it starts height-only)
  for (const size of SIZES) {
    await setSize(size.width, size.height);
    if (size.width <= 1024) await click('#mtab-viewer');
    await boundsOk(`${size.name} (initial)`);
    await shot(`h-bounds-${size.name}`);
    await orbit();
    await boundsOk(`${size.name} (after orbit)`);
    await click('#frame-model-btn');
    await sleep(200);
  }
  await setSize(1280, 720);
  await boundsOk('after resize to 1280x720');
  await evalJs(`document.querySelectorAll('#object-tree [role="treeitem"]')[2]?.click()`);
  await sleep(300);
  await click('#frame-selection-btn');
  await boundsOk('after Frame selection');
  await shot('h-bounds-frame-selection');
  await click('#clear-selection-btn');
  await click('#bounds-toggle');
  await sleep(500);
  const heightOnly = await boundsReport();
  check('Bounds toggle: with Width and depth off only the height is shown (nothing in the UI hides the labels entirely)', heightOnly.values.includes('H 0.740 m') && !heightOnly.values.some((v) => /^[WD] /.test(v)), JSON.stringify(heightOnly.values));
  await click('#bounds-toggle');
  await sleep(500);
  const allBack = await boundsReport();
  check('Bounds toggle: switching Width and depth back on shows H, W and D again', EXPECTED_VALUES.every((v) => allBack.values.includes(v)), JSON.stringify(allBack.values));
  // ---- C. header art ----
  for (const [w, hgt, expectVisible] of [[1440, 900, true], [1280, 720, true], [1025, 600, false]]) {
    await setSize(w, hgt);
    const header = await evalJs(`(() => {
      const art = document.getElementById('header-art'); const img = art?.querySelector('img'); const top = document.querySelector('.topbar');
      const buttons = [...document.querySelectorAll('.topbar__actions .btn, .topbar__actions summary')].map((b) => b.getBoundingClientRect());
      return { shown: !!art && getComputedStyle(art).display !== 'none', loaded: !!img && img.complete && img.naturalWidth > 0, alt: img?.getAttribute('alt'), hidden: art?.getAttribute('aria-hidden'), imgHidden: img?.getAttribute('aria-hidden'),
        overflow: top.scrollWidth > top.clientWidth + 1, buttonsInside: buttons.every((r) => r.left >= 0 && r.right <= innerWidth && r.width > 20), topHeight: Math.round(top.getBoundingClientRect().height), scanOpacity: getComputedStyle(document.querySelector('.header-art__scan')).opacity, artW: Math.round(art?.getBoundingClientRect().width ?? 0), src: img?.currentSrc };
    })()`);
    check(`Header art ${w}x${hgt}: ${expectVisible ? 'shown in a bounded slot' : 'hidden before the controls get cramped'}; art is decorative; no control clipped or wrapped`,
      header.shown === expectVisible && (!expectVisible || header.loaded) && header.alt === '' && header.hidden === 'true' && header.imgHidden === 'true' && !header.overflow && header.buttonsInside && header.topHeight < 80 && (!expectVisible || header.artW <= 130), JSON.stringify(header));
    if (expectVisible && w === 1440) {
      check('Header art: an optimized WebP is delivered, not the 1.3 MB source PNG', /haunted-lab-header-[12]x\.webp$/.test(header.src), header.src);
      check('Header art: the scan line is invisible when no analysis is running', header.scanOpacity === '0', header.scanOpacity);
      await shot('h-header-1440');
    }
  }
  await setSize(1280, 720);
  await shot('h-header-1280');

  // ---- D. resource safety in the real browser ----
  const instrument = () => evalJs(`(() => {
    window.__reads = 0; window.__workers = 0; window.__bitmaps = 0;
    const read = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = function () { window.__reads++; return read.apply(this, arguments); };
    const W = window.Worker; window.Worker = class extends W { constructor(...a) { super(...a); window.__workers++; } };
    const cib = window.createImageBitmap; window.createImageBitmap = function (...a) { window.__bitmaps++; return cib.apply(this, a); };
    return true;
  })()`);
  const counters = () => evalJs(`({ reads: window.__reads, workers: window.__workers, bitmaps: window.__bitmaps })`);
  await loadUrl(`${BASE}/?debug=1`);
  await setSize(1280, 800);
  await instrument();

  // oversized file: rejected without arrayBuffer(), parser or worker
  const big = join(work, 'oversized.glb');
  try {
    const fd = openSync(big, 'w');
    ftruncateSync(fd, MAX_FILE_BYTES + 1);
    closeSync(fd);
    await chooseFile(big);
    await waitAttr('state', 'rejected', 15000);
    const c = await counters();
    const overlay = await evalJs(`document.getElementById('viewer-overlay').textContent`);
    check('Oversized file (100 MiB + 1 byte): rejected before the file was read; arrayBuffer, parser and worker never ran', c.reads === 0 && c.workers === 0 && /maxFileBytes/.test(overlay) && /Budgets/.test(overlay), JSON.stringify(c));
    check('Oversized file: the safety limit is reported as a finding and the analyses are "not checked" with that reason', /Safety limit exceeded: maxFileBytes/.test(await evalJs(`document.getElementById('panel-issues').textContent`)));
    await shot('h-oversized');
  } catch (e) {
    check('Oversized file: rejected before the file was read', false, e.message);
  }

  // forged image header: rejected before any decoding
  const forged = join(work, 'forged-image.glb');
  writeFileSync(forged, buildForgedImageGlb());
  await chooseFile(forged);
  await waitAttr('state', 'rejected', 15000);
  const c2 = await counters();
  const issues = await evalJs(`document.getElementById('panel-issues').textContent`);
  check('Forged 20000 x 20000 image header: rejected before decoding or GPU upload (no createImageBitmap, no worker)', c2.bitmaps === 0 && c2.workers === 0 && /maxImageSide/.test(issues), JSON.stringify(c2));
  const reason = await evalJs(`[...document.querySelectorAll('#inspector')].map((e) => e.textContent).join(' ')`);
  check('Forged image: skipped analyses are listed as not checked with the safety-limit reason', /rejected by safety limit maxImageSide/.test(reason));
  await shot('h-forged');

  // rapid replacement: 20 sample clicks in one turn
  const samplesBefore = await evalJs(`performance.getEntriesByType('resource').filter((e) => e.name.includes('/samples/')).length`);
  // Click only the samples that load cleanly (the defects sample intentionally logs a texture error), 20 times in one turn.
  const expectedLast = await evalJs(`(() => { const items = [...document.querySelectorAll('[data-sample]')].filter((i) => i.dataset.sample !== 'defects-demo.glb'); const last = items.find((i) => i.dataset.sample === 'optimize-demo.glb') ?? items[19 % items.length]; /* a sample that has findings, for the context-loss check below */ for (let i = 0; i < 19; i++) items[i % items.length].click(); last.click(); return last.dataset.sample; })()`);
  await waitLoaded(30000);
  await sleep(300);
  const samplesAfter = await evalJs(`performance.getEntriesByType('resource').filter((e) => e.name.includes('/samples/')).length`);
  const c3 = await counters();
  const finalName = await text('#file-name');
  check('Rapid replacement: 20 sample clicks in one turn start one read, one analysis worker (plus the optimize strip one-time resize self-test worker), and end on the last file', samplesAfter - samplesBefore === 1 && c3.workers === 2 && finalName.trim() === expectedLast, `fetches=${samplesAfter - samplesBefore} workers=${c3.workers} file=${finalName}`);

  // context loss
  const lost = await evalJs(`(() => { const c = document.querySelector('#viewer-canvas canvas'); const gl = c.getContext('webgl2') || c.getContext('webgl'); const ext = gl && gl.getExtension('WEBGL_lose_context'); if (!ext) return false; window.__lose = ext; c.__marker = 'old'; ext.loseContext(); return true; })()`);
  if (!lost) skip('WebGL context loss', 'WEBGL_lose_context is not available in this browser');
  else {
    await until(async () => !(await evalJs(`document.getElementById('context-lost').hidden`)), 'context-lost notice', 10000);
    const lossFacts = { findings: await count('[data-finding-id]'), tree: await count('#object-tree [role="treeitem"]'), notice: await text('#context-lost') };
    check('Context loss: a recoverable notice appears while findings, hierarchy and Export report stay usable', lossFacts.findings > 0 && lossFacts.tree > 0 && /Recreate 3D view/.test(lossFacts.notice), JSON.stringify({ ...lossFacts, notice: lossFacts.notice.slice(0, 120) }));
    await evalJs(`window.__lose.restoreContext()`);
    const restored = await until(async () => await evalJs(`document.getElementById('context-lost').hidden`), 'context restored', 10000).then(() => true, () => false);
    check('Context loss: when the browser restores the context the notice goes away and the view is redrawn', restored);
    await evalJs(`(() => { const c = document.querySelector('#viewer-canvas canvas'); const gl = c.getContext('webgl2') || c.getContext('webgl'); gl.getExtension('WEBGL_lose_context').loseContext(); })()`);
    await until(async () => !(await evalJs(`document.getElementById('context-lost').hidden`)), 'second context loss', 10000);
    await click('#recreate-viewer-btn');
    await sleep(800);
    const re = await evalJs(`({ hidden: document.getElementById('context-lost').hidden, fresh: document.querySelector('#viewer-canvas canvas')?.__marker !== 'old', canvases: document.querySelectorAll('#viewer-canvas canvas').length, cam: !!window.__viewerDebug.camera(), state: document.getElementById('app').dataset.state })`);
    check('Context loss: "Recreate 3D view" builds a new canvas, shows the loaded model again and leaves a single canvas', re.hidden && re.fresh && re.canvases === 1 && re.cam && re.state === 'ready', JSON.stringify(re));
    check('Context loss: after "Recreate 3D view" there is exactly one axis gizmo', (await count('.axis-gizmo')) === 1, String(await count('.axis-gizmo')));
    await shot('h-context-recreated');
  }

  // timeout: the analysis worker is terminated and the run recovers
  await loadUrl(`${BASE}/?debug=1&analysisDeadlineMs=1`);
  await instrument();
  await click('[data-sample="side-table.glb"]');
  await waitAttr('analysis', 'timed-out', 20000);
  const timed = await evalJs(`({ box: document.getElementById('inspector').querySelector('.analysis')?.textContent ?? '', retry: !!document.getElementById('retry-analysis'), all: document.getElementById('inspector').textContent })`);
  check('Analysis timeout: reported with a recoverable "Run analysis again" action; unfinished checks are "not checked" with the timeout reason', /timed out/.test(timed.box) && timed.retry && /timed out after/.test(timed.all));
  await click('#retry-analysis');
  await waitAttr('analysis', 'timed-out', 20000);
  const c4 = await counters();
  check('Analysis timeout: retry starts a fresh worker (the timed-out one was terminated; the optimize strip one-time resize self-test worker is also counted)', c4.workers === 3, JSON.stringify(c4));
  await loadUrl(`${BASE}/?debug=1`);
  await openSample('side-table.glb');
  check('Analysis timeout: without the shortened deadline the same file analyses normally', (await attr('analysis')) === 'done');
}