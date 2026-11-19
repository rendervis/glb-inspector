// Real-browser verification of the "Reduce file size" workflow (headless Chrome/Edge over the DevTools protocol).
//   node scripts/verify-optimize.mjs preview [nocsp]    # serves dist/ (run `npm run build` first)
//   node scripts/verify-optimize.mjs dev     [nocsp]    # serves the Vite dev server
// Works offline: the only server is the app itself plus a canary that must receive nothing. Every check is reported as
// passed or failed; nothing is skipped silently. Exit codes: 0 passed | 1 a check failed | 2 environment | 3 timed out.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { countPixels, runHarness, sleep } from './browserHarness.mjs';
import { buildTextureProbeGlb, buildUnsupportedOptimizeGlb } from './fixtures.mjs';
import { encodePng, decodePng } from './pngTools.mjs';

const mode = process.argv[2] === 'dev' ? 'dev' : 'preview';
const noCsp = process.argv[3] === 'nocsp';
const root = resolve(import.meta.dirname, '..');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Read the embedded images of a GLB without any library: [{ bytes, mimeType }]. */
function glbImages(glb) {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(Buffer.from(glb.subarray(20, 20 + jsonLen)).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  return (json.images ?? []).map((img) => {
    const v = json.bufferViews[img.bufferView];
    const start = binStart + (v.byteOffset ?? 0);
    return { bytes: glb.subarray(start, start + v.byteLength), mimeType: img.mimeType };
  });
}

await runHarness({ mode, noCsp, root, globalTimeoutMs: 8 * 60 * 1000, body: async (ctx) => {
  const { send, evalJs, shot, chooseFile, until, check, canaryHits, requests, unexpected, work, BASE } = ctx;

  // ---- fixtures -------------------------------------------------------------------------------------------------------
  const W = 256, H = 128;
  const ramp = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) ramp.set([10, 20, 30, x], (y * W + x) * 4);
  const packed = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) packed.set([x * 4, y * 4, (x + y) * 2, 255], (y * 64 + x) * 4);
  const normalAlpha = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) normalAlpha.set([128, 128, 255, x === 5 ? 200 : 255], (y * 64 + x) * 4);
  const occlusion = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < occlusion.length; i += 4) occlusion.set([200, 200, 200, 255], i);
  const jpgRaw = new Uint8Array(128 * 128 * 3);
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) jpgRaw.set([x * 2, y * 2, 100 + ((x + y) >> 2)], (y * 128 + x) * 3);
  const jpegBytes = new Uint8Array(await sharp(jpgRaw, { raw: { width: 128, height: 128, channels: 3 } }).jpeg({ quality: 92 }).toBuffer());
  const probeEntries = [
    { bytes: encodePng(W, H, ramp), mimeType: 'image/png', slot: 'baseColorTexture' }, // image 0: colour map with an alpha ramp
    { bytes: encodePng(64, 64, packed), mimeType: 'image/png', slot: 'metallicRoughnessTexture' }, // image 1: packed channels
    { bytes: encodePng(64, 64, normalAlpha), mimeType: 'image/png', slot: 'normalTexture' }, // image 2: data map WITH transparency
    { bytes: jpegBytes, mimeType: 'image/jpeg', slot: 'baseColorTexture' }, // image 3: JPEG colour map
    { bytes: encodePng(64, 64, occlusion), mimeType: 'image/png', slot: 'occlusionTexture' }, // image 4: NOT selected
    { reuse: 0, slot: 'baseColorTexture' }, // texture 5 shares image 0 with texture 0
  ];
  const probeGlb = buildTextureProbeGlb(probeEntries);
  const probePath = join(work, 'probe.glb');
  writeFileSync(probePath, probeGlb);
  const unsupportedPath = join(work, 'unsupported.glb');
  writeFileSync(unsupportedPath, buildUnsupportedOptimizeGlb('nested-unknown-extension'));
  // A 1024 x 1024 colour map, big enough for "Max 512" to change the estimate.
  const bigPx = new Uint8Array(1024 * 1024 * 4);
  let seed = 12345;
  for (let p = 0; p < bigPx.length; p += 4) { seed = (seed * 1103515245 + 12345) >>> 0; bigPx.set([(seed >> 8) & 255, (seed >> 16) & 255, (p >> 10) & 255, 255], p); }
  const bigPath = join(work, 'big.glb');
  writeFileSync(bigPath, buildTextureProbeGlb([{ bytes: encodePng(1024, 1024, bigPx), mimeType: 'image/png', slot: 'baseColorTexture' }]));
  const demoBytes = readFileSync(join(root, 'public', 'samples', 'optimize-demo.glb'));

  // ---- helpers --------------------------------------------------------------------------------------------------------
  const attr = (n) => evalJs(`document.getElementById('app').dataset.${n}`);
  const waitAttr = (n, v, t = 30000) => until(async () => (await attr(n)) === v, `app ${n} = ${v}`, t);
  const loaded = async () => { await waitAttr('state', 'ready'); await waitAttr('analysis', 'done'); };
  const text = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
  const exists = (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})`);
  const click = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const optState = () => evalJs(`window.__optimizeDebug.state()`);
  const waitOpt = (s, t = 60000) => until(async () => (await optState()) === s, `optimize state ${s}`, t);
  const camera = () => evalJs(`JSON.stringify(window.__viewerDebug.camera())`);
  const modelCount = () => evalJs(`window.__viewerDebug.modelCount()`);
  const rect = () => evalJs(`(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
  const same = (a, b, tol = 2) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const loadPage = async () => {
    await send('Page.navigate', { url: `${BASE}/?debug=1` });
    await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs(`!!window.__optimizeDebug && !!window.__viewerDebug`)), 'page ready');
    await evalJs(`(() => {
      window.__blobs = new Map(); window.__revoked = []; window.__downloads = [];
      const create = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { const u = create(b); window.__blobs.set(u, b); return u; };
      const revoke = URL.revokeObjectURL.bind(URL); URL.revokeObjectURL = (u) => { window.__revoked.push(u); revoke(u); };
      const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push({ name: this.download, href: this.href }); return; } return click.call(this); };
      window.__progress = []; return true; })()`);
  };
  const press = async (key, code, vk, text) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
  };
  const setView = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  const openSample = async (name) => { await click(`[data-sample="${name}"]`); await loaded(); await sleep(400); };
  const advOpen = () => evalJs(`document.getElementById('opt-advanced').getAttribute('aria-expanded') === 'true'`);
  const waitResize = () => until(async () => (await evalJs(`window.__optimizeDebug.resize()`)) !== 'checking', 'resize self-test', 15000);
  const ensureAdvanced = async () => { if (!(await advOpen())) { await click('#opt-advanced'); await sleep(300); } await waitResize(); };
  const setSelect = (id, v) => evalJs(`(() => { const s = document.getElementById('${id}'); s.value = '${v}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // Before a run the strip shows an estimate block; after a verified run it shows the measured table. Both as rows.
  const estRows = () => evalJs(`[...document.querySelectorAll('#opt-estimate [data-row]')].map((r) => { const dd = r.querySelector('dd'); return { id: r.dataset.row, original: '', optimized: dd.childNodes[0].textContent.trim(), change: r.querySelector('.strip__change')?.textContent.trim() ?? '', estimate: dd.dataset.estimate === 'true' }; })`);
  // Cleanup is automatic (both switches on). To make a run that changes nothing, switch both off in Advanced.
  const cleanup = async (on) => { await ensureAdvanced(); await setBox('opt-dedup', on); await setBox('opt-prune', on); };
  const stripRows = () => evalJs(`[...document.querySelectorAll('#opt-comparison tbody tr')].map((tr) => { const t = tr.querySelectorAll('td'); return { id: tr.dataset.row, original: t[0].textContent.trim(), optimized: t[2].childNodes[0].textContent.trim(), change: tr.querySelector('.strip__change')?.textContent.trim() ?? '', estimate: t[2].dataset.estimate === 'true' }; })`);
  const setMax = (t, v) => evalJs(`(() => { const i = document.getElementById('opt-max-${t}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setBox = (id, on) => evalJs(`(() => { const c = document.getElementById('${id}'); c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const bytesDownloaded = async () => {
    const d = await evalJs(`(async () => { const d = window.__downloads.at(-1); if (!d) return null; const b = new Uint8Array(await window.__blobs.get(d.href).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return { name: d.name, href: d.href, b64: btoa(s) }; })()`);
    return d && { name: d.name, href: d.href, bytes: new Uint8Array(Buffer.from(d.b64, 'base64')) };
  };

  // =============================================================================================================================
  await loadPage();
  await setView(1280, 800);

  // ---- 1. the strip is visible at start, without opening anything --------------------------------------------------------------
  check('Strip: visible without opening anything, titled "Reduce file size" (Rescue Lab), with automatic cleanup, the resolution choice and the budget switch',
    (await evalJs(`(() => { const s = document.getElementById('optimize-strip'); const r = s.getBoundingClientRect(); return !s.hidden && r.height > 40 && r.width > 300 && /Reduce file size/.test(document.getElementById('strip-title').textContent) && /Rescue Lab/.test(document.querySelector('.strip__eyebrow').textContent) && !document.getElementById('opt-cleanup') && !!document.getElementById('opt-resize') && !!document.getElementById('opt-budget'); })()`)) === true);
  check('Strip: Advanced is collapsed at start, with an aria-expanded button and a hidden body',
    (await evalJs(`(() => { const t = document.getElementById('opt-advanced'); return t.tagName === 'BUTTON' && t.getAttribute('aria-expanded') === 'false' && document.getElementById('opt-advanced-body').hidden; })()`)) === true);
  check('Strip: with no model, Preview, Download and the Original/Optimized toggle are disabled and the status says a model must be opened first',
    (await evalJs(`['opt-preview', 'opt-download', 'opt-variant-original', 'opt-variant-optimized'].every((id) => document.getElementById(id).disabled)`)) === true && /Open a model first/.test(await text('#opt-status')), await text('#opt-status'));

  // ---- 2. estimates, keyboard, camera and the height budget ----------------------------------------------------------------------
  await openSample('optimize-demo.glb');
  await waitResize();
  await until(async () => { const r = await estRows(); return r.length === 2 && r.every((x) => x.estimate && !/measuring/.test(x.optimized)); }, 'estimates shown without any click', 15000);
  const est = await estRows();
  const bd = await evalJs(`[...document.querySelectorAll('#opt-breakdown [data-part]')].map((d) => d.dataset.part + '=' + d.querySelector('dd').textContent.trim())`);
  check('Before a run: the file is broken down into total, unique embedded images and "Other model data"; the estimate is labelled, "~" marks a change, and there is no table of guesses',
    bd.length === 3 && /Other model data/.test(await text('#opt-breakdown')) && /geometry, animation, JSON/.test(await text('#opt-breakdown')) && est.map((r) => r.id).join() === 'textureBytes,fileBytes' && est.every((r) => r.change === '(no change)' || (r.optimized.startsWith('~') && r.change.startsWith('~')))
      && (await text('#opt-estimate dt')) === 'Estimated texture data' && (await exists('#opt-estimate-note')) && !(await exists('#opt-comparison')) && !(await exists('#opt-result')), JSON.stringify({ bd, est }));
  await setView(1024, 600); // the smallest supported desktop size
  await sleep(600);
  const camBefore = await camera(), rectBefore = await rect();
  check('Layout 1024x600: the viewer keeps at least 240 px of height with the strip showing', rectBefore[3] >= 240, `${Math.round(rectBefore[3])} px`);
  await evalJs(`document.getElementById('opt-advanced').focus()`);
  await press('Enter', 'Enter', 13, '\r');
  await sleep(500);
  check('Advanced: opens from the keyboard (Enter) and exposes aria-expanded="true"', (await advOpen()) === true);
  check('Layout 1024x600: opening Advanced leaves the viewer rect unchanged and the viewer still at least 240 px tall', same(await rect(), rectBefore) && (await rect())[3] >= 240, `${rectBefore.map(Math.round)} -> ${(await rect()).map(Math.round)}`);
  check('Camera: opening Advanced does not move the camera', (await camera()) === camBefore);
  await shot('opt-advanced-1024x600');
  await press(' ', 'Space', 32, ' ');
  await sleep(500);
  check('Advanced: closes from the keyboard (Space) and the viewer keeps its rect and the camera', (await advOpen()) === false && same(await rect(), rectBefore) && (await camera()) === camBefore);
  await setView(1280, 800);
  await sleep(500);

  // ---- 3. accordions and tabs never resize the viewer ---------------------------------------------------------------------
  const camA = await camera();
  await ensureAdvanced();
  const rectWithAdvanced = await rect();
  await evalJs(`document.querySelectorAll('#inspector details').forEach((d) => { d.open = true; })`);
  for (const tab of ['materials', 'textures', 'issues']) { await click(`#tab-${tab}`); await sleep(120); }
  await evalJs(`document.querySelectorAll('#inspector details').forEach((d) => { d.open = false; })`);
  await sleep(250);
  check('Layout: opening and closing inspector accordions and switching tabs, with Advanced open, leaves the viewer rect unchanged', same(await rect(), rectWithAdvanced), `${rectWithAdvanced.map(Math.round)}`);
  check('Camera: unchanged through accordions and tabs', (await camera()) === camA);
  await click('#opt-advanced');
  await sleep(300);

  // ---- 4. cancel ----------------------------------------------------------------------------------------------------------
  await ensureAdvanced();
  await setBox('opt-dedup', true);
  await setMax(0, 64);
  await evalJs(`document.getElementById('opt-preview').click(); document.getElementById('opt-cancel').click();`);
  await sleep(500);
  check('Cancel: pressing Cancel immediately ends in "cancelled" with nothing kept', (await optState()) === 'cancelled' && /Cancelled/.test(await text('#opt-status')), await optState());
  check('Cancel: leaves 0 live workers, 0 tracked resources and 0 object URLs', (await evalJs(`[window.__optimizeDebug.liveWorkers(), window.__optimizeDebug.resource(), window.__optimizeDebug.liveUrls()].join(',')`)) === '0,0,0');
  check('Cancel: no copy is shown (single model, label hidden), Download stays disabled', (await modelCount()) === 1 && (await evalJs(`document.getElementById('variant-label').hidden`)) === true && (await evalJs(`document.getElementById('opt-download').disabled`)) === true);

  // ---- 5. the full workflow on the sample ---------------------------------------------------------------------------------
  await evalJs(`(() => { const obs = new MutationObserver(() => { const t = document.getElementById('opt-progress-text'); const p = document.getElementById('opt-progress'); if (t && p) window.__progress.push([p.value, t.textContent]); }); obs.observe(document.getElementById('strip-body'), { childList: true, subtree: true, characterData: true }); })()`);
  await ensureAdvanced();
  await setBox('opt-dedup', true);
  await setBox('opt-prune', true);
  await setMax(0, 128);
  await setMax(1, 64); // texture 1 shares its image with texture 0: the smaller value applies
  await sleep(200);
  check('Advanced: the texture table lists each texture with its size (moved here from the old Textures panel)', /512 \u00d7 512/.test(await text('[data-texture="0"]')) && (await exists('#opt-textures')));
  check('Textures: before processing no texture shows a result', (await evalJs(`[...document.querySelectorAll('.opt-result')].every((c) => c.textContent === '')`)) === true);
  const estBefore = await estRows();
  check('Estimates: before the run every value is an estimate, marked "~", with the visible note', estBefore.length === 2 && estBefore.every((r) => r.estimate) && (await exists('#opt-estimate-note')));
  const camRun = await camera();
  await click('#opt-preview');
  await waitOpt('done');
  const progress = await evalJs(`window.__progress`);
  const values = progress.map((p) => p[0]);
  check('Progress: values came from completed steps, never decreased and never reached 100% before the result', progress.length > 0 && values.every((v, i) => i === 0 || v >= values[i - 1]) && values.every((v) => v < 100), JSON.stringify(progress.slice(-3)));
  await sleep(300);
  const meas = await stripRows();
  const truth = await evalJs(`window.__optimizeDebug.comparison()`);
  const ID = { triangles: 'triangles', textures: 'textures', textureBytes: 'textureBytes', fileBytes: 'bytes' };
  check('Result: the measured table now reads "Optimized", no row is an estimate, and the estimate block and its note are gone', (await text('#opt-column')) === 'Optimized' && meas.length === 4 && meas.every((r) => !r.estimate) && !(await exists('#opt-estimate')) && !(await exists('#opt-estimate-note')), JSON.stringify(meas));
  const headline = await text('#opt-result');
  const measuredFile = truth.find((x) => x.id === 'bytes');
  check('Result: the dominant line is "Original size \u2192 Optimized size \u00b7 X% smaller" from the MEASURED sizes', /^\d[\d.]* (B|KiB|MiB) \u2192 \d[\d.]* (B|KiB|MiB) \u00b7 [\d.<]+% smaller$/.test(headline) && headline.startsWith(measuredFile.original) && headline.includes(measuredFile.optimized), headline);
  const proof = await evalJs(`[...document.querySelectorAll('#opt-proof li')].map((li) => li.dataset.proof + ':' + li.dataset.status)`);
  check('Proof: parts, material slots, variants, geometry and validator are each shown, derived from the real checks (all preserved on the demo)', proof.join() === 'parts:preserved,materials:preserved,variants:preserved,geometry:preserved,validator:preserved' && /Parts and hierarchy preserved/.test(await text('#opt-proof')) && /No new validator errors/.test(await text('#opt-proof')), proof.join());
  check('Explanation: "What was done" names the ghost data removed, the resized image and what was kept, from the run', /Ghost data removed|Ghost data check ran/.test(await text('#opt-explain')) && /resized 512 \u00d7 512 to 64 \u00d7 64/.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 200));
  check('Result: the four strip rows equal VerifyResult.comparison.rows (original and optimized text)',
    !!truth && meas.every((r) => { const t = truth.find((x) => x.id === ID[r.id]); return !!t && t.original === r.original && t.optimized === r.optimized; }), JSON.stringify({ meas, truth }));
  // an estimated change is written "~-12.3%"; the direction is the sign after the "~"
  const dir = (r) => { const c = r.change.replace(/^~/, ''); return c.startsWith('-') ? 'down' : c.startsWith('+') ? 'up' : 'same'; };
  check('Result: estimate and measured values go the same direction for file size and texture size on optimize-demo.glb',
    ['fileBytes', 'textureBytes'].every((id) => dir(estBefore.find((r) => r.id === id)) === 'down' && dir(meas.find((r) => r.id === id)) === 'down'), JSON.stringify({ estBefore, meas }));
  check('Result: status says the copy is ready and the original is preserved', /Copy ready/.test(await text('#opt-status')) && /Original preserved/.test(await text('#opt-preserved')), await text('#opt-status'));
  check('Result: texture 0/1 show before/after sizes for the shared image (64 px applied), the unselected texture 2 shows none',
    /512 \u00d7 512 to 64 \u00d7 64/.test(await text('[data-texture="0"] .opt-result')) && /512 \u00d7 512 to 64 \u00d7 64/.test(await text('[data-texture="1"] .opt-result')) && (await text('[data-texture="2"] .opt-result')) === '', await text('[data-texture="0"] .opt-result'));
  const sem = await evalJs(`window.__optimizeDebug.semantics()`);
  check('Result: names, hierarchy, materials, extras, variants and geometry are preserved (no semantic check reports a change)', !!sem && sem.length >= 9 && sem.every((c) => c.status !== 'changed') && sem.some((c) => c.id === 'geometry' && c.status === 'preserved'), JSON.stringify(sem));
  const tri = meas.find((r) => r.id === 'triangles');
  check('Result: geometry preserved (same triangle count) and texture resolution lowered for the resized images', tri.original === tri.optimized && dir(tri) === 'same' && (await evalJs(`window.__optimizeDebug.images().filter((i) => i.status === 'resized').length`)) === 1);
  check('Result: no workers, resources or URLs are left after the run', (await evalJs(`[window.__optimizeDebug.liveWorkers(), window.__optimizeDebug.resource(), window.__optimizeDebug.liveUrls()].join(',')`)) === '0,0,0');
  check('Camera: producing the copy did not move the camera', (await camera()) === camRun);
  await shot('opt-result');

  // ---- 6. Original / Optimized: one model, same camera, same view mode, not blank --------------------------------------------
  const area = await rect();
  const canvasArea = { x: Math.round(area[0]), y: Math.round(area[1]), w: Math.round(area[2]), h: Math.round(area[3]) };
  const modelPixels = (img) => countPixels(img, canvasArea, (r, g, b) => r > 150 && g > 120 && b > 90);
  const camToggle = await camera();
  const camObj = JSON.parse(camToggle);
  const rectToggle = await rect();
  const counts = [], pixels = {}, rectMoves = [];
  let firstOptimized = null;
  for (const variant of ['optimized', 'original', 'optimized', 'original', 'optimized']) {
    await click(`#opt-variant-${variant}`);
    await sleep(700);
    counts.push(await modelCount());
    const img = await shot(`opt-${variant}`);
    pixels[variant] = modelPixels(img);
    const camNow = await camera();
    if (camNow !== camToggle) counts.push('camera moved');
    if (!firstOptimized) firstOptimized = camNow;
    if (!same(await rect(), rectToggle, 0.5)) rectMoves.push(variant);
  }
  check('Camera: the first optimized display uses the original camera (position, target, zoom, fov all equal)', firstOptimized === camToggle && typeof camObj.zoom === 'number' && typeof camObj.fov === 'number', firstOptimized + ' vs ' + camToggle);
  check('Canvas: the canvas client size is unchanged across every variant switch', rectMoves.length === 0, JSON.stringify(rectMoves));
  check('Toggle: exactly one model is rendered after every switch, and the camera (position, target, zoom) never moves', counts.every((c) => c === 1), JSON.stringify(counts));
  check('Toggle: the segmented control reflects the choice and the label says which model is shown', (await evalJs(`document.getElementById('opt-variant-optimized').checked`)) === true && /Showing: Optimized copy/.test(await text('#variant-label')) && (await evalJs(`document.getElementById('variant-label').className.includes('optimized')`)) === true);
  check('Toggle: both models render something (re-upload after freeing GPU memory works)', pixels.optimized > 500 && pixels.original > 500, `optimized ${pixels.optimized} px, original ${pixels.original} px`);
  await click('#opt-variant-original');
  await sleep(300);
  await evalJs(`document.querySelector('[data-mode="wireframe"]').click()`);
  await sleep(300);
  await click('#opt-variant-optimized');
  await sleep(500);
  check('Toggle: the view mode (Wireframe) stays active across the switch', (await evalJs(`document.querySelector('[data-mode="wireframe"]').getAttribute('aria-checked')`)) === 'true' && (await modelCount()) === 1);
  await evalJs(`document.querySelector('[data-mode="material"]').click()`);
  check('Original stays available: the file name and original findings are still those of the original', /optimize-demo\.glb/.test(await text('#file-name')) && !/optimized/.test(await text('#file-name')));
  await shot('opt-strip-done');

  // ---- 6b. amber Download copy, strip footprint, select labels and overflow at three sizes (copy verified, Download enabled) ----------
  const stripProbe = () => evalJs(`(() => {
    const px = (c) => c.match(/[\\d.]+/g).slice(0, 3).map(Number);
    const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const d = document.getElementById('opt-download'), cs = getComputedStyle(d), bg = px(cs.backgroundColor), fg = px(cs.color);
    const l1 = lum(bg), l2 = lum(fg), contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const strip = document.getElementById('optimize-strip'), sr = strip.getBoundingClientRect();
    const max = parseFloat(getComputedStyle(strip).maxHeight);
    const v = document.querySelector('.viewer-pane').getBoundingClientRect();
    const de = document.documentElement;
    const cols = getComputedStyle(document.querySelector('.strip__main')).gridTemplateColumns.split(' ').length;
    const labelFits = (id) => { const s = document.getElementById(id), c = getComputedStyle(s); const g = document.createElement('canvas').getContext('2d'); g.font = c.font;
      const need = g.measureText(s.options[s.selectedIndex].text).width + parseFloat(c.paddingLeft) + parseFloat(c.paddingRight) + 22;
      return { id, text: s.options[s.selectedIndex].text, need: Math.round(need), width: s.clientWidth, ok: s.scrollWidth <= s.clientWidth && need <= s.clientWidth + 0.5 }; };
    // the figures must never sit under the actions, the status or the proof (all compared in the same layout)
    // the main actions and the result line must not be hidden by the strip's own scrolling (strip box vs. their boxes)
    document.getElementById('strip-body').scrollTop = 0; // measured from the top of the strip, as a user first sees it
    window.scrollTo(0, 0);
    const sBox = document.getElementById('optimize-strip').getBoundingClientRect();
    const visibleInStrip = ['opt-preview', 'opt-download', 'opt-result'].map((id) => { const e = document.getElementById(id); if (!e) return { id, ok: id === 'opt-result' ? true : false }; const r = e.getBoundingClientRect(); return { id, ok: r.width > 0 && r.top >= sBox.top - 1 && r.bottom <= sBox.bottom + 1 && r.left >= sBox.left - 1 && r.right <= sBox.right + 1 }; });
    const hit = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    // no figure may be cut off: every cell of the measured table fits inside itself and inside the strip
    const stripBox = document.getElementById('optimize-strip').getBoundingClientRect();
    const clipped = [...document.querySelectorAll('#opt-comparison th, #opt-comparison td')].filter((c) => { const r = c.getBoundingClientRect(); return c.scrollWidth > c.clientWidth + 1 || r.right > stripBox.right + 1; }).map((c) => c.textContent.trim().slice(0, 24));
    const tbl = document.querySelector('.strip__col--table').getBoundingClientRect();
    const overlap = [...document.querySelectorAll('#opt-preview, #opt-download, #opt-status, #opt-proof, .strip__toggle')].filter((e) => e.getBoundingClientRect().width > 0 && hit(tbl, e.getBoundingClientRect())).map((e) => e.id || e.className);
    d.scrollIntoView({ block: 'center' });
    const dr = d.getBoundingClientRect();
    const reach = dr.width > 0 && dr.top >= 0 && dr.bottom <= innerHeight && dr.left >= 0 && dr.right <= innerWidth;
    window.scrollTo(0, 0);
    return { overlap, clipped, visibleInStrip, disabled: d.disabled, bg, contrast, stripH: sr.height, max, stripW: sr.width, viewerH: v.height, overflowX: de.scrollWidth - innerWidth, bodyOverflowX: document.body.scrollWidth - innerWidth, cols, reach, labels: [labelFits('opt-resize')] };
  })()`);
  for (const [w, h] of [[1440, 900], [1280, 800], [1024, 600], [390, 844]]) {
    await setView(w, h);
    await sleep(600);
    const p = await stripProbe();
    const tag = `Layout ${w}x${h}`;
    const detail = JSON.stringify(p);
    check(`${tag}: no horizontal overflow of the page`, p.overflowX <= 0 && p.bodyOverflowX <= 0 && p.stripW <= w, detail);
    check(`${tag}: the measured table and result do not overlap the actions, the status or the proof`, p.overlap.length === 0, JSON.stringify(p.overlap));
    check(`${tag}: no figure of the measured table is cut off (every cell fits, change text included)`, p.clipped.length === 0, JSON.stringify(p.clipped));
    if (w >= 1024) check(`${tag}: Create, Download and the result line are visible in the strip without scrolling it`, p.visibleInStrip.every((v) => v.ok), JSON.stringify(p.visibleInStrip));
    if (w !== 1280) {
      check(`${tag}: Download optimized GLB is enabled, amber (about rgb(242,140,40)) with dark text at 4.5:1 or better`, p.disabled === false && p.bg.every((v, i) => Math.abs(v - [242, 140, 40][i]) <= 6) && p.contrast >= 4.5, `bg ${p.bg} contrast ${p.contrast.toFixed(2)}`);
      check(`${tag}: the strip is at most --strip-max tall and the Download button can be reached`, (p.max === null || p.stripH <= p.max + 1) && p.reach, `strip ${Math.round(p.stripH)} px, max ${p.max === null ? 'none (stacked, page scrolls)' : Math.round(p.max)}, reachable ${p.reach}`);
    }
    if (w >= 1024) check(`${tag}: the viewer pane keeps at least 240 px with the strip showing`, p.viewerH >= 240, `${Math.round(p.viewerH)} px`);
    if (w === 390) check(`${tag}: the strip columns stack into one`, p.cols === 1, `columns ${p.cols}`);
    if (w >= 1280 || w === 390) check(`${tag}: the texture-resolution select shows its full selected label`, p.labels.every((l) => l.ok), JSON.stringify(p.labels));
    if (w === 1440 || w === 390) await shot(`opt-strip-done-${w}x${h}`);
  }
  await setView(1280, 800);
  await sleep(500);

  // ---- 7. download: name, bytes, status, staleness, URL revocation, re-open and re-inspect -----------------------------------
  await click('#opt-download');
  await sleep(300);
  const dl = await bytesDownloaded();
  check('Download: the status says "Download started"', /Download started/.test(await text('#opt-status')), await text('#opt-status'));
  check('Download: the file is named <original>-optimized.glb', dl?.name === 'optimize-demo-optimized.glb', dl?.name);
  check('Download: the bytes are a different, smaller GLB than the original', !!dl && sha(dl.bytes) !== sha(demoBytes) && dl.bytes.length < demoBytes.length, `${demoBytes.length} -> ${dl?.bytes.length}`);
  check('Download: the object URL is still live right after the click (it is revoked later, not immediately)', (await evalJs(`window.__optimizeDebug.liveUrls()`)) === 1 && (await evalJs(`window.__revoked.includes(${JSON.stringify(dl?.href)})`)) === false);
  await setSelect('opt-resize', '1024');
  await sleep(300);
  check('Stale: changing a dropdown disables Download and says the options changed', (await evalJs(`document.getElementById('opt-download').disabled`)) === true && /options changed/i.test(await text('#opt-status')), await text('#opt-status'));
  const staleBytes = await evalJs(`(window.__optimizeDebug.forceDownload(), window.__downloads.length)`);
  check('Stale: a scripted download attempt is refused (no second download)', staleBytes === 1, String(staleBytes));
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  check('Stale: previewing again enables Download', (await evalJs(`document.getElementById('opt-download').disabled`)) === false && /Copy ready/.test(await text('#opt-status')), await text('#opt-status'));
  await ensureAdvanced();
  await click('#opt-discard');
  await sleep(300);
  check('Discard: revokes the download URL, clears the copy and shows only the original', (await evalJs(`window.__revoked.includes(${JSON.stringify(dl?.href)}) && window.__optimizeDebug.liveUrls() === 0`)) === true && (await evalJs(`document.getElementById('variant-label').hidden`)) === true && (await modelCount()) === 1);
  const reopen = join(work, 'optimize-demo-optimized.glb');
  writeFileSync(reopen, dl.bytes);
  await chooseFile(reopen);
  await loaded();
  check('Re-open: the downloaded GLB loads and is re-inspected with no errors', /optimize-demo-optimized\.glb/.test(await text('#file-name')) && Number(await text('[data-stat="errors"] .chip-stat__value')) === 0, await text('#file-name'));

  // ---- 7b. estimates react to the dropdowns; "(no change)"; a no-op run ----------------------------------------------------------
  await loadPage();
  await setView(1280, 800);
  await chooseFile(bigPath);
  await loaded();
  await waitResize();
  await until(async () => (await estRows()).length === 2 && (await estRows()).every((x) => !/measuring/.test(x.optimized)), 'estimates for the large texture', 15000);
  await cleanup(false);
  await setSelect('opt-resize', 'keep');
  await sleep(300);
  const same0 = await estRows();
  check('Estimates: cleanup off + "Keep texture resolution" shows "(no change)" everywhere, and Create is disabled', same0.length === 2 && same0.every((r) => r.change === '(no change)') && (await evalJs(`document.getElementById('opt-preview').disabled`)) === true, JSON.stringify(same0));
  await setSelect('opt-resize', '512');
  await sleep(300);
  const r512 = await estRows();
  const pick = (rows, id) => rows.find((r) => r.id === id);
  check('Estimates: allowing resizing to 512 px changes the texture size estimate (down) and the file size estimate, and enables Preview',
    pick(r512, 'textureBytes').optimized !== pick(same0, 'textureBytes').optimized && dir(pick(r512, 'textureBytes')) === 'down' && pick(r512, 'fileBytes').optimized !== pick(same0, 'fileBytes').optimized && (await evalJs(`document.getElementById('opt-preview').disabled`)) === false, JSON.stringify(pick(r512, 'textureBytes')));
  await shot('opt-estimate-512');

  // ---- 8. closed-form texture checks ----------------------------------------------------------------------------------------
  await loadPage();
  await setView(1280, 800);
  await chooseFile(probePath);
  await loaded();
  await waitResize();
  await ensureAdvanced();
  await setMax(0, 128);
  await setMax(5, 64); // shared with texture 0: image 0 must end up 64 px wide (smallest value)
  await setMax(1, 32);
  await setMax(2, 32);
  await setMax(3, 64);
  // texture 4 (image 4) is deliberately left empty
  await click('#opt-preview');
  await waitOpt('done');
  const resultText = {};
  for (const t of [0, 1, 2, 3, 4, 5]) resultText[t] = await text(`[data-texture="${t}"] .opt-result`);
  check('Textures: the shared image got the smallest requested size and every affected texture reports it', /256 \u00d7 128 to 64 \u00d7 32/.test(resultText[0]) && /256 \u00d7 128 to 64 \u00d7 32/.test(resultText[5]), JSON.stringify(resultText));
  check('Textures: the data map with transparency was kept unchanged, with the reason', /Kept original: .*transparency/.test(resultText[2]), resultText[2]);
  check('Textures: the unselected texture shows no result', resultText[4] === '');
  await click('#opt-download');
  await sleep(300);
  const out = await bytesDownloaded();
  const imgs = glbImages(out.bytes), srcs = probeEntries.filter((e) => e.bytes);
  const alphaImg = decodePng(imgs[0].bytes);
  let alphaMax = 0, rgbMax = 0, fine = alphaImg.width === 64 && alphaImg.height === 32;
  if (fine) for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) {
    const i = (y * 64 + x) * 4, a = alphaImg.rgba[i + 3];
    alphaMax = Math.max(alphaMax, Math.abs(a - (4 * x + 2))); // mean of alpha 4x..4x+3 is 4x+1.5, rounded up
    rgbMax = Math.max(rgbMax, a === 0 ? 0 : (Math.abs(alphaImg.rgba[i] - 10) + 0) * a / 255, a === 0 ? 0 : Math.abs(alphaImg.rgba[i + 1] - 20) * a / 255, a === 0 ? 0 : Math.abs(alphaImg.rgba[i + 2] - 30) * a / 255);
  }
  check('Alpha: a colour map\'s alpha channel is exactly the closed-form box average, and colour error weighted by alpha is within 2 levels', fine && alphaMax === 0 && rgbMax <= 2, `size ${alphaImg.width}x${alphaImg.height}, alpha error ${alphaMax}, weighted colour error ${rgbMax.toFixed(2)}`);
  const packedImg = decodePng(imgs[1].bytes);
  let packedErr = 0;
  if (packedImg.width === 32 && packedImg.height === 32) for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4;
    packedErr = Math.max(packedErr, Math.abs(packedImg.rgba[i] - (8 * x + 2)), Math.abs(packedImg.rgba[i + 1] - (8 * y + 2)), Math.abs(packedImg.rgba[i + 2] - (4 * x + 4 * y + 2)), Math.abs(packedImg.rgba[i + 3] - 255));
  } else packedErr = 999;
  check('Packed channels: R, G, B and A of a metallic-roughness map are exactly the closed-form average (no colour conversion, no premultiplication)', packedErr === 0, `max error ${packedErr}`);
  check('Unselected / protected images: the data map with transparency and the unselected occlusion map are byte-identical to the originals', sha(imgs[2].bytes) === sha(probeEntries[2].bytes) && sha(imgs[4].bytes) === sha(probeEntries[4].bytes));
  const jpg = await sharp(Buffer.from(imgs[3].bytes)).raw().toBuffer({ resolveWithObject: true });
  const jpgSrc = await sharp(Buffer.from(jpegBytes)).raw().toBuffer({ resolveWithObject: true });
  let jpgErr = 0;
  const ch = jpg.info.channels;
  if (jpg.info.width === 64 && jpg.info.height === 64) {
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) s += jpgSrc.data[((2 * y + dy) * 128 + 2 * x + dx) * jpgSrc.info.channels + c];
      jpgErr += Math.abs(jpg.data[(y * 64 + x) * ch + c] - s / 4);
    }
    jpgErr /= 64 * 64 * 3;
  } else jpgErr = 999;
  check('JPEG: a colour map stays a JPEG at the requested size, with a mean error of at most 4 levels', imgs[3].mimeType === 'image/jpeg' && jpgErr <= 4, `mean error ${jpgErr.toFixed ? jpgErr.toFixed(2) : jpgErr}`);
  void srcs;
  await ensureAdvanced();
  await click('#opt-discard');

  // ---- 8b. a run where every selected change is skipped says so, with the reasons ----------------------------------------------
  await cleanup(false);
  for (const t of [0, 1, 2, 3, 4, 5]) await setMax(t, '');
  await setMax(2, 32); // the data map with transparency: protected, so nothing can change
  await sleep(300);
  await click('#opt-preview');
  await waitOpt('unchanged', 20000);
  await sleep(300);
  check('No-op run: the status says "No changes made" and lists the reason (transparency), with no copy and Download disabled',
    /^No changes made/.test(await text('#opt-status')) && /transparency/.test(await text('#opt-reasons')) && (await evalJs(`document.getElementById('opt-download').disabled`)) === true && (await evalJs(`document.getElementById('variant-label').hidden`)) === true, `${await text('#opt-status')} | ${await text('#opt-reasons')}`);
  check('No-op run: the Advanced table shows the same reason on the texture row', /Kept original: .*transparency/.test(await text('[data-texture="2"] .opt-result')), await text('[data-texture="2"] .opt-result'));

  // ---- 9. unsupported content is refused, with no damaged export ------------------------------------------------------------
  await chooseFile(unsupportedPath);
  await loaded();
  await waitResize();
  await ensureAdvanced();
  await setBox('opt-dedup', true);
  await click('#opt-preview');
  await waitOpt('refused', 20000);
  await sleep(300);
  const refusal = `${await text('#opt-status')} | ${await text('#opt-reasons')}`;
  check('Unsupported content: refused by name before anything is rewritten, with no download offered', /VENDOR_unknown_shine/.test(refusal) && /Nothing was rewritten/.test(refusal) && (await evalJs(`document.getElementById('opt-download').disabled`)) === true, refusal);
  check('Unsupported content: nothing left behind (0 workers, 0 resources, no copy)', (await evalJs(`[window.__optimizeDebug.liveWorkers(), window.__optimizeDebug.resource()].join(',')`)) === '0,0' && (await evalJs(`document.getElementById('variant-label').hidden`)) === true);

  // ---- 10. a different model cancels a running optimization ----------------------------------------------------------------------
  await openSample('optimize-demo.glb');
  await waitResize();
  await sleep(200);
  await evalJs(`document.getElementById('opt-preview').click(); document.querySelector('[data-sample="side-table.glb"]').click();`);
  await loaded();
  await sleep(600);
  check('New model: opening another file cancels a running optimization and leaves nothing behind', (await optState()) === 'idle' && (await evalJs(`[window.__optimizeDebug.liveWorkers(), window.__optimizeDebug.resource(), window.__optimizeDebug.liveUrls()].join(',')`)) === '0,0,0' && /side-table\.glb/.test(await text('#file-name')));

  // ---- 11. scope + network ------------------------------------------------------------------------------------------------------
  await waitResize();
  await ensureAdvanced();
  const controls = await evalJs(`[...document.querySelectorAll('#optimize-strip button, #optimize-strip input, #optimize-strip select, #optimize-strip option, #optimize-strip label')].map((e) => (e.id + ' ' + e.textContent + ' ' + (e.getAttribute('aria-label') || '')).trim()).join(' | ')`);
  check('Scope: nothing in the strip, including Advanced, offers geometry simplification, UV repair or topology repair', !/simplif|decimat|repair|topolog|weld/i.test(controls + ' ' + (await text('#optimize-strip'))), controls.slice(0, 160));
  await shot('opt-strip-final');
  const foreign = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:') && !u.startsWith('ws://127.0.0.1') && !u.endsWith('/control'));
  check('Network: every request in the whole run stayed on the app origin and the canary received nothing', foreign.length === 0 && canaryHits.length === 0, foreign.concat(canaryHits).join(', '));
  check('No unexpected console errors, exceptions or CSP violations during the whole run', unexpected.length === 0, unexpected.join(' | '));
} });
