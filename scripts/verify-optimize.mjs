// Real-browser verification of the "Reduce file size" workflow (headless Chrome/Edge over the DevTools protocol).
//   node scripts/verify-optimize.mjs preview [nocsp]    # serves dist/ (run `npm run build` first)
//   node scripts/verify-optimize.mjs dev     [nocsp]    # serves the Vite dev server
// Works offline: the only server is the app itself plus a canary that must receive nothing. Every check is reported as
// passed or failed; nothing is skipped silently. Exit codes: 0 passed | 1 a check failed | 2 environment | 3 timed out.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { countPixels, diffFraction, runHarness, sleep } from './browserHarness.mjs';
import { buildAnimatedRootGlb, buildNormalMappedUvGlb, buildUvFlowsGlb, buildInstancedGlb, buildTransformedGlb, buildTextureProbeGlb, buildUnsupportedOptimizeGlb } from './fixtures.mjs';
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

/** World-space bounds {min, max} of the default scene of a GLB (float POSITION data, node TRS, no instancing), read without any library. */
function glbWorldBounds(glb) {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(Buffer.from(glb.subarray(20, 20 + jsonLen)).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
  const local = (n) => {
    if (n.matrix) return n.matrix;
    const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1], [sx, sy, sz] = n.scale ?? [1, 1, 1], [tx, ty, tz] = n.translation ?? [0, 0, 0];
    return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0, 2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
      2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
  };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const visit = (i, parent) => {
    const n = json.nodes[i], m = mul(parent, local(n));
    if (n.mesh !== undefined) {
      for (const p of json.meshes[n.mesh].primitives) {
        const acc = json.accessors[p.attributes.POSITION], view = json.bufferViews[acc.bufferView];
        if (acc.componentType !== 5126) throw new Error('glbWorldBounds reads float positions only');
        const stride = view.byteStride ?? 12, base = binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
        for (let v = 0; v < acc.count; v++) {
          const o = base + v * stride, x = dv.getFloat32(o, true), y = dv.getFloat32(o + 4, true), z = dv.getFloat32(o + 8, true);
          for (let k = 0; k < 3; k++) { const w = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k]; if (w < min[k]) min[k] = w; if (w > max[k]) max[k] = w; }
        }
      }
    }
    for (const c of n.children ?? []) visit(c, m);
  };
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const r of json.scenes[json.scene ?? 0].nodes) visit(r, I);
  return { min, max };
}
/** The point of a box an anchor puts at the origin (Keep original = the origin itself). */
const anchorPoint = (kind, b, custom = [0, 0, 0]) => {
  const c = [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2);
  return kind === 'floor' ? [c[0], b.min[1], c[2]] : kind === 'wall' ? [c[0], c[1], b.min[2]] : kind === 'ceiling' ? [c[0], b.max[1], c[2]] : kind === 'custom' ? [0, 1, 2].map((k) => b.min[k] + custom[k]) : [0, 0, 0];
};

await runHarness({ mode, noCsp, root, globalTimeoutMs: 20 * 60 * 1000, body: async (ctx) => {
  const { send, evalJs, shot, chooseFile, until, check, skip, canaryHits, requests, unexpected, work, BASE } = ctx;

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
  const rect = () => evalJs(`(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return [r.x + scrollX, r.y + scrollY, r.width, r.height]; })()`);
  const same = (a, b, tol = 2) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const loadPage = async () => {
    const navigate = async () => {
      await send('Page.navigate', { url: `${BASE}/?debug=1` });
      await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs(`!!window.__optimizeDebug && !!window.__viewerDebug`)), 'page ready');
    };
    await navigate();
    // Budgets and the destination persist in localStorage (glb-inspector.*): reset them so every section starts from the defaults.
    await evalJs(`localStorage.clear()`);
    await navigate();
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
  // Texture re-encoding is on by default and changes sizes and formats; the exact checks below are about resizing alone, so opening Advanced switches it off.
  const encodeBox = (on) => evalJs(`(() => { const c = document.getElementById('opt-encode'); if (!c || c.checked === ${on}) return false; c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const ensureAdvanced = async () => { if (!(await advOpen())) { await click('#opt-advanced'); await sleep(300); } await waitResize(); await encodeBox(false); };
  const setSelect = (id, v) => evalJs(`(() => { const s = document.getElementById('${id}'); s.value = '${v}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // Before a run the strip shows an estimate block; after a verified run it shows the measured table. Both as rows.
  const estRows = () => evalJs(`[...document.querySelectorAll('#opt-estimate [data-row]')].map((r) => { const dd = r.querySelector('dd'); return { id: r.dataset.row, original: '', optimized: dd.childNodes[0].textContent.trim(), change: r.querySelector('.strip__change')?.textContent.trim() ?? '', estimate: dd.dataset.estimate === 'true' }; })`);
  // Cleanup is automatic (both switches on). To make a run that changes nothing, switch both off in Advanced.
  const cleanup = async (on) => { await ensureAdvanced(); await setBox('opt-dedup', on); await setBox('opt-prune', on); };
  const stripRows = () => evalJs(`[...document.querySelectorAll('#opt-comparison tbody tr')].map((tr) => { const t = tr.querySelectorAll('td'); return { id: tr.dataset.row, original: t[0].textContent.trim(), optimized: t[2].childNodes[0].textContent.trim(), change: tr.querySelector('.strip__change')?.textContent.trim() ?? '', estimate: t[2].dataset.estimate === 'true' }; })`);
  const setMax = (t, v) => evalJs(`(() => { const i = document.getElementById('opt-max-${t}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setBox = (id, on) => evalJs(`(() => { const c = document.getElementById('${id}'); c.checked = ${on}; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const setField = (id, v) => evalJs(`(() => { const i = document.getElementById('${id}'); i.value = '${v}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // The file-size target and the largest texture side now come from the Budgets dialog (no checkbox, no max field, no Resize dropdown).
  const setBudgets = async ({ mib, side }) => {
    await click('#budgets-open');
    await sleep(200);
    if (mib !== undefined) await setField('threshold-input', mib);
    if (side !== undefined) await setField('max-texture-input', side);
    await click('#budgets-close');
    await sleep(300);
  };
  const bytesDownloaded = async () => {
    const d = await evalJs(`(async () => { const d = window.__downloads.at(-1); if (!d) return null; const b = new Uint8Array(await window.__blobs.get(d.href).arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return { name: d.name, href: d.href, b64: btoa(s) }; })()`);
    return d && { name: d.name, href: d.href, bytes: new Uint8Array(Buffer.from(d.b64, 'base64')) };
  };

  // =============================================================================================================================
  await loadPage();
  await setView(1280, 800);

  // ---- 1. the strip is visible at start, without opening anything --------------------------------------------------------------
  check('Strip: visible without opening anything, titled "Reduce file size" (Rescue Lab), with automatic cleanup, the target line from Budgets, Edit budgets and the read-only texture limit line, with the lowest-resolution choice not in the main column (no budget switch, no max field, no Resize dropdown)',
    (await evalJs(`(() => { const s = document.getElementById('optimize-strip'); const r = s.getBoundingClientRect(); return !s.hidden && r.height > 40 && r.width > 300 && /Reduce file size/.test(document.getElementById('strip-title').textContent) && /Rescue Lab/.test(document.querySelector('.strip__eyebrow').textContent) && !document.getElementById('opt-cleanup') && !document.getElementById('opt-resize') && !document.getElementById('opt-budget') && !document.getElementById('opt-budget-max') && !document.getElementById('opt-budget-floor') && /^Textures: at most \\d+ px \\(Budgets\\)$/.test(document.getElementById('opt-texture-limit-line').textContent.trim()) && !!document.getElementById('opt-edit-budgets') && /^Target: .* from Budgets \\(/.test(document.getElementById('opt-target-line').textContent); })()`)) === true);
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
  await setView(1024, 600); // the Narrow_Layout limit (tabs, one panel at a time)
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
    return { overlap, clipped, visibleInStrip, disabled: d.disabled, bg, contrast, stripH: sr.height, max, stripW: sr.width, viewerH: v.height, overflowX: de.scrollWidth - innerWidth, bodyOverflowX: document.body.scrollWidth - innerWidth, cols, reach, labels: [labelFits('opt-budget-floor')] };
  })()`);
  for (const [w, h] of [[1440, 900], [1280, 800], [1024, 600], [768, 1024], [390, 844]]) {
    await setView(w, h);
    await sleep(600);
    await ensureAdvanced(); // the floor select lives in Advanced (collapsed by default)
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
  await ensureAdvanced(); // the floor select is only in the DOM while Advanced is open
  await evalJs(`(() => { const s = document.getElementById('opt-budget-floor'); s.value = s.value === '1024' ? '2048' : '1024'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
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
  // Old "Keep texture resolution": the default largest side (2048 px) is above the 1024 px texture and the floor is "Do not resize".
  await setSelect('opt-budget-floor', 'keep');
  await sleep(300);
  const same0 = await estRows();
  check('Estimates: cleanup off + "Keep texture resolution" shows "(no change)" everywhere, and Create is disabled', same0.length === 2 && same0.every((r) => r.change === '(no change)') && (await evalJs(`document.getElementById('opt-preview').disabled`)) === true, JSON.stringify(same0));
  await setBudgets({ side: 512 }); // old "allow resizing to 512 px": the Budgets largest texture side
  await sleep(300);
  const r512 = await estRows();
  const pick = (rows, id) => rows.find((r) => r.id === id);
  check('Estimates: allowing resizing to 512 px changes the texture size estimate (down) and the file size estimate, and enables Preview',
    pick(r512, 'textureBytes').optimized !== pick(same0, 'textureBytes').optimized && dir(pick(r512, 'textureBytes')) === 'down' && pick(r512, 'fileBytes').optimized !== pick(same0, 'fileBytes').optimized && (await evalJs(`document.getElementById('opt-preview').disabled`)) === false, JSON.stringify(pick(r512, 'textureBytes')));
  await shot('opt-estimate-512');
  // Destination: the target line follows the Budgets dialog, and Edit budgets opens it.
  await click('#opt-edit-budgets');
  await sleep(300);
  check('Edit budgets: the button opens the Budgets dialog', (await evalJs("document.getElementById('budgets-dialog').open")) === true);
  await setSelect('destination-select', 'shopify');
  await sleep(400);
  check('Target line: picking Shopify shows "Target: 4.00 MiB from Budgets (Shopify)"', /Target: 4\.00 MiB from Budgets \(Shopify\)/.test(await text('#opt-target-line')), await text('#opt-target-line'));
  await click('#budgets-close');
  await sleep(300);

  // ---- 7c. texture resolution: the read-only limit line, the floor in Advanced, the clamp and a run that honours both ------------
  await setBudgets({ side: 2048 });
  if (await advOpen()) { await click('#opt-advanced'); await sleep(300); }
  check('Texture limit: the main column shows "Textures: at most 2048 px (Budgets)" as read-only text, outside Advanced, and has no floor select',
    (await text('#opt-texture-limit-line')) === 'Textures: at most 2048 px (Budgets)' && (await evalJs(`(() => { const l = document.getElementById('opt-texture-limit-line'); return !document.getElementById('opt-advanced-body').contains(l) && !l.matches('input, select, button') && !l.querySelector('input, select, button'); })()`)) === true && !(await exists('#opt-budget-floor')));
  await ensureAdvanced();
  await setBudgets({ side: 1024 });
  const floorOpts = await evalJs(`[...document.getElementById('opt-budget-floor').options].map((o) => o.value)`);
  check('Texture limit: with Budgets at 1024 px, Advanced offers only floors of at most 1024 px plus "keep", and the limit line follows', floorOpts.length > 1 && floorOpts.includes('keep') && floorOpts.every((v) => v === 'keep' || Number(v) <= 1024) && floorOpts.includes('1024') && (await text('#opt-texture-limit-line')) === 'Textures: at most 1024 px (Budgets)', JSON.stringify(floorOpts));
  await setSelect('opt-budget-floor', '1024');
  await sleep(200);
  await setBudgets({ side: 512 });
  await ensureAdvanced();
  const clamped = await evalJs(`({ value: document.getElementById('opt-budget-floor').value, opts: [...document.getElementById('opt-budget-floor').options].map((o) => o.value), note: document.getElementById('opt-floor-note')?.textContent ?? '' })`);
  check('Texture limit: lowering Budgets to 512 px after choosing a 1024 px floor shows 512 and the note that the floor was lowered, and no option exceeds 512 px',
    clamped.value === '512' && /lowered to 512 px because Budgets allows at most 512 px/.test(clamped.note) && clamped.opts.every((v) => v === 'keep' || Number(v) <= 512), JSON.stringify(clamped));
  await evalJs(`document.getElementById('opt-floor-note').scrollIntoView({ block: 'center' })`); // the strip scrolls: bring the floor control into the picture
  await sleep(200);
  await shot('opt-floor-advanced');
  const resizeJobsNow = () => evalJs(`window.__optimizeDebug.resizeJobs()`);
  const jobsBeforeRun = await resizeJobsNow();
  await evalJs(`(() => { window.__floorDisabledWhileRunning = false; const sample = () => { const s = document.getElementById('opt-budget-floor'); if (window.__optimizeDebug.state() === 'running' && s && s.disabled) window.__floorDisabledWhileRunning = true; }; new MutationObserver(sample).observe(document.getElementById('strip-body'), { childList: true, subtree: true, attributes: true }); window.__floorSampler = setInterval(sample, 10); })()`);
  await click('#opt-preview');
  await waitOpt('done');
  await sleep(300);
  await evalJs(`clearInterval(window.__floorSampler)`);
  check('Texture limit: the floor select is disabled while a run is in progress', (await evalJs(`window.__floorDisabledWhileRunning`)) === true);
  await click('#opt-download');
  await sleep(300);
  const clampOut = await bytesDownloaded();
  const clampDims = [];
  for (const im of glbImages(clampOut.bytes)) { const m = await sharp(Buffer.from(im.bytes)).metadata(); clampDims.push(Math.max(m.width, m.height)); }
  const jobsAfterRun = await resizeJobsNow();
  check('Texture limit: a run with Budgets 512 px and a stored floor of 1024 px lowers the texture to exactly the floor (512 px): no texture above 512 px remains and none is smaller than the floor',
    jobsAfterRun > jobsBeforeRun && clampDims.length > 0 && clampDims.every((d) => d <= 512 && d >= 512), `resize jobs ${jobsBeforeRun} -> ${jobsAfterRun}, longest sides ${JSON.stringify(clampDims)}`);
  await click('#opt-discard');
  await sleep(300);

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
  // Since tasks 22 to 28 the Textures table lists the textures of the file that is SHOWN (optimizeWiring prepare(shownNow())), and after a
  // run that is the verified copy. The writer merges textures 0 and 5 (same image and sampler) into one entry, so the copy has 5 textures
  // and no row 5: texture 0 is the one row that stands for both. The download below proves the merge (5 textures, material 5 uses texture 0).
  check('Textures: the shared image got the smallest requested size and the one merged texture entry of the copy (textures 0 and 5) reports it',
    /256 \u00d7 128 to 64 \u00d7 32/.test(resultText[0]) && (await text('[data-texture="5"]')) === '' && (await evalJs(`document.querySelectorAll('#opt-textures tbody tr').length`)) === 5, JSON.stringify(resultText));
  check('Textures: the data map with transparency was kept unchanged, with the reason', /Kept original: .*transparency/.test(resultText[2]), resultText[2]);
  check('Textures: the unselected texture shows no result', resultText[4] === '');
  await click('#opt-download');
  await sleep(300);
  const out = await bytesDownloaded();
  const imgs = glbImages(out.bytes), srcs = probeEntries.filter((e) => e.bytes);
  {
    const jl = new DataView(out.bytes.buffer, out.bytes.byteOffset, out.bytes.byteLength).getUint32(12, true);
    const oj = JSON.parse(Buffer.from(out.bytes.subarray(20, 20 + jl)).toString('utf8'));
    const slotOf = (name) => { const m = oj.materials.find((x) => x.name === name); return m?.pbrMetallicRoughness?.baseColorTexture?.index; };
    check('Textures: in the download textures 0 and 5 became one entry (5 textures, Mat0 and Mat5 use the same texture) and there are 5 images',
      oj.textures.length === 5 && slotOf('Mat0') !== undefined && slotOf('Mat0') === slotOf('Mat5') && oj.images.length === 5, `${oj.textures.length} textures, ${oj.images.length} images, Mat0 ${slotOf('Mat0')} Mat5 ${slotOf('Mat5')}`);
  }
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
  // The file is under the default 10 MiB target, so since 0.6 the status may read "Original already meets the target"; the
  // skipped texture must still say why it was kept.
  check('No-op run: the original is kept ("No changes made" or "Original already meets the target") and the reason (transparency) is listed, with no copy and Download disabled',
    /^(No changes made|Original already meets the target)/.test(await text('#opt-status')) && /transparency/.test(await text('#opt-reasons')) && (await evalJs(`document.getElementById('opt-download').disabled`)) === true && (await evalJs(`document.getElementById('variant-label').hidden`)) === true, `${await text('#opt-status')} | ${await text('#opt-reasons')}`);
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

  // ---- 12. the pivot in the Edit tab: Set pivot (Keep original, Floor, Wall, Ceiling, Custom) and Move object ------------------------
  await setView(1440, 900);
  const editPhase = () => evalJs(`window.__optimizeDebug.editPhase()`);
  const boxNow = () => evalJs(`window.__viewerDebug.modelBox()`);
  const markerOn = () => evalJs(`window.__viewerDebug.originMarker()`);
  const near = (a, b, tol) => !!a && !!b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const openEditor = async () => {
    await click('#opt-edit-detail');
    await until(async () => (await editPhase()) === 'active', 'edit mode active', 30000);
    await click('#view-pivot'); // Pivot is a button of the view-mode bar (its group opens with it)
    await sleep(400);
  };
  // Discard closes the editor; the bar still shows the Pivot view (axes on), so the run goes back to Material, which hides them.
  const leaveEditor = async () => { await click('#edit-discard'); await until(async () => (await editPhase()) === 'off', 'edit mode closed', 15000); await click('#view-modes [data-mode="material"]'); await sleep(400); };
  const changeVec = async () => {
    const t = await text('#pivot-change');
    const m = /moves by \(([^)]*)\) m/.exec(t);
    return m ? m[1].split(',').map(Number) : /does not move/.test(t) ? [0, 0, 0] : null;
  };
  const setVec = async (prefix, v) => { for (let i = 0; i < 3; i++) await setField(`${prefix}-${'xyz'[i]}`, v[i]); await sleep(300); };
  // A cube under a rotated, offset parent (world bounds x 8.5..11.5, y -1..1, z -1.5..-0.5): every anchor needs a real, different move.
  const sideBytes = buildTransformedGlb();
  const sideBounds = glbWorldBounds(sideBytes);
  writeFileSync(join(work, 'transformed.glb'), sideBytes);
  const fmtV = (v) => (v ? `(${v.map((n) => Math.round(n * 1000) / 1000).join(', ')})` : 'none');
  const pivotCase = async (kind, custom, move) => {
    const label = `Pivot ${kind}${kind === 'keep' ? ' (Move alone)' : ''}`;
    await chooseFile(join(work, 'transformed.glb'));
    await loaded();
    await sleep(500);
    await waitResize();
    if (kind === 'floor') {
      await ensureAdvanced();
      check('Pivot: the old #opt-place-floor checkbox no longer exists in Advanced', !(await exists('#opt-place-floor')));
    }
    const want = anchorPoint(kind, sideBounds, custom).map((a) => -a); // the change with a zero Move
    // (a) choose only: the shown change and the origin marker are there before Apply; Discard restores everything
    await openEditor();
    // nothing pending; the open Pivot tool shows the origin marker where the pivot is now (it is hidden again on Discard, checked below)
    if (kind === 'floor') check('Pivot: Keep original is the default choice, nothing is pending, and the open Pivot tool shows the origin marker', (await evalJs(`document.getElementById('pivot-anchor-keep').checked`)) === true && (await markerOn()) === true && /^Pivot: Keep original$/.test(await text('#pivot-summary')) && /Pivot now:/.test(await text('#pivot-where')), await text('#pivot-summary'));
    const base = await boxNow();
    await click(`#pivot-anchor-${kind}`);
    if (kind === 'custom') await setVec('pivot-custom', custom);
    if (kind === 'keep') await setVec('pivot-move', move);
    await sleep(300);
    const wantPre = kind === 'keep' ? move : want;
    const got = await changeVec();
    check(`${label}: #pivot-change shows the move before Apply`, near(got, wantPre, 0.002), `${fmtV(got)} vs ${fmtV(wantPre)} | ${await text('#pivot-change')}`);
    const moved = await boxNow();
    check(`${label}: the preview is moved by the shown change and the origin marker is visible`, !!moved && !!base && moved.every((v, i) => Math.abs(v - base[i] - wantPre[i % 3]) <= 0.002) && (await markerOn()) === true, `${fmtV(moved)} vs ${fmtV(base)}`);
    await leaveEditor();
    const back = await boxNow();
    check(`${label}: Discard restores the transforms (same bounds as before) and hides the origin marker`, near(back, base, 0.0005) && (await markerOn()) === false && (await modelCount()) === 1, `${fmtV(back)} vs ${fmtV(base)}`);
    // (b) the same choice plus a Move offset, Apply, Create, download, measure the copy
    await openEditor();
    await click(`#pivot-anchor-${kind}`);
    if (kind === 'custom') await setVec('pivot-custom', custom);
    await setVec('pivot-move', move);
    const wantFull = kind === 'keep' ? move : want.map((v, i) => v + move[i]);
    const gotFull = await changeVec();
    check(`${label}: with Move ${fmtV(move)} #pivot-change shows the combined change`, near(gotFull, wantFull, 0.002), `${fmtV(gotFull)} vs ${fmtV(wantFull)}`);
    await click('#edit-apply');
    await sleep(800);
    if ((await optState()) === 'idle') await click('#opt-preview'); // Apply may only stage the options: Create makes the copy
    await until(async () => ['done', 'unchanged', 'refused', 'failed', 'cancelled', 'error'].includes(await optState()), 'run finished', 120000);
    check(`${label}: Apply then Create makes a verified copy`, /Copy ready/.test(await text('#opt-status')) && (await editPhase()) === 'off', `${await optState()} | ${await text('#opt-status')} | ${await text('#opt-reasons')}`);
    if ((await optState()) !== 'done') return;
    await click('#opt-download');
    await sleep(400);
    const dl = await bytesDownloaded();
    const copyBounds = glbWorldBounds(dl.bytes);
    const point = anchorPoint(kind, copyBounds, custom);
    const ok = kind === 'keep'
      ? near(copyBounds.min, sideBounds.min.map((v, i) => v + move[i]), 0.01) && near(copyBounds.max, sideBounds.max.map((v, i) => v + move[i]), 0.01)
      : near(point, move, 0.01);
    check(`${label}: the downloaded copy's measured bounds put the anchor point at the origin plus the Move ${fmtV(move)} (within 1 cm)`, ok, `${kind === 'keep' ? `min ${fmtV(copyBounds.min)}, max ${fmtV(copyBounds.max)}` : `anchor ${fmtV(point)}`}`);
  };
  await pivotCase('floor', null, [0.3, 0.1, -0.2]);
  await pivotCase('wall', null, [0.2, 0, 0.4]);
  await pivotCase('ceiling', null, [-0.1, 0.5, 0.1]);
  await pivotCase('custom', [0.1, 0.05, 0.2], [0.25, -0.05, 0.15]);
  await pivotCase('keep', null, [0.5, 0.2, -0.3]);

  // the same panel on a model near the origin, so the shot shows the marker and the moved model together
  await openSample('side-table.glb');
  await waitResize();
  await openEditor();
  await click('#pivot-anchor-ceiling');
  await setVec('pivot-move', [0.4, 0, 0]);
  await sleep(600);
  check('Pivot: on side-table.glb the Ceiling anchor shows the origin marker and the change', (await markerOn()) === true && /moves by/.test(await text('#pivot-change')), await text('#pivot-change'));
  await shot('opt-pivot-origin-marker');
  await leaveEditor();

  // ---- D1 (task 20.3): a pivot-only Apply on the side table offers a verified copy even though it is not smaller ---------------------
  await openSample('side-table.glb');
  await waitResize();
  await openEditor();
  await click('#pivot-anchor-ceiling');
  await sleep(400);
  await click('#edit-apply');
  await sleep(800);
  if ((await optState()) === 'idle') await click('#opt-preview');
  await until(async () => ['done', 'unchanged', 'refused', 'failed', 'cancelled', 'error'].includes(await optState()), 'pivot-only run finished', 120000);
  const pivotStatus = await text('#opt-status');
  check('D1: side table + Ceiling only ends in a verified copy (not "original kept") and the strip says why it need not be smaller', (await optState()) === 'done' && /^(Copy ready|The copy is not smaller \(.*\) because it only changes position; it was verified and can be downloaded\.)/.test(pivotStatus), `${await optState()} | ${pivotStatus} | ${await text('#opt-reasons')}`);
  check('D1: Download is enabled for the pivot-only copy', (await evalJs(`!document.getElementById('opt-download').disabled`)) === true, await evalJs(`document.getElementById('opt-download').title`));
  if ((await optState()) === 'done') {
    // D2 (Requirement 9.8): the selection survives Original <-> Verified copy when the node exists in both
    await click('#object-tree [data-node="1"]');
    await sleep(500);
    const label0 = await text('#selection-label');
    await click('#opt-variant-original');
    await sleep(700);
    const labelOriginal = await text('#selection-label');
    await click('#opt-variant-optimized');
    await sleep(700);
    const labelCopy = await text('#selection-label');
    check('D2: the selected object stays selected when switching Verified copy -> Original -> Verified copy', /TableTop/.test(label0) && /TableTop/.test(labelOriginal) && /TableTop/.test(labelCopy), `${label0} | ${labelOriginal} | ${labelCopy}`);
    await click('#opt-download');
    await sleep(400);
    const dl = await bytesDownloaded();
    const b = glbWorldBounds(dl.bytes);
    const top = anchorPoint('ceiling', b);
    check('D1: the downloaded pivot-only copy has the top centre at the origin (within 1 cm)', near(top, [0, 0, 0], 0.01), fmtV(top));
    writeFileSync(join(work, 'pivot-copy.glb'), dl.bytes);
    await chooseFile(join(work, 'pivot-copy.glb'));
    await loaded();
    await sleep(600);
    const box = await boxNow();
    const reopened = box ? [(box[0] + box[3]) / 2, box[4], (box[2] + box[5]) / 2] : null;
    check('D1: the reopened pivot-only copy shows the top centre at the origin in the viewer (within 1 cm)', near(reopened, [0, 0, 0], 0.01), fmtV(reopened));
  }

  // ---- D4 (task 20.3): at 390 px the Findings tab shows the preview's triangle count, not the original's ------------------------------
  await setView(390, 844);
  await openSample('side-table-dense.glb');
  await waitResize();
  const fileTriangles = () => evalJs(`(() => { for (const d of document.querySelectorAll('[data-scope="file"] dl > div')) if (d.querySelector('dt').textContent === 'Triangles') return Number(d.querySelector('dd').textContent.replace(/[^0-9]/g, '')); return null; })()`);
  const originalTriangles = await fileTriangles();
  await evalJs(`document.getElementById('opt-edit-detail').click()`);
  await until(async () => (await editPhase()) === 'active', 'edit mode active (390 px)', 60000);
  await evalJs(`document.querySelector('#view-modes [data-mode="wireframe"]').click()`);
  await sleep(800);
  for (const p of [90, 70, 50]) { await evalJs(`(() => { const s = document.getElementById('edit-ratio'); s.value = '${p}'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`); await sleep(150); }
  await evalJs(`document.getElementById('mtab-inspector').click()`);
  await until(async () => { const n = await fileTriangles(); return n !== null && originalTriangles !== null && n < originalTriangles; }, 'Findings tab shows the preview triangle count', 20000).catch(() => {});
  const afterEdit = Number(/\u2192 ([\d,]+)/.exec(await evalJs(`document.getElementById('edit-readout')?.textContent ?? ''`))?.[1]?.replace(/,/g, ''));
  check('D4: at 390 px the Findings tab Whole file triangles follow the 50 % preview (not the original) and equal the editor readout', (await fileTriangles()) === afterEdit && afterEdit < originalTriangles, `${await fileTriangles()} vs readout ${afterEdit}, original ${originalTriangles}`);
  await evalJs(`document.getElementById('mtab-viewer').click()`);
  await leaveEditor();
  // After the 538k-triangle preview at 390 px the software renderer (SwiftShader) has about a minute of queued GPU work: the next
  // shader compile then blocks the main thread in getProgramInfoLog (profiled: 72.7 s) and the analysis of the next 2 KiB file times
  // out (a reload is blocked the same way). Wait here, in one read-back of the canvas, until that queue has drained.
  const drainStart = Date.now();
  await evalJs(`(() => { const c = document.querySelector('#viewer-canvas canvas') ?? document.querySelector('canvas#viewer-canvas') ?? document.querySelector('#viewer canvas, canvas'); if (c) c.toDataURL('image/png').length; return true; })()`, 180000);
  console.log(`GPU queue drained in ${Math.round((Date.now() - drainStart) / 1000)} s after D4`);
  await setView(1440, 900);

  // disabled states: an animated top-level part, and bounds that are only approximate
  const blockedCase = async (label, bytes, name, reason) => {
    writeFileSync(join(work, name), bytes);
    await chooseFile(join(work, name));
    await loaded();
    await sleep(600);
    let enabled = false;
    for (let i = 0; i < 30 && !enabled; i++) { enabled = (await evalJs(`!document.getElementById('opt-edit-detail').disabled`)) === true; if (!enabled) await sleep(500); }
    if (!enabled) { skip(`${label}: pivot controls are disabled with a reason`, `Edit detail is itself disabled for this file (${await evalJs(`document.getElementById('opt-edit-detail').title`)})`); return; }
    await openEditor();
    const state = await evalJs(`(() => { const ids = ['keep', 'floor', 'wall', 'ceiling', 'custom'].map((k) => 'pivot-anchor-' + k).concat(['x', 'y', 'z'].flatMap((a) => ['pivot-custom-' + a, 'pivot-move-' + a]), ['pivot-reset']); return { disabled: ids.filter((i) => !document.getElementById(i)?.disabled), block: document.getElementById('pivot-block').innerText, blockHidden: document.getElementById('pivot-block').hidden }; })()`);
    check(`${label}: every pivot and Move control is disabled and #pivot-block gives the reason`, state.disabled.length === 0 && !state.blockHidden && reason.test(state.block), JSON.stringify(state));
    check(`${label}: no change is shown and the origin marker stays hidden`, (await text('#pivot-change')) === '' && (await markerOn()) === false);
    await leaveEditor();
  };
  await blockedCase('Animated top-level part', buildAnimatedRootGlb(), 'animated-root.glb', /Slider/);
  await blockedCase('Approximate bounds', buildInstancedGlb(), 'instanced.glb', /could not be measured exactly/);

  // ---- 13. UV flows (a) to (d) and Auto-match (task 29.2): apply, download the copy, reopen exactly the downloaded file ---------------
  // The fixture's two parts have UVs that are affine in the local position, so the expected UVs of ANY copy (also a simplified one) are the
  // documented transform p' = R * S * p + (c - R * c) + offset (centre c = 0.5, 0.5) of the original mapping evaluated at each vertex.
  const uvFlowsBytes = buildUvFlowsGlb();
  const uvFlowsPath = join(work, 'uv-flows.glb');
  writeFileSync(uvFlowsPath, uvFlowsBytes);
  const uvFlowsBounds = glbWorldBounds(uvFlowsBytes);
  const baseUv = (name, [x, y, z]) => (name === 'TiledQuad' ? [5 * x + 3, 5 * y] : [(x + 0.5) * 2, (z + 0.5) * 2]);
  const IDENT = { scaleU: 1, scaleV: 1, rotationDeg: 0, offsetU: 0, offsetV: 0 };
  const applyUv = ([u, v], t) => {
    const r = (t.rotationDeg * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
    const a = cos * t.scaleU, b = sin * t.scaleU, c = -sin * t.scaleV, d = cos * t.scaleV;
    return [a * u + c * v + (0.5 - (cos * 0.5 - sin * 0.5) + t.offsetU), b * u + d * v + (0.5 - (sin * 0.5 + cos * 0.5) + t.offsetV)];
  };
  const glbDoc = (bytes) => { const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength); const jl = b.readUInt32LE(12); return { json: JSON.parse(b.subarray(20, 20 + jl).toString('utf8')), b, bin: 20 + jl + 8 }; };
  const readAcc = ({ json, b, bin }, index) => {
    const acc = json.accessors[index], view = json.bufferViews[acc.bufferView];
    const n = { SCALAR: 1, VEC2: 2, VEC3: 3 }[acc.type];
    if (acc.componentType !== 5126 && !(acc.type === 'SCALAR')) throw new Error(`accessor ${index} is not a float accessor (${acc.componentType})`);
    const size = acc.componentType === 5126 || acc.componentType === 5125 ? 4 : acc.componentType === 5123 ? 2 : 1;
    const stride = view.byteStride || n * size, out = new Float64Array(acc.count * n);
    for (let i = 0; i < acc.count; i++) for (let k = 0; k < n; k++) {
      const at = bin + (view.byteOffset || 0) + (acc.byteOffset || 0) + i * stride + k * size;
      out[i * n + k] = acc.componentType === 5126 ? b.readFloatLE(at) : acc.componentType === 5125 ? b.readUInt32LE(at) : acc.componentType === 5123 ? b.readUInt16LE(at) : b.readUInt8(at);
    }
    return out;
  };
  /** Positions, UVs and triangle count of the first primitive of the named node. */
  const nodePart = (bytes, name) => {
    const d = glbDoc(bytes), node = d.json.nodes.find((n) => n.name === name), prim = d.json.meshes[node.mesh].primitives[0];
    return { pos: readAcc(d, prim.attributes.POSITION), uv: readAcc(d, prim.attributes.TEXCOORD_0), triangles: prim.indices === undefined ? 0 : d.json.accessors[prim.indices].count / 3 };
  };
  const totalTriangles = (bytes) => ['TiledQuad', 'DenseTop'].reduce((s, n) => s + nodePart(bytes, n).triangles, 0);
  /** Largest difference between the copy's UVs and the expected transform of the original mapping, per part: { TiledQuad, DenseTop }. */
  const uvError = (bytes, edits) => Object.fromEntries(['TiledQuad', 'DenseTop'].map((name) => {
    const { pos, uv } = nodePart(bytes, name);
    let worst = 0;
    for (let i = 0; i < pos.length / 3; i++) {
      const want = applyUv(baseUv(name, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]), edits[name] ?? IDENT);
      worst = Math.max(worst, Math.abs(uv[i * 2] - want[0]), Math.abs(uv[i * 2 + 1] - want[1]));
    }
    return [name, worst];
  }));
  const fmtErr = (e) => `TiledQuad ${e.TiledQuad.toExponential(1)}, DenseTop ${e.DenseTop.toExponential(1)}`;
  const uvStat = async (k) => Number(await text(`[data-stat="${k}"] .chip-stat__value`));
  const wholeFileTriangles = () => evalJs(`(() => { for (const d of document.querySelectorAll('[data-scope="file"] dl > div')) if (d.querySelector('dt').textContent === 'Triangles') return Number(d.querySelector('dd').textContent.replace(/[^0-9]/g, '')); return null; })()`);
  const pickPart = async (name) => {
    const i = await evalJs(`[...document.querySelectorAll('#object-tree [role=treeitem]')].findIndex((e) => (e.querySelector('.tree-label')?.textContent ?? '').includes(${JSON.stringify(name)}))`);
    if (i < 0) return false;
    await evalJs(`document.querySelectorAll('#object-tree [role=treeitem]')[${i}].click()`);
    await sleep(400);
    return true;
  };
  const uvSet = (id, v) => evalJs(`(() => { const i = document.getElementById(${JSON.stringify(id)}); i.value = ${JSON.stringify(String(v))}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const uvNumber = async (id) => Number(await evalJs(`document.getElementById(${JSON.stringify(id)}).value`));
  const uvEditorOpen = async (part) => {
    check(`UV flows: ${part} can be selected`, await pickPart(part));
    await evalJs(`document.querySelector('#view-modes [data-mode="uv"]').click()`); // Edit detail opens the UV panel in the UV view
    await sleep(400);
    await click('#opt-edit-detail');
    await until(async () => (await editPhase()) === 'active' && (await exists('#editor-uv')), `UV panel open for ${part}`, 30000);
    await evalJs(`document.getElementById('uv-advanced').open = true`); // the manual controls live under Advanced (closed by default)
    await sleep(500);
  };
  /** Types a transform into the open UV panel (rotation, offsets, scale with Lock proportions on) and returns the transform the panel holds. */
  const uvTypeEdit = async (t) => {
    await uvSet('uv-scale-u', t.scaleU);
    if (t.rotationDeg) await uvSet('uv-rotation', t.rotationDeg);
    if (t.offsetU) await uvSet('uv-offset-u', t.offsetU);
    if (t.offsetV) await uvSet('uv-offset-v', t.offsetV);
    await sleep(500);
    return { scaleU: await uvNumber('uv-scale-u'), scaleV: await uvNumber('uv-scale-v'), rotationDeg: await uvNumber('uv-rotation'), offsetU: await uvNumber('uv-offset-u'), offsetV: await uvNumber('uv-offset-v') };
  };
  const setTriangleLimit = async (n) => {
    await click('#budgets-open');
    await sleep(200);
    await setField('max-triangles-input', n);
    await click('#budgets-close');
    await sleep(300);
  };
  const stripLabel = () => text('#opt-preview');
  const apply = async () => { await click('#edit-apply'); await sleep(500); await waitOpt('done', 180000); await sleep(500); };
  const readCopy = async (tag) => {
    check(`${tag}: a verified copy is shown (Copy ready, "Original preserved", the viewer says it is a copy) and the button now reads "Optimize"`, /Copy ready/.test(await text('#opt-status')) && (await exists('#opt-preserved')) && /copy/i.test(await text('#variant-label')) && (await stripLabel()).trim() === 'Optimize' && (await editPhase()) === 'off', `${await text('#opt-status')} | ${await text('#variant-label')} | ${await stripLabel()}`);
    await click('#opt-download');
    await sleep(500);
    const dl = await bytesDownloaded();
    return dl;
  };
  /** Download the shown copy, check the expected mapping, triangles and position on the bytes, then reopen exactly those bytes in the app. */
  const reopenCheck = async (tag, dl, { edits, trianglesAtMost, trianglesBelow, trianglesExactly }) => {
    const file = `uv-flow-${tag.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.glb`;
    const path = join(work, file);
    writeFileSync(path, dl.bytes);
    check(`${tag}: the file on disk is byte-identical to the download (a GLB)`, Buffer.from(dl.bytes.subarray(0, 4)).toString('latin1') === 'glTF' && sha(readFileSync(path)) === sha(dl.bytes));
    const err = uvError(dl.bytes, edits);
    check(`${tag}: in the download every vertex has the expected UVs (edited part = transform of the original mapping, other part unchanged; within 1e-3)`, err.TiledQuad < 1e-3 && err.DenseTop < 1e-3, fmtErr(err));
    const tris = totalTriangles(dl.bytes);
    check(`${tag}: the download has ${trianglesExactly !== undefined ? `${trianglesExactly} triangles` : `fewer than ${trianglesBelow ?? trianglesAtMost + 1} triangles`}`, trianglesExactly !== undefined ? tris === trianglesExactly : trianglesAtMost !== undefined ? tris <= trianglesAtMost : tris < trianglesBelow, `${tris}`);
    const b = glbWorldBounds(dl.bytes);
    check(`${tag}: the download keeps the position (world bounds within 1 cm of the original)`, near(b.min, uvFlowsBounds.min, 0.01) && near(b.max, uvFlowsBounds.max, 0.01), `${fmtV(b.min)}..${fmtV(b.max)} vs ${fmtV(uvFlowsBounds.min)}..${fmtV(uvFlowsBounds.max)}`);
    check(`${tag}: the strip and the Findings Whole file triangle count equal the copy's triangle count`, (await wholeFileTriangles()) === tris, `${await wholeFileTriangles()} vs ${tris}`);
    await chooseFile(path);
    await loaded();
    await sleep(600);
    check(`${tag}: reopen: the downloaded file loads with 0 validator errors`, (await text('#file-name')).includes(file) && (await uvStat('errors')) === 0, `${await text('#file-name')} errors ${await uvStat('errors')}`);
    const reTris = await wholeFileTriangles();
    const box = await boxNow();
    check(`${tag}: reopen: the app shows the same triangle count and the same position (viewer bounds within 1 cm)`, reTris === tris && !!box && near(box.slice(0, 3), uvFlowsBounds.min, 0.01) && near(box.slice(3, 6), uvFlowsBounds.max, 0.01), `${reTris} vs ${tris}; ${fmtV(box)}`);
    return tris;
  };
  const freshOriginal = async () => {
    await chooseFile(uvFlowsPath);
    await loaded();
    await sleep(600);
    await waitResize();
    check('UV flows: the Original is shown and the strip offers "Create optimized copy"', (await stripLabel()).trim() === 'Create optimized copy' && (await modelCount()) === 1, `${await stripLabel()}`);
  };
  await setView(1440, 900);
  await freshOriginal();
  const defaultTriangleLimit = await evalJs(`(async () => { document.getElementById('budgets-open').click(); await new Promise((r) => setTimeout(r, 200)); const v = document.getElementById('max-triangles-input').value; document.getElementById('budgets-close').click(); return v; })()`);
  console.log(`UV flows: default triangle limit ${defaultTriangleLimit}; fixture has ${totalTriangles(uvFlowsBytes)} triangles`);
  check('UV flows: the fixture has 802 triangles, below the default limit, so only the flows below ask for simplification', totalTriangles(uvFlowsBytes) === 802 && Number(defaultTriangleLimit) > 802, `${defaultTriangleLimit}`);

  // (a) UV edit starting from the Original: Apply creates the working copy automatically
  {
    const t = { scaleU: 2, rotationDeg: 90, offsetU: 0.25, offsetV: 0.1 };
    await uvEditorOpen('DenseTop');
    check('UV flow (a): the panel starts at the identity mapping with the Original shown', (await uvNumber('uv-scale-u')) === 1 && (await uvNumber('uv-rotation')) === 0 && (await exists('#opt-preview')) && (await stripLabel()).trim() === 'Create optimized copy');
    const typed = await uvTypeEdit(t);
    await apply();
    const dl = await readCopy('UV flow (a)');
    await reopenCheck('UV flow (a) Original -> UV edit -> Apply', dl, { edits: { DenseTop: typed }, trianglesExactly: 802 });
  }
  // (b) create an optimized copy first, then a UV edit on one part, then Apply
  {
    await freshOriginal();
    await click('#opt-preview');
    await waitOpt('done', 180000);
    await sleep(500);
    check('UV flow (b): "Create optimized copy" made a verified copy and the button now reads "Optimize"', /Copy ready|not smaller/.test(await text('#opt-status')) && (await stripLabel()).trim() === 'Optimize', `${await text('#opt-status')} | ${await stripLabel()}`);
    await uvEditorOpen('TiledQuad');
    const typed = await uvTypeEdit({ scaleU: 0.5, rotationDeg: 0, offsetU: 0.1, offsetV: 0.2 });
    await apply();
    const dl = await readCopy('UV flow (b)');
    await reopenCheck('UV flow (b) copy -> UV edit -> Apply', dl, { edits: { TiledQuad: typed }, trianglesExactly: 802 });
  }
  // (c) UV edit together with the automatic simplification set in Budgets, in one Apply
  {
    await freshOriginal();
    await setTriangleLimit(400);
    await uvEditorOpen('DenseTop');
    const typed = await uvTypeEdit({ scaleU: 1.5, rotationDeg: 0, offsetU: 0, offsetV: 0.3 });
    await apply(); // the editor's Apply applies only the UV edit
    await click('#opt-preview'); // "Optimize" applies the Budgets triangle limit to the copy
    await waitOpt('done', 300000);
    await sleep(500);
    const dl = await readCopy('UV flow (c)');
    check('UV flow (c): "What was done" lists both the simplification and the UV change', /Simplified/.test(await text('#opt-explain')) && /UV mapping changed/.test(await text('#opt-explain')), (await text('#opt-explain')).slice(0, 300));
    await reopenCheck('UV flow (c) UV edit (Apply) + Budgets simplification (Optimize)', dl, { edits: { DenseTop: typed }, trianglesAtMost: 400 });
    await setTriangleLimit(Number(defaultTriangleLimit));
  }
  // (d) a UV edit applied in one run, then a simplification in a later "Optimize" run from the copy
  {
    await freshOriginal();
    await uvEditorOpen('TiledQuad');
    const typed = await uvTypeEdit({ scaleU: 2, rotationDeg: 0, offsetU: 0, offsetV: 0 });
    await apply();
    const first = await readCopy('UV flow (d) run 1');
    check('UV flow (d) run 1: the first copy has the UV edit and all 802 triangles', uvError(first.bytes, { TiledQuad: typed }).TiledQuad < 1e-3 && totalTriangles(first.bytes) === 802, `${totalTriangles(first.bytes)}`);
    await setTriangleLimit(400);
    await click('#opt-preview'); // the button reads "Optimize" on the copy
    await waitOpt('done', 180000);
    await sleep(500);
    const dl = await readCopy('UV flow (d) run 2');
    await reopenCheck('UV flow (d) UV edit, then Optimize from the copy', dl, { edits: { TiledQuad: typed }, trianglesAtMost: 400 });
    await setTriangleLimit(Number(defaultTriangleLimit));
  }

  // Auto-match: one click changes only the Working_Preview; the copy changes after Apply (group median rule: both parts end at 896 px/m)
  {
    await freshOriginal();
    await click('#opt-preview');
    await waitOpt('done', 180000);
    await sleep(500);
    const statusA = await text('#opt-status');
    await click('#opt-download');
    await sleep(500);
    const copyA = await bytesDownloaded();
    const downloadsA = await evalJs('window.__downloads.length');
    const rowsA = await evalJs(`JSON.stringify([...document.querySelectorAll('#opt-comparison tbody tr')].map((tr) => tr.textContent.replace(/\\s+/g, ' ').trim()))`);
    await uvEditorOpen('TiledQuad');
    const area = await evalJs(`(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
    const before = await shot('opt-automatch-before');
    await click('#uv-auto-match');
    await until(async () => (await exists('#uv-match-changed')), 'Auto-match result shown', 20000);
    await sleep(900);
    const after = await shot('opt-automatch-after');
    const changed = diffFraction(before, after, area);
    const listed = await text('#uv-match-changed');
    check('Auto-match: one click changes only the selected part (reference = the other part, DenseTop 512 px/m) and the Working_Preview changes', /TiledQuad/.test(listed) && !/DenseTop:/.test(listed) && /512 px\/m/.test(await text('#uv-match-reference')) && /DenseTop/.test(await text('#uv-match-reference')) && changed > 0.001, `${(changed * 100).toFixed(2)}% | ${listed.replace(/\s+/g, ' ')} | ${await text('#uv-match-reference')}`);
    const quadScale = await uvNumber('uv-scale-u');
    check('Auto-match: the selected part (TiledQuad, 1280 px/m) gets scale 0.4 (512 / 1280) in the panel', Math.abs(quadScale - 0.4) < 0.005, String(quadScale));
    const rowsMid = await evalJs(`JSON.stringify([...document.querySelectorAll('#opt-comparison tbody tr')].map((tr) => tr.textContent.replace(/\\s+/g, ' ').trim()))`);
    // While editing, the status line says the preview is not verified; the copy itself (its measured rows, the session state) stays as it was.
    check('Auto-match: before Apply the copy is unchanged (same measured stats rows, no new download, the session still holds the same verified copy) and the status says the preview is not verified', JSON.parse(rowsA).length > 0 && rowsMid === rowsA && /Copy ready/.test(statusA) && /preview is not verified/.test(await text('#opt-status')) && (await evalJs('window.__downloads.length')) === downloadsA && (await optState()) === 'done', `${rowsMid === rowsA} | ${statusA} -> ${await text('#opt-status')}`);
    await click('#edit-discard');
    await until(async () => (await editPhase()) === 'off', 'edit closed after Auto-match discard', 20000);
    await click('#opt-download');
    await sleep(500);
    const copyAfterDiscard = await bytesDownloaded();
    check('Auto-match: after Discard the downloaded copy is byte-identical to the one before (the copy did not change)', sha(copyAfterDiscard.bytes) === sha(copyA.bytes), `${sha(copyA.bytes).slice(0, 12)} vs ${sha(copyAfterDiscard.bytes).slice(0, 12)}`);
    await uvEditorOpen('TiledQuad');
    await click('#uv-auto-match');
    await until(async () => (await exists('#uv-match-changed')), 'Auto-match result shown (2nd)', 20000);
    await sleep(500);
    await apply();
    const copyB = await readCopy('Auto-match');
    check('Auto-match: after Apply the copy changed (download bytes differ from the first copy)', sha(copyB.bytes) !== sha(copyA.bytes));
    const s = 512 / 1280;
    await reopenCheck('Auto-match Apply', copyB, { edits: { TiledQuad: { ...IDENT, scaleU: s, scaleV: s } }, trianglesExactly: 802 });
  }

  // ---- 14. Version rules in the browser (task 29.3, requirement 17.13) -----------------------------------------------------------------
  // Original -> "Create optimized copy" (A) -> UV edit + Apply (A') -> Budgets triangle limit 400, "Optimize" (A'') -> back to the Original
  // -> "Create optimized copy" again (B). At every step the button label and the replace note are read. B must be what a fresh Original
  // gives with the same Budgets (reference copy), without the UV edit of the first copy (editor edits are one-shot).
  {
    const REPLACE = 'Replaces the current optimized copy.';
    const stepNow = async () => ({ label: (await stripLabel()).trim(), note: await evalJs(`document.getElementById('opt-replace-note')?.textContent ?? null`), shown: (await text('#variant-label')).trim() });
    const fmtStep = (s) => JSON.stringify(s);
    const downloadNow = async () => { await click('#opt-download'); await sleep(500); return bytesDownloaded(); };
    const createCopy = async () => { await click('#opt-preview'); await waitOpt('done', 180000); await sleep(500); };
    const sameUv = (a, b) => ['TiledQuad', 'DenseTop'].every((n) => { const x = nodePart(a, n).uv, y = nodePart(b, n).uv; return x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) < 1e-6); });

    // reference: a fresh Original with the Budgets triangle limit 400 and nothing else
    await freshOriginal();
    await setTriangleLimit(400);
    await createCopy();
    const ref = await downloadNow();
    const refTriangles = totalTriangles(ref.bytes);
    await setTriangleLimit(Number(defaultTriangleLimit));

    await freshOriginal();
    const s1 = await stepNow();
    check('Version rules 1: on the Original with no copy the button reads "Create optimized copy" and there is no replace note', s1.label === 'Create optimized copy' && s1.note === null, fmtStep(s1));
    await createCopy();
    const copyA = await downloadNow();
    const s2 = await stepNow();
    check('Version rules 2: after "Create optimized copy" the copy is shown, the button reads "Optimize" and there is no replace note', s2.label === 'Optimize' && s2.note === null && /copy/i.test(s2.shown), fmtStep(s2));
    check('Version rules 2: copy A keeps the Original UVs (no UV edit) and all 802 triangles', uvError(copyA.bytes, {}).TiledQuad < 1e-6 && uvError(copyA.bytes, {}).DenseTop < 1e-6 && totalTriangles(copyA.bytes) === 802, fmtErr(uvError(copyA.bytes, {})));

    await uvEditorOpen('TiledQuad');
    const edit = await uvTypeEdit({ scaleU: 2, rotationDeg: 30, offsetU: 0.1, offsetV: 0.2 });
    await apply();
    const copyA1 = await downloadNow();
    const s3 = await stepNow();
    const e3 = uvError(copyA1.bytes, { TiledQuad: edit });
    check('Version rules 3: after the UV edit and Apply the button reads "Optimize", no replace note; the copy has the matrix applied once to the Original UVs', s3.label === 'Optimize' && s3.note === null && e3.TiledQuad < 1e-3 && e3.DenseTop < 1e-6 && totalTriangles(copyA1.bytes) === 802, `${fmtStep(s3)} ${fmtErr(e3)}`);

    await setTriangleLimit(400);
    await createCopy(); // the button reads "Optimize": runs from the copy A' with the new Budgets
    const copyA2 = await downloadNow();
    const s4 = await stepNow();
    const e4 = uvError(copyA2.bytes, { TiledQuad: edit });
    check('Version rules 4: "Optimize" with triangle limit 400 simplifies the copy (at most 400 triangles) and keeps the UV edit applied ONCE (not twice)', s4.label === 'Optimize' && s4.note === null && totalTriangles(copyA2.bytes) <= 400 && e4.TiledQuad < 1e-3 && e4.DenseTop < 1e-3, `${fmtStep(s4)} ${totalTriangles(copyA2.bytes)} triangles, ${fmtErr(e4)}`);

    await click('#opt-variant-original');
    await sleep(600);
    const s5 = await stepNow();
    check('Version rules 5: back on the Original the button reads "Create optimized copy" and the replace note says it replaces the current copy', s5.label === 'Create optimized copy' && s5.note === REPLACE && /original/i.test(s5.shown) && !/copy/i.test(s5.shown), fmtStep(s5));

    await createCopy();
    const copyB = await downloadNow();
    const s6 = await stepNow();
    const eB = uvError(copyB.bytes, {});
    check('Version rules 6: the re-created copy B starts from the Original with the current Budgets: no UV edit carried (UVs identical to the Original), at most 400 triangles, button "Optimize", no replace note', s6.label === 'Optimize' && s6.note === null && eB.TiledQuad < 1e-6 && eB.DenseTop < 1e-6 && totalTriangles(copyB.bytes) <= 400, `${fmtStep(s6)} ${totalTriangles(copyB.bytes)} triangles, ${fmtErr(eB)}`);
    check('Version rules 6: copy B equals the reference copy made directly from a fresh Original with the same Budgets (same triangle count and UVs)', totalTriangles(copyB.bytes) === refTriangles && sameUv(copyB.bytes, ref.bytes), `${totalTriangles(copyB.bytes)} vs ${refTriangles}`);
    check('Version rules 6: copy B is byte-identical to the reference copy (the Original was not modified by anything in between)', sha(copyB.bytes) === sha(ref.bytes), `${sha(copyB.bytes).slice(0, 12)} vs ${sha(ref.bytes).slice(0, 12)}`);
    check('Version rules: the Original file is unchanged (same SHA-256 on disk as the fixture bytes)', sha(readFileSync(uvFlowsPath)) === sha(uvFlowsBytes));
  }

  // ---- 15. Rotated UVs on a normal-mapped primitive: Working_Preview versus the reopened download (task 29.3, requirement 15.6) -----------
  // Same camera (the model is framed identically in both), same light (the app's) and same canvas size; mean absolute difference per channel <= 2 of 255.
  {
    const meanDiff = (a, b, area) => {
      const sum = [0, 0, 0];
      for (let y = area.y; y < area.y + area.h; y++) for (let x = area.x; x < area.x + area.w; x++) { const i = (y * a.width + x) * 4; for (let k = 0; k < 3; k++) sum[k] += Math.abs(a.rgba[i + k] - b.rgba[i + k]); }
      return sum.map((v) => v / (area.w * area.h));
    };
    const overlayRects = () => evalJs(`(() => { const c = document.getElementById('viewer-canvas'); const box = c.getBoundingClientRect(); const out = []; for (const e of document.querySelectorAll('body *')) { if (e === c || e.contains(c) || c.contains(e) || e.tagName === 'CANVAS') continue; const r = e.getBoundingClientRect(); if (r.width === 0 || r.height === 0 || r.width * r.height > box.width * box.height / 4 || getComputedStyle(e).visibility === 'hidden') continue; if (r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom) out.push({ x: Math.floor(r.left) - 2, y: Math.floor(r.top) - 2, w: Math.ceil(r.width) + 4, h: Math.ceil(r.height) + 4 }); } return out; })()`);
    /** Mean |difference| per channel over the pixels the model covers in `a` (lighter than the dark viewer background), outside HTML overlays. */
    const meanDiffOnModel = (a, b, area, rects) => {
      const sum = [0, 0, 0];
      let n = 0;
      for (let y = area.y; y < area.y + area.h; y++) for (let x = area.x; x < area.x + area.w; x++) {
        if (rects.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h)) continue;
        const i = (y * a.width + x) * 4;
        if (a.rgba[i] < 110) continue; // the background is about (38, 40, 48); the oak is above 120 in red
        n++;
        for (let k = 0; k < 3; k++) sum[k] += Math.abs(a.rgba[i + k] - b.rgba[i + k]);
      }
      return n > 2000 ? sum.map((v) => v / n) : [255, 255, 255];
    };
    const canvasArea = () => evalJs(`(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
    const normalUvError = (bytes, t) => {
      const { pos, uv } = nodePart(bytes, 'NormalQuad');
      let worst = 0;
      for (let i = 0; i < pos.length / 3; i++) {
        const want = applyUv([(pos[i * 3] + 0.6) / 0.6, (pos[i * 3 + 1] + 0.6) / 0.6], t);
        worst = Math.max(worst, Math.abs(uv[i * 2] - want[0]), Math.abs(uv[i * 2 + 1] - want[1]));
      }
      return worst;
    };
    const hasTangent = (bytes) => { const d = glbDoc(bytes); const node = d.json.nodes.find((n) => n.name === 'NormalQuad'); return d.json.meshes[node.mesh].primitives[0].attributes.TANGENT !== undefined; };
    await setView(1440, 900);
    for (const tangent of [true, false]) {
      const tag = tangent ? 'Normal map with TANGENT' : 'Normal map without TANGENT';
      const slug = tangent ? 'tangent' : 'derived';
      const path = join(work, `normal-uv-${slug}.glb`);
      const bytes = buildNormalMappedUvGlb({ tangent });
      writeFileSync(path, bytes);
      await chooseFile(path);
      await loaded();
      await sleep(600);
      await waitResize();
      await uvEditorOpen('NormalQuad');
      await evalJs(`document.querySelector('#view-modes [data-mode="material"]').click()`); // shaded view, not the UV view the editor opens in
      await sleep(900);
      const area = await canvasArea();
      const identity = await shot(`opt-normal-${slug}-identity`);
      // The manual UV controls live in the UV checker view: type the rotation there, then look at the shaded Working_Preview.
      await evalJs(`document.querySelector('#view-modes [data-mode="uv"]').click()`);
      await until(() => exists('#uv-rotation'), 'UV controls shown in the UV checker view', 15000);
      await evalJs(`document.getElementById('uv-advanced').open = true`);
      await sleep(500);
      const typed = await uvTypeEdit({ scaleU: 1, rotationDeg: 35, offsetU: 0, offsetV: 0 });
      await evalJs(`document.querySelector('#view-modes [data-mode="material"]').click()`);
      await sleep(1500);
      const working = await shot(`opt-normal-${slug}-working-preview`);
      // HTML labels drawn over the canvas (edit badge, "Selected: ..." chip, axis gizmo, buttons) are not part of the render.
      const overlays = await overlayRects();
      const visible = meanDiff(identity, working, area);
      check(`${tag}: the rotation changes the Working_Preview (the comparison below is not between two identical pictures)`, Math.max(...visible) > 2, visible.map((v) => v.toFixed(2)).join('/'));
      await apply();
      await click('#opt-download');
      await sleep(500);
      const dl = await bytesDownloaded();
      check(`${tag}: the download has the rotated UVs (35 degrees, within 1e-3) and ${tangent ? 'keeps' : 'has no'} TANGENT`, normalUvError(dl.bytes, typed) < 1e-3 && hasTangent(dl.bytes) === tangent && typed.rotationDeg === 35, `${normalUvError(dl.bytes, typed).toExponential(1)}, tangent ${hasTangent(dl.bytes)}`);
      const copyPath = join(work, `normal-uv-${slug}-copy.glb`);
      writeFileSync(copyPath, dl.bytes);
      await chooseFile(copyPath);
      await loaded();
      await sleep(600);
      check(`${tag}: reopen: the downloaded file loads with 0 validator errors`, (await uvStat('errors')) === 0, `${await uvStat('errors')}`);
      // No selection on the reopened file: a selected part is tinted and boxed, which the Working_Preview does not show.
      await evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Clear selection' && !b.disabled)?.click()`);
      await evalJs(`document.querySelector('#view-modes [data-mode="material"]').click()`);
      await sleep(1200);
      const reopened = await shot(`opt-normal-${slug}-reopened`);
      const area2 = await canvasArea();
      const diff = meanDiffOnModel(working, reopened, area, overlays);
      check(`${tag}: Working_Preview and the reopened download (same camera, light and canvas ${area.w} x ${area.h}) differ by at most 2/255 per channel (mean)`, area2.w === area.w && area2.h === area.h && diff.every((v) => v <= 2), `mean |diff| R/G/B ${diff.map((v) => v.toFixed(3)).join('/')}`);
    }
  }
  await setView(1280, 800);
  const foreign = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:') && !u.startsWith('ws://127.0.0.1') && !u.endsWith('/control'));
  check('Network: every request in the whole run stayed on the app origin and the canary received nothing', foreign.length === 0 && canaryHits.length === 0, foreign.concat(canaryHits).join(', '));
  check('No unexpected console errors, exceptions or CSP violations during the whole run', unexpected.length === 0, unexpected.join(' | '));
} });
