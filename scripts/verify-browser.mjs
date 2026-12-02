// Real-browser verification of the inspection workspace (headless Chrome/Edge over the DevTools protocol).
//   node scripts/verify-browser.mjs preview [nocsp]    # serves dist/ (run `npm run build` first)
//   node scripts/verify-browser.mjs dev     [nocsp]    # serves the Vite dev server
// A canary HTTP server stands in for the external URLs inside a user file; it must receive 0 requests.
// Exit codes: 0 all checks passed | 1 a check failed | 2 environment/startup problem | 3 timed out.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runHarness, sleep, diffFraction, countPixels } from './browserHarness.mjs';
import { buildGlbWithExternalReferences } from './glbBuilder.mjs';
import { buildUnnamedMeshGlb, buildFlippedFaceGlb } from './fixtures.mjs';
import { hardeningChecks } from './hardeningChecks.mjs';
import { widthChecks } from './widthChecks.mjs';

const mode = process.argv[2] === 'dev' ? 'dev' : 'preview';
const noCsp = process.argv[3] === 'nocsp';
const root = resolve(import.meta.dirname, '..');

await runHarness({ mode, noCsp, root, globalTimeoutMs: 12 * 60 * 1000, body: async (ctx) => {
  const { send, evalJs, shot, chooseFile, until, check, skip, expecting, canaryHits, requests, unexpected, expectedCounts, work, BASE } = ctx;

  // ---- fixtures ----
  const external = join(work, 'external-refs.glb');
  writeFileSync(external, buildGlbWithExternalReferences({
    bufferUris: [`http://127.0.0.1:4999/model.bin`, 'extra-buffer.bin', `//127.0.0.1:4999/proto.bin`],
    imageUris: [`https://127.0.0.1:4999/tex.png`, 'textures/oak-albedo.png', 'file:///C:/secret/tex.png'],
  }));
  const unnamedParts = join(work, 'unnamed-parts.glb');
  writeFileSync(unnamedParts, buildUnnamedMeshGlb());
  const flippedFace = join(work, 'flipped-face.glb');
  writeFileSync(flippedFace, buildFlippedFaceGlb());
  const invalid = join(work, 'not-a-glb.glb');
  writeFileSync(invalid, 'This is plain text pretending to be a GLB file.');

  // ---- helpers ----
  const attr = (name) => evalJs(`document.getElementById('app').dataset.${name}`);
  const waitAttr = (name, value, timeout = 30000) => until(async () => (await attr(name)) === value, `app ${name} = "${value}"`, timeout);
  const waitLoaded = async (timeout) => { await waitAttr('state', 'ready', timeout); await waitAttr('analysis', 'done', timeout); };
  const text = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
  const count = (sel) => evalJs(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
  const click = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const stat = async (key) => Number(await text(`[data-stat="${key}"] .chip-stat__value`));
  const rect = () => evalJs(`(() => { const r = document.getElementById('viewer-canvas').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const findingIds = () => evalJs(`Array.from(document.querySelectorAll('[data-finding-id]')).map((e) => e.dataset.findingId)`);
  async function typeInto(selector, value) {
    await evalJs(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); i.focus(); i.select(); })()`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    if (value !== '') await send('Input.insertText', { text: value });
  }
  async function settle(name) {
    const area = await rect();
    let previous = await shot(name);
    for (let i = 0; i < 25; i++) {
      await sleep(160);
      const next = await shot(name);
      const d = diffFraction(previous, next, area, 6);
      previous = next;
      if (d < 0.0005) return { image: next, area };
    }
    return { image: previous, area };
  }
  const isViolet = (r, g, b) => b - g > 35 && r - g > 25 && b > 100; // the selection highlight colour family; the model and background never match
  const violet = (s) => countPixels(s.image, s.area, isViolet);
  async function exportReport() {
    await evalJs(`window.__blob = null; window.__downloadName = null;
      if (!window.__patched) { window.__patched = true;
        const create = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__blob = b; return create(b); };
        const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { window.__downloadName = this.download; return click.call(this); }; }`);
    await click('[data-export="json"]'); // the menu items exist in the DOM even while the menu is closed
    await until(async () => (await evalJs('window.__blob !== null')), 'report blob', 8000);
    return { json: JSON.parse(await evalJs('window.__blob.text()')), name: await evalJs('window.__downloadName') };
  }

  // ======================================================================================================================
  await send('Page.navigate', { url: BASE });
  await until(async () => (await attr('state')) === 'idle', 'app boot');
  check('Initial state: prompt, "Local only" indicator, Export disabled', /Drop a furniture GLB here/.test(await text('#viewer-overlay')) && /Inspect furniture models\. Reduce file size\. Preserve configurable parts\./.test(await text('#tagline')) && /Local only/.test(await text('.local-badge')) && (await evalJs(`document.getElementById('export-btn').disabled`)));
  check('Initial state: summary shows no invented numbers', (await count('[data-stat]')) === 0 && /Open a GLB/.test(await text('#summary')));
  check('Layout: object panel, 3D viewport and inspector are all present on desktop', (await evalJs(`['panel-objects','viewer-pane','inspector'].every((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 150 && r.height > 300; })`)));
  check('CSP meta tag present', await evalJs(`!!document.querySelector('meta[http-equiv="Content-Security-Policy"]')`));

  const controlResult = await expecting('csp-control', [/Content Security Policy|Refused to (connect|load|frame)|violates the following/i], () => evalJs(`fetch('http://127.0.0.1:4999/control', { mode: 'no-cors' }).then(() => 'sent', () => 'blocked')`));
  await sleep(300);
  if (noCsp) check('Control (CSP bypassed): the canary receives a request the page sends', controlResult === 'sent' && canaryHits.includes('GET /control'), `${controlResult}, hits=${canaryHits.length}`);
  else {
    check('Control (CSP active): the browser refuses a request to the canary', controlResult === 'blocked' && canaryHits.length === 0, controlResult);
    check('Control: the refusal was reported as a CSP violation (intentional, not an app error)', (expectedCounts.get('csp-control') ?? 0) >= 1, `${expectedCounts.get('csp-control') ?? 0} reported`);
  }
  canaryHits.length = 0;
  // Records only real changes of the app state or analysis state (rewriting the same value is not a transition).
  await evalJs(`window.__transitions = []; new MutationObserver((records) => records.forEach((r) => { const now = document.getElementById('app').getAttribute(r.attributeName); if (now !== r.oldValue) window.__transitions.push(r.attributeName + ': ' + r.oldValue + ' -> ' + now); })).observe(document.getElementById('app'), { attributes: true, attributeOldValue: true, attributeFilter: ['data-state', 'data-analysis'] })`);

  // ---- 1. clean sample ----
  await click('[data-sample="side-table.glb"]');
  await waitLoaded();
  check('Clean sample: summary counts come from the results (0 errors, 0 warnings, 0 to review)', (await stat('errors')) === 0 && (await stat('warnings')) === 0 && (await stat('review')) === 0);
  const passed = await stat('passed'); const notChecked = await stat('notChecked'); const notApplicable = await stat('notApplicable');
  // The side table has no textures: UV overlap and texel density honestly do not apply; every other check runs.
  check('Clean sample: every agreed check runs; the two texture checks are "not applicable" (it has no textures), none is "not checked"', passed >= 8 && notChecked === 0 && notApplicable === 2 && /no texture|does not apply/i.test(await evalJs("document.querySelector('[data-fold=\"notapplicable\"]')?.textContent ?? ''")), `passed=${passed}, notChecked=${notChecked}, notApplicable=${notApplicable}`);
  check('Clean sample: file chip shows the name and size', /side-table\.glb/.test(await text('#file-chip')) && /KiB/.test(await text('#file-chip')));
  await sleep(600);
  const shownLabels = () => evalJs(`Array.from(document.querySelectorAll('.bounds-label')).filter((e) => !e.hidden).map((e) => e.textContent).concat([document.getElementById('dim-readout').textContent]).filter((s) => s.trim())`);
  const heightOnly = await shownLabels();
  check('Clean sample: by default only the height is shown (H 0.740 m; no W or D)', heightOnly.some((v) => v.includes('H 0.740 m')) && !heightOnly.some((v) => /\b[WD] \d/.test(v)), JSON.stringify(heightOnly));
  await click('#bounds-toggle');
  await sleep(600);
  const allLabels = (await shownLabels()).join(' ');
  check('Clean sample: enabling "Width and depth" adds W 0.600 m and D 0.600 m', ['H 0.740 m', 'W 0.600 m', 'D 0.600 m'].every((v) => allLabels.includes(v)), allLabels);
  await click('#bounds-toggle');
  await sleep(400);
  // Errors, Warnings, To review, Checks passed and Not checked always show; Partly checked and Not applicable only when above zero.
  const chipKeys = await evalJs(`[...document.querySelectorAll('[data-stat]')].map((e) => e.dataset.stat)`);
  check('Clean sample: the five core summary chips are shown, plus Not applicable (2) and no Partly checked chip (0)', ['errors', 'warnings', 'review', 'passed', 'notChecked'].every((k) => chipKeys.includes(k)) && chipKeys.includes('notApplicable') && !chipKeys.includes('partial'), JSON.stringify(chipKeys));
  const gizmoRects = () => evalJs(`(() => {
    const r = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
    const g = document.querySelector('.axis-gizmo'); const pane = document.getElementById('viewer-pane').getBoundingClientRect();
    const vis = (e) => e && !e.hidden && e.getBoundingClientRect().width > 0;
    const hit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
    if (!g) return null;
    const gr = r(g); const frame = document.getElementById('frame-model-btn'); const sel = document.getElementById('selection-label');
    return { count: document.querySelectorAll('.axis-gizmo').length, inBottomLeft: gr.l >= pane.left - 0.5 && gr.r <= pane.left + pane.width / 2 && gr.t >= pane.top + pane.height / 2 && gr.b <= pane.bottom + 0.5, hitsFrame: hit(gr, r(frame)), hitsSelection: vis(sel) ? hit(gr, r(sel)) : false, frameVisible: vis(frame), frameDisabled: frame.disabled, w: gr.w, h: gr.h };
  })()`);
  const gz = await gizmoRects();
  check('Viewer: one axis gizmo sits in the bottom-left quadrant of the viewport, clear of the Frame model control, which is present and enabled', !!gz && gz.count === 1 && gz.inBottomLeft && !gz.hitsFrame && gz.frameVisible && !gz.frameDisabled && (await text('#frame-model-btn')) === 'Frame model', JSON.stringify(gz));
  check('Clean sample: the analysis ran in a worker (a worker script was fetched from the app origin)', await evalJs(`performance.getEntriesByType('resource').some((e) => /worker/i.test(e.name) && e.name.startsWith(location.origin))`));
  check('Clean sample: hierarchy lists the 8 source nodes', (await text('#objects-count')) === '8 objects' && (await count('#object-tree [role="treeitem"]')) >= 4, await text('#objects-count'));
  await typeInto('#object-search', 'leg');
  await sleep(150);
  const filtered = await evalJs(`Array.from(document.querySelectorAll('#object-tree [role="treeitem"] .tree-label')).map((e) => e.textContent)`);
  check('Hierarchy search keeps matches and their ancestors', filtered.includes('SideTable') && filtered.includes('Legs') && filtered.filter((n) => n.startsWith('Leg_')).length === 4, filtered.join(', '));
  await typeInto('#object-search', '');
  await sleep(150);

  const base = await settle('1-clean-sample');
  const baseViolet = violet(base); // dark wood reflecting the room light is faintly cool, so compare against this baseline
  const isBackground = (r, g, b) => Math.abs(r - 42) < 14 && Math.abs(g - 44) < 14 && Math.abs(b - 51) < 14;
  const modelPixels = base.area.w * base.area.h - countPixels(base.image, base.area, isBackground);
  check('Clean sample renders: the viewport is not blank', modelPixels > 4000, `non-background pixels=${modelPixels}`);

  // selection from the hierarchy
  await click('#object-tree [data-node="1"]');
  await sleep(200);
  const selected = await settle('2-selected-tabletop');
  check('Selecting an object in the hierarchy highlights it in the viewport (violet) and labels it', violet(selected) > baseViolet + 1000 && /TableTop/.test(await text('#selection-label')), `violet pixels=${violet(selected)} (baseline ${baseViolet})`);
  const gzSel = await gizmoRects();
  check('Viewer: with a selection, the axis gizmo and the selection label do not overlap', !!gzSel && gzSel.count === 1 && !gzSel.hitsSelection && !gzSel.hitsFrame, JSON.stringify(gzSel));
  check('The selected hierarchy row is marked', (await evalJs(`document.querySelector('#object-tree [data-node="1"]').getAttribute('aria-selected')`)) === 'true');
  const before = selected;
  await click('#frame-selection-btn');
  const framed = await settle('3-framed-selection');
  check('Frame selection moves the camera and keeps the highlight', diffFraction(before.image, framed.image, framed.area) > 0.02 && violet(framed) > baseViolet + 1000);
  await click('#clear-selection-btn');
  const cleared = await settle('4-cleared');
  check('Clear selection removes the highlight', violet(cleared) <= baseViolet + 30 && !(await text('#selection-label')) && (await evalJs(`document.getElementById('clear-selection-btn').disabled`)), `violet pixels=${violet(cleared)}`);
  await click('#frame-model-btn');

  // diagnostic views
  const material0 = await settle('5-material');
  const modeShots = {};
  for (const m of ['wireframe', 'normals', 'uv']) {
    await click(`[data-mode="${m}"]`);
    modeShots[m] = await settle(`6-${m}`);
    check(`${m} view changes the rendering (and the radio reports it)`, diffFraction(material0.image, modeShots[m].image, material0.area) > 0.01 && (await evalJs(`document.querySelector('[data-mode="${m}"]').getAttribute('aria-checked')`)) === 'true', `${(diffFraction(material0.image, modeShots[m].image, material0.area) * 100).toFixed(1)}% differ`);
  }
  check('Normals view uses colour-coded normals (red/green/blue pixels present)', countPixels(modeShots.normals.image, modeShots.normals.area, (r, g, b) => (r > 150 && g < 140 && b < 140) || (b > 150 && r < 140)) > 200);
  await click('[data-mode="material"]');
  const restored = await settle('7-restored');
  const restoreDiff = diffFraction(material0.image, restored.image, material0.area);
  check('Diagnostic views restore the original rendering exactly (<0.2% of pixels differ)', restoreDiff < 0.002, `${(restoreDiff * 100).toFixed(3)}% differ`);
  check('Selection highlight stays visible in wireframe view (drawn in a separate pass)', await (async () => {
    await click('#object-tree [data-node="1"]'); await click('[data-mode="wireframe"]');
    const s = await settle('8-wire-selected'); await click('[data-mode="material"]'); await click('#clear-selection-btn');
    return violet(s) > violet(modeShots.wireframe) + 100;
  })());

  // keyboard
  await evalJs(`document.getElementById('viewer-pane').focus()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: '2', code: 'Digit2', text: '2' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '2', code: 'Digit2' });
  await sleep(150);
  check('Keyboard: pressing 2 in the viewport selects Wireframe', (await evalJs(`document.querySelector('[data-mode="wireframe"]').getAttribute('aria-checked')`)) === 'true');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: '1', code: 'Digit1', text: '1' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '1', code: 'Digit1' });
  await evalJs(`document.querySelector('#object-tree [data-node="3"]').focus()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await sleep(100);
  check('Keyboard: arrow keys move focus through the object tree', (await evalJs(`document.activeElement?.getAttribute('role')`)) === 'treeitem' && (await evalJs(`document.activeElement?.dataset.node`)) !== '3');
  const unnamed = await evalJs(`Array.from(document.querySelectorAll('button, input, [role="tab"], [role="radio"], [role="treeitem"]')).filter((e) => !e.hidden && e.type !== 'hidden').filter((e) => !(e.getAttribute('aria-label') || e.textContent || e.labels?.[0]?.textContent || e.getAttribute('title') || e.placeholder || '').trim()).map((e) => e.outerHTML.slice(0, 90))`);
  check('Accessibility: every visible or dialog button and input has an accessible name', unnamed.length === 0, unnamed.join(' | '));

  // export
  const exported = await exportReport();
  const rep = exported.json;
  check('Export: file name and schema', exported.name === 'side-table.inspection.json' && rep.schema === 'glb-inspector.report' && rep.file.name === 'side-table.glb');
  check('Export: summary equals the numbers on screen', rep.summary.errors === (await stat('errors')) && rep.summary.warnings === (await stat('warnings')) && rep.summary.passed === (await stat('passed')) && rep.summary.notChecked === (await stat('notChecked')));
  check('Export: measured bounds, triangle counts and Khronos validator version are present', Math.abs(rep.metrics.bounds.size[1] - 0.74) < 1e-6 && rep.metrics.triangles.rendered === 72 && !!rep.tool.khronosValidatorVersion && rep.validator.numErrors === 0, `validator ${rep.tool.khronosValidatorVersion}`);
  check('Export: lists unperformed checks with reasons, includes settings and limitations, and carries no certification claim',
    rep.coverage.checked.includes('part-intersection') && rep.coverage.notChecked.every((c) => c.reason.length > 10) && rep.settings.budgets.maxTriangles === 100000 && rep.limitations.length > 2 && /do not certify/.test(rep.disclaimer) && !/AR[- ]ready|certified/i.test(JSON.stringify(rep).replace(rep.disclaimer, '')));

  // ---- 2. sample with defects ----
  await evalJs(`window.__transitions.length = 0`);
  await expecting('loader-texture', [/Couldn't load texture/i], async () => { await click('[data-sample="defects-demo.glb"]'); await waitLoaded(); });
  check('Defect sample: 2 errors, 1 warning, derived from the findings', (await stat('errors')) === 2 && (await stat('warnings')) === 1, `errors=${await stat('errors')}, warnings=${await stat('warnings')}`);
  const demoBase = await settle('8b-defect-sample');
  const demoViolet = violet(demoBase);
  const ids = await findingIds();
  check('Defect sample: findings have stable ids (missing UV, texture decode, texture budget)', ['uv-missing:mesh=0:prim=0:set=0', 'texture-decode:image=1', 'texture-budget:image=2'].every((i) => ids.includes(i)), ids.join(', '));
  check('Defect sample: the broken texture is an error even though the viewer still returned a scene (and the viewer\'s own drop is confirmed)', /The viewer confirmed it/.test(await text('[data-finding-id="texture-decode:image=1"]')) && (expectedCounts.get('loader-texture') ?? 0) >= 1, `loader errors seen: ${expectedCounts.get('loader-texture') ?? 0}`);
  check('Defect sample: the dropped texture is not counted twice', !ids.some((i) => i.startsWith('texture-load:')));
  check('Defect sample: errors are listed first; no card is expanded and no evidence is visible initially', await evalJs(`(() => { const cards = [...document.querySelectorAll('[data-finding-id]')]; const vis = (e) => !e.hidden && e.getClientRects().length > 0; return cards.length > 0 && cards.every((c) => c.querySelector('.finding__toggle').getAttribute('aria-expanded') === 'false' && !vis(c.querySelector('.finding__body'))) && document.querySelector('.group').dataset.group === 'error'; })()`));
  await click('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"] .finding__toggle');
  await sleep(100);
  check('Details on the UV card sets aria-expanded="true" and shows evidence, a recommended action and the affected object', await evalJs(`(() => { const c = document.querySelector('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"]'); const body = c.querySelector('.finding__body'); return c.querySelector('.finding__toggle').getAttribute('aria-expanded') === 'true' && !body.hidden && body.getClientRects().length > 0 && /recommended action/i.test(body.textContent) && /evidence/i.test(body.textContent) && /Seat/.test(c.textContent); })()`));
  await click('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"] .finding__toggle');
  check('Defect sample: passed checks are collapsed', (await evalJs(`document.querySelector('[data-fold="passed"]').open`)) === false);
  await click('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"] [data-act="locate"]');
  const located = await settle('9-located-seat');
  check('Locate object: selects the affected part, highlights it and selects it in the hierarchy', /Seat/.test(await text('#selection-label')) && violet(located) > demoViolet + 1000 && (await evalJs(`document.querySelector('#object-tree [aria-selected="true"] .tree-label')?.textContent`)) === 'Seat', `violet=${violet(located)}`);
  // With the Seat selected the Issues list shows only that object's issues; "Show all issues" brings the rest back.
  await evalJs(`(() => { const t = document.querySelector('[data-act="toggle-issue-filter"]'); if (t && t.getAttribute('aria-pressed') !== 'true') t.click(); })()`);
  await sleep(300);
  check('Texture-budget card offers "Resize options"; activating it focuses the "Lowest allowed texture resolution" select', await (async () => {
    const has = await evalJs(`[...document.querySelectorAll('[data-finding-id="texture-budget:image=2"] [data-act="resize-options"]')].some((b) => /Resize options/.test(b.textContent))`);
    await click('[data-finding-id="texture-budget:image=2"] [data-act="resize-options"]');
    await sleep(300);
    return has === true && (await evalJs(`document.activeElement && document.activeElement.id`)) === 'opt-budget-floor';
  })());
  await click('[data-finding-id="texture-budget:image=2"] .chip[data-target^="material"]');
  const mat = await settle('10-material-selected');
  check('Selecting a material chip highlights the parts that use it (Armrest)', /Trim/.test(await text('#selection-label')) && violet(mat) > demoViolet + 200);
  await click('#tab-textures');
  check('Textures tab: 3 images with sizes; the truncated one is flagged "Cannot decode"', (await count('#panel-textures [data-image]')) === 3 && /2560 × 256/.test(await text('#panel-textures')) && /Cannot decode/.test(await text('[data-image="1"]')));
  await click('#tab-materials');
  check('Materials tab: lists the 4 materials with primitive and triangle counts', (await count('#panel-materials [data-material]')) === 4 && /triangles/.test(await text('#panel-materials')));
  await click('#tab-issues');

  // budgets: applied to stored measurements, with no reload
  await evalJs(`window.__transitions.length = 0`);
  await click('#budgets-open');
  await typeInto('#max-texture-input', '4096');
  await sleep(200);
  check('Raising the texture budget removes the warning immediately, without reloading the model or re-running the analysis', (await stat('warnings')) === 0 && (await evalJs('window.__transitions.length')) === 0, `transitions=${await evalJs('JSON.stringify(window.__transitions)')}`);
  await typeInto('#max-texture-input', '1024');
  await sleep(200);
  check('Lowering it brings the warning back', (await stat('warnings')) === 1 && (await findingIds()).includes('texture-budget:image=2'));
  for (const [sel, bad] of [['#max-triangles-input', '0'], ['#max-triangles-input', '-5'], ['#max-triangles-input', '1.5'], ['#max-materials-input', '1e999'], ['#threshold-input', '0'], ['#threshold-input', '-1']]) {
    await typeInto(sel, bad); await sleep(100);
    const errId = sel.replace('-input', '-error').replace('#', '#');
    check(`Invalid budget "${bad}" is rejected and the last valid value is kept`, (await evalJs(`document.querySelector(${JSON.stringify(sel)}).getAttribute('aria-invalid')`)) === 'true' && (await text(errId)).length > 0 && (await stat('warnings')) === 1, await text(errId));
  }
  await typeInto('#max-materials-input', '3'); await sleep(150);
  check('Material budget: 4 materials over a limit of 3 adds a warning', (await findingIds()).includes('material-budget'));
  await typeInto('#threshold-input', '0.005'); await sleep(150);
  await evalJs(`(() => { const t = document.querySelector('[data-act="toggle-issue-filter"]'); if (t && t.getAttribute('aria-pressed') !== 'true') t.click(); })()`); await sleep(200);
  check('File-size budget applies to the stored size', (await findingIds()).includes('file-size'));
  await click('#budgets-close');
  await send('Page.reload');
  await until(async () => (await attr('state')) === 'idle', 'reload');
  await click('#budgets-open');
  check('Budgets persist across a reload', (await evalJs(`document.getElementById('max-texture-input').value`)) === '1024' && (await evalJs(`document.getElementById('max-materials-input').value`)) === '3' && (await evalJs(`document.getElementById('threshold-input').value`)) === '0.005');
  await click('#budgets-reset');
  check('Reset to defaults restores them', (await evalJs(`document.getElementById('max-texture-input').value`)) === '2048' && (await evalJs(`document.getElementById('threshold-input').value`)) === '10');
  await click('#budgets-close');

  // ---- 3. over-budget sample, cancellation (best effort) ----
  await click('[data-sample="side-table-dense.glb"]');
  const cancelSeen = await until(async () => (await evalJs(`!!document.getElementById('cancel-analysis')`)) || (await attr('analysis')) === 'done', 'analysis progress or completion', 60000).then(() => evalJs(`!!document.getElementById('cancel-analysis')`));
  if (cancelSeen) {
    await click('#cancel-analysis');
    await waitAttr('analysis', 'cancelled', 10000);
    check('Cancel analysis: state becomes cancelled, pending checks become "not checked", Export is enabled', (await stat('notChecked')) > 5 && !(await evalJs(`document.getElementById('export-btn').disabled`)) && /cancelled/i.test(await text('.analysis')));
    const cancelled = (await exportReport()).json;
    check('Cancelled run: the report marks the analysis as cancelled and never lists skipped checks as passed', cancelled.analysis === 'cancelled' && !cancelled.coverage.checked.includes('khronos-validator'));
  } else skip('Cancel analysis', 'the analysis finished before the Cancel button could be clicked (covered by unit tests of AnalysisSession)');
  await click('[data-sample="side-table-dense.glb"]');
  await waitLoaded(60000);
  const denseIds = await findingIds();
  check('Over-budget sample: file-size and triangle budgets warn; summary counts match', denseIds.includes('file-size') && denseIds.includes('triangle-budget') && (await stat('warnings')) === 2, denseIds.join(', '));

  // ---- 4. invalid file ----
  const errorsBefore = unexpected.length;
  await chooseFile(invalid);
  await waitAttr('state', 'invalid');
  check('Invalid file: clear message, one error, no hierarchy, no thrown errors', /Not a valid GLB/.test(await text('#viewer-overlay')) && (await stat('errors')) === 1 && /Open a GLB|No objects|^$/i.test((await text('#object-tree')).trim()) && unexpected.length === errorsBefore, await text('[data-finding-id="glb-container:invalid"] .finding__summary'));
  check('Invalid file: dependent checks are "not checked", never passed', (await stat('notChecked')) >= 10);

  // ---- 5. external references ----
  const requestsBefore = requests.length;
  await chooseFile(external);
  await waitAttr('state', 'blocked');
  await sleep(1500);
  const listing = await text('#panel-issues');
  check('External references: blocked, preview explained, 6 references listed as separate errors', /Preview unavailable/.test(await text('#viewer-overlay')) && (await count('[data-finding-id^="external-reference:"]')) === 6 && (await stat('errors')) >= 6);
  check('External references: all affected URIs are named', ['model.bin', 'extra-buffer.bin', 'proto.bin', 'tex.png', 'oak-albedo.png', 'file:///C:/secret/tex.png'].every((s) => listing.includes(s)));
  const leaked = requests.slice(requestsBefore).filter((u) => /127\.0\.0\.1:4999|extra-buffer|proto\.bin|tex\.png|oak-albedo|secret/.test(u));
  check('Browser issued NO request to any referenced URI (network log)', leaked.length === 0, leaked.join(', '));
  await sleep(500);
  check('Canary server received 0 requests (page and worker included)', canaryHits.length === 0, canaryHits.join(', '));
  check('Blocked file still lists its objects (read from the JSON, nothing loaded)', (await count('#object-tree [role="treeitem"]')) > 0);
  await shot('11-blocked');

  // ---- 5b. unnamed mesh nodes (read from the original glTF nodes) ----
  await chooseFile(unnamedParts);
  await waitLoaded();
  const unnamedIds = (await findingIds()).filter((i) => i.startsWith('unnamed-mesh:'));
  check('Unnamed mesh nodes: one warning per unnamed mesh node (a nameless group is ignored)', (await stat('warnings')) === 2 && JSON.stringify(unnamedIds) === JSON.stringify(['unnamed-mesh:node=2', 'unnamed-mesh:node=3']), unnamedIds.join(', '));
  await click('[data-finding-id="unnamed-mesh:node=2"] [data-act="locate"]');
  await sleep(300);
  check('Unnamed mesh node: Locate selects that node', /Node 2 \(unnamed\)/.test(await text('#selection-label')) && (await evalJs(`document.querySelector('#object-tree [aria-selected="true"] .tree-label')?.textContent`)) === 'Node 2 (unnamed)');

  // ---- 5c. flipped face: winding-consistency card and "Inspect normals" ----
  await chooseFile(flippedFace);
  await waitLoaded();
  const windingId = (await findingIds()).find((i) => i.startsWith('winding-consistency:'));
  check('Flipped face: a winding-consistency card appears', !!windingId, (await findingIds()).join(', '));
  if (windingId) {
    check('Flipped face: the card offers "Inspect normals"', (await count(`[data-finding-id="${windingId}"] [data-act="inspect-normals"]`)) === 1);
    await click(`[data-finding-id="${windingId}"] [data-act="inspect-normals"]`);
    await sleep(400);
    check('Inspect normals selects the target and sets the Normals mode radio aria-checked="true"', (await evalJs(`document.querySelector('[data-mode="normals"]').getAttribute('aria-checked')`)) === 'true' && /^Selected:/.test(await text('#selection-label')), await text('#selection-label'));
    await click('[data-mode="material"]');
    await click('#clear-selection-btn');
  }

  // ---- 6. drag and drop, rapid selection ----
  const box = await evalJs(`(() => { const r = document.getElementById('viewer-pane').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const drag = (type) => send('Input.dispatchDragEvent', { type, x: box.x, y: box.y, data: { items: [], files: [join(root, 'public/samples/side-table.glb')], dragOperationsMask: 1 } });
  await drag('dragEnter'); await drag('dragOver');
  const hintShown = !(await evalJs(`document.getElementById('drop-hint').hidden`));
  await drag('drop');
  await waitLoaded();
  check('Drag-and-drop shows a hint and loads the dropped GLB; inspection starts automatically', hintShown && /side-table\.glb/.test(await text('#file-chip')), `hint shown: ${hintShown}`);
  await evalJs(`document.querySelector('[data-sample="side-table-dense.glb"]').click(); document.querySelector('[data-sample="defects-demo.glb"]').click();`);
  await expecting('loader-texture', [/Couldn't load texture/i], async () => { await waitLoaded(60000); await sleep(2500); });
  check('Rapid selection: only the last file is active, with its own results', /defects-demo\.glb/.test(await text('#file-chip')) && (await stat('errors')) === 2 && !(await findingIds()).includes('file-size'));

  // ---- 7. small screens ----
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  const tabsVisible = await evalJs(`getComputedStyle(document.querySelector('.mobile-tabs')).display !== 'none'`);
  const viewerBox = await evalJs(`(() => { const r = document.getElementById('viewer-pane').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
  check('Small screen: tabs replace the columns and the viewport stays usable (not a sliver)', tabsVisible && viewerBox.w >= 340 && viewerBox.h >= 400, `${Math.round(viewerBox.w)}×${Math.round(viewerBox.h)}`);
  await shot('12-mobile-viewer');
  await click('#mtab-inspector');
  await shot('13-mobile-findings');
  check('Small screen: the Findings tab shows the inspector and hides the viewer', (await evalJs(`getComputedStyle(document.getElementById('inspector')).display !== 'none' && getComputedStyle(document.getElementById('viewer-pane')).display === 'none'`)) && (await count('[data-finding-id]')) > 0);
  await click('[data-finding-id="uv-missing:mesh=0:prim=0:set=0"] [data-act="locate"]');
  await sleep(300);
  check('Small screen: "Locate object" switches back to the viewport', (await evalJs(`document.getElementById('workspace').dataset.mobileTab`)) === 'viewer');
  await click('#mtab-objects');
  await shot('14-mobile-objects');
  check('Small screen: the Objects tab shows the hierarchy', (await count('#object-tree [role="treeitem"]')) > 0);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(300);
  check('Reduced motion: no CSS animations or transitions are running', (await evalJs('document.getAnimations().length')) === 0);

  // ---- 7b. optimize strip: no sideways scroll, bounded height, accessible names ----
  const sizeTo = async (w, hgt, mobile = false) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile }); await sleep(450); };
  const stripMetrics = () => evalJs(`(() => { const d = document.scrollingElement; const strip = document.getElementById('optimize-strip');
    const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;visibility:hidden;height:var(--strip-max)'; strip.append(probe);
    const max = probe.getBoundingClientRect().height; probe.remove();
    return { sw: d.scrollWidth, cw: d.clientWidth, viewer: document.getElementById('viewer-pane').getBoundingClientRect().height, strip: strip.getBoundingClientRect().height, max, visible: !strip.hidden && getComputedStyle(strip).display !== 'none' }; })()`);
  for (const [w, hgt, mobile] of [[1440, 900, false], [1025, 600, false], [1024, 600, false], [390, 844, true]]) {
    await sizeTo(w, hgt, mobile);
    if (w <= 1024) { await click('#mtab-viewer'); await sleep(250); }
    const m = await stripMetrics();
    check(`Optimize strip ${w}x${hgt}: always visible and the page has no sideways scroll`, m.visible && m.sw <= m.cw, JSON.stringify(m));
    if (w === 1025) check('Optimize strip 1025x600: the viewport keeps at least 240 px and the strip stays within --strip-max', m.viewer >= 240 && m.strip <= m.max + 1 && m.max > 0, JSON.stringify(m));
    // Visual pass (a model is open here): dark header, card panels, amber primary button, header controls, focus ring.
    // A real key press first, so the browser is in keyboard modality and :focus-visible applies to the programmatic focus below.
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const v = await evalJs(`(() => {
      const parse = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
      const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      const lum = (c) => { const [r, g, b] = parse(c); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
      const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const top = document.querySelector('.topbar'); const ts = getComputedStyle(top);
      const exp = document.getElementById('export-btn'); const es = getComputedStyle(exp);
      const panels = ['.panel', '.strip', '.viewer-pane'].map((sel) => { const e = document.querySelector(sel); if (!e) return { sel, missing: true }; const s = getComputedStyle(e);
        return { sel, radius: parseFloat(s.borderTopLeftRadius), border: parseFloat(s.borderTopWidth), style: s.borderTopStyle, shadow: s.boxShadow !== 'none' }; });
      const actions = document.querySelector('.topbar__actions');
      const labels = actions ? [...actions.querySelectorAll('summary, button')].map((b) => b.textContent.trim()) : [];
      const hdrText = [...top.querySelectorAll('.brand h1, .topbar .btn:not(.btn--primary), .local-badge')].filter((e) => e.getClientRects().length).map((e) => contrast(getComputedStyle(e).color, ts.backgroundColor));
      const focusTarget = document.getElementById('budgets-open'); focusTarget.focus();
      const fs = getComputedStyle(focusTarget);
      return { headerBg: ts.backgroundColor, headerLum: lum(ts.backgroundColor), panels, exportBg: es.backgroundColor, exportDisabled: exp.disabled, exportContrast: contrast(es.color, es.backgroundColor),
        labels, minHeaderContrast: Math.min(...hdrText), focus: { visible: focusTarget.matches(':focus-visible'), style: fs.outlineStyle, width: parseFloat(fs.outlineWidth), color: fs.outlineColor, contrast: contrast(fs.outlineColor, ts.backgroundColor) } };
    })()`);
    const near = (c, [r, g, b]) => { const p = (c.match(/[\d.]+/g) || []).map(Number); return Math.abs(p[0] - r) <= 2 && Math.abs(p[1] - g) <= 2 && Math.abs(p[2] - b) <= 2; };
    check(`Visual ${w}x${hgt}: the header is dark (relative luminance < 0.1) and its text has at least 4.5:1 contrast`, v.headerLum < 0.1 && v.minHeaderContrast >= 4.5, `bg=${v.headerBg} lum=${v.headerLum.toFixed(3)} minContrast=${v.minHeaderContrast.toFixed(2)}`);
    check(`Visual ${w}x${hgt}: card panels, the strip and the viewer have a 1px border, a radius of at least 10px and a shadow`, v.panels.every((p) => !p.missing && p.radius >= 10 && p.border >= 1 && p.style !== 'none' && p.shadow), JSON.stringify(v.panels));
    check(`Visual ${w}x${hgt}: the enabled Export report button is amber with at least 4.5:1 text contrast`, !v.exportDisabled && near(v.exportBg, [242, 140, 40]) && v.exportContrast >= 4.5, `bg=${v.exportBg} disabled=${v.exportDisabled} contrast=${v.exportContrast.toFixed(2)}`);
    check(`Visual ${w}x${hgt}: Samples and Budgets are present in the header actions`, v.labels.includes('Samples') && v.labels.includes('Budgets'), v.labels.join(', '));
    check(`Visual ${w}x${hgt}: a focused control in the dark header shows an outline of at least 2px that contrasts with it`, v.focus.visible && v.focus.style !== 'none' && v.focus.width >= 2 && v.focus.contrast >= 3, JSON.stringify(v.focus));
    await evalJs(`document.activeElement?.blur()`);
  }
  // ---- 7a. header menus: colours, placement inside the viewport, Escape and outside click, current sample ----
  const pageContrast = `const parse = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
    const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    const lum = (c) => { const [r, g, b] = parse(c); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
    const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const pair = (e) => { const s = getComputedStyle(e); const d = e.querySelector('span'); return { fg: s.color, bg: s.backgroundColor, ratio: contrast(s.color, s.backgroundColor), desc: d ? contrast(getComputedStyle(d).color, s.backgroundColor) : null }; };`;
  const key = async (k, code, vk) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); };
  const menuOpen = (id) => evalJs(`document.getElementById(${JSON.stringify(id)}).open`);
  const openMenu = async (id) => { await evalJs(`(() => { const m = document.getElementById(${JSON.stringify(id)}); if (!m.open) m.querySelector('summary').click(); })()`); await sleep(200); };
  const menuState = (id, itemSel) => evalJs(`(() => { ${pageContrast}
    const m = document.getElementById(${JSON.stringify(id)}); const p = m.querySelector('.menu__panel'); const r = p.getBoundingClientRect();
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    const items = [...p.querySelectorAll('.menu__item')].filter((e) => e.getClientRects().length);
    const normal = items.find((e) => e !== document.activeElement && !e.matches('[aria-current="true"]'));
    const cur = p.querySelector('[aria-current="true"]');
    return { inside: r.left >= -0.5 && r.top >= -0.5 && r.right <= vw + 0.5 && r.bottom <= vh + 0.5, rect: [r.left, r.top, r.right, r.bottom].map(Math.round), vp: [vw, vh],
      normal: normal ? pair(normal) : null, current: cur ? { ...pair(cur), mark: !!cur.querySelector('.menu__mark'), markRatio: cur.querySelector('.menu__mark') ? contrast(getComputedStyle(cur.querySelector('.menu__mark')).color, getComputedStyle(cur).backgroundColor) : null, sample: cur.dataset.sample } : null,
      currentCount: p.querySelectorAll('[aria-current="true"]').length }; })()`);
  const focusState = (id) => evalJs(`(() => { ${pageContrast}
    const e = document.getElementById(${JSON.stringify(id)}).querySelector('.menu__item:not([aria-current="true"])'); e.focus();
    return { visible: e.matches(':focus-visible'), ...pair(e) }; })()`);
  const okPair = (p) => !!p && p.ratio >= 4.5 && (p.desc === null || p.desc >= 4.5);
  for (const [w, hgt, mobile] of [[1440, 900, false], [1024, 600, false], [390, 844, true]]) {
    await sizeTo(w, hgt, mobile);
    const tag = `Menus ${w}x${hgt}`;
    for (const id of ['samples-menu', 'export-menu']) {
      const label = id === 'samples-menu' ? 'Samples' : 'Export';
      await openMenu(id);
      check(`${tag}: the ${label} menu opens`, await menuOpen(id) === true);
      await key('Tab', 'Tab', 9); // keyboard modality, so :focus-visible applies to the programmatic focus below
      const st = await menuState(id);
      check(`${tag}: the ${label} panel lies fully inside the viewport`, st.inside, `${JSON.stringify(st.rect)} in ${JSON.stringify(st.vp)}`);
      check(`${tag}: ${label} item text (and description) has at least 4.5:1 contrast in the normal state`, okPair(st.normal), JSON.stringify(st.normal));
      const fo = await focusState(id);
      check(`${tag}: ${label} item has at least 4.5:1 contrast in the keyboard-focus (:focus-visible) state`, fo.visible && okPair(fo), JSON.stringify(fo));
      await key('Escape', 'Escape', 27);
      await sleep(150);
      check(`${tag}: Escape closes the ${label} menu and returns focus to its summary`, !(await menuOpen(id)) && (await evalJs(`document.activeElement === document.getElementById(${JSON.stringify(id)}).querySelector('summary')`)));
      await openMenu(id);
      await click('#viewer-pane'); // a click outside the menu (bubbles to the document)
      await sleep(150);
      check(`${tag}: an outside click closes the ${label} menu`, !(await menuOpen(id)));
    }
    // the current sample is marked after opening a sample, and the mark is readable
    await click('[data-sample="side-table.glb"]');
    await waitLoaded();
    await openMenu('samples-menu');
    const cs = await menuState('samples-menu');
    check(`${tag}: the opened sample is the only item marked current (aria-current, check mark) with at least 4.5:1 contrast`, cs.currentCount === 1 && !!cs.current && cs.current.sample === 'side-table.glb' && cs.current.mark && cs.current.markRatio >= 4.5 && okPair(cs.current), JSON.stringify(cs.current));
    check(`${tag}: the Samples panel stays inside the viewport with the current mark showing`, cs.inside, `${JSON.stringify(cs.rect)} in ${JSON.stringify(cs.vp)}`);
    await shot(`menu-samples-${w}x${hgt}`);
    await key('Escape', 'Escape', 27);
    await sleep(150);
    await openMenu('export-menu');
    await shot(`menu-export-${w}x${hgt}`);
    await key('Escape', 'Escape', 27);
    await sleep(150);
  }

  await sizeTo(1280, 800);
  // "Resize options" (revealResize) opened Advanced earlier; the next checks are about the collapsed state, so collapse it first.
  if ((await evalJs(`document.getElementById('opt-advanced').getAttribute('aria-expanded')`)) === 'true') { await click('#opt-advanced'); await sleep(300); }
  const stripNames = await evalJs(`(() => {
    const strip = document.getElementById('optimize-strip');
    const name = (e) => (e.getAttribute('aria-label') || e.labels?.[0]?.textContent || e.textContent || '').trim();
    const infos = [...strip.querySelectorAll('button.strip__info')];
    const adv = document.getElementById('opt-advanced');
    return { infos: infos.map((b) => ({ name: name(b), tip: document.getElementById(b.getAttribute('aria-describedby'))?.getAttribute('role') ?? null, tipText: (document.getElementById(b.getAttribute('aria-describedby'))?.textContent ?? '').trim().length > 0 })),
      adv: adv ? { name: name(adv), expanded: adv.getAttribute('aria-expanded'), controls: adv.getAttribute('aria-controls'), target: !!document.getElementById(adv.getAttribute('aria-controls')) } : null,
      actions: ['opt-preview', 'opt-download'].map((id) => { const b = document.getElementById(id); return b ? name(b) : null; }),
      unnamed: [...strip.querySelectorAll('button, input, select')].filter((e) => !e.hidden && !name(e)).map((e) => e.outerHTML.slice(0, 80)) };
  })()`);
  check('Optimize strip accessibility: the Advanced disclosure is named, collapsed, and controls an existing region', !!stripNames.adv && !!stripNames.adv.name && stripNames.adv.expanded === 'false' && stripNames.adv.target, JSON.stringify(stripNames.adv));
  check('Optimize strip accessibility: Preview and Download have names; no strip control is unnamed', stripNames.actions.every((n) => n) && stripNames.unnamed.length === 0, JSON.stringify(stripNames));
  await click('#opt-advanced');
  await until(async () => (await evalJs(`document.getElementById('opt-advanced').getAttribute('aria-expanded')`)) === 'true', 'advanced expanded');
  const infoNames = await evalJs(`[...document.getElementById('optimize-strip').querySelectorAll('button.strip__info')].map((b) => ({ name: (b.getAttribute('aria-label') || b.textContent || '').trim(), tip: document.getElementById(b.getAttribute('aria-describedby'))?.getAttribute('role') ?? null, tipText: (document.getElementById(b.getAttribute('aria-describedby'))?.textContent ?? '').trim().length > 0 }))`);
  check('Optimize strip accessibility: each info button (in Advanced) has a name and describes itself with a role=tooltip that has text', infoNames.length >= 1 && infoNames.every((i) => i.name && i.tip === 'tooltip' && i.tipText), JSON.stringify(infoNames));
  const advOpen = await evalJs(`(() => { const b = document.getElementById('opt-advanced'); const r = document.getElementById(b.getAttribute('aria-controls')); const unnamed = [...r.querySelectorAll('button, input, select')].filter((e) => !(e.getAttribute('aria-label') || e.labels?.[0]?.textContent || e.textContent || '').trim()).length; const fl = document.getElementById('opt-budget-floor'); return { shown: !r.hidden, unnamed, floor: fl && r.contains(fl) ? (fl.getAttribute('aria-label') || fl.labels?.[0]?.textContent || '').trim() : null }; })()`);
  check('Optimize strip accessibility: the texture-resolution select is in Advanced (not in the main column) and has a visible label name', typeof advOpen.floor === 'string' && advOpen.floor.length > 0, JSON.stringify(advOpen.floor));
  check('Optimize strip accessibility: expanding Advanced shows its region and every control in it is named', advOpen.shown && advOpen.unnamed === 0, JSON.stringify(advOpen));
  await click('#opt-advanced');
  await until(async () => (await evalJs(`document.getElementById('opt-advanced').getAttribute('aria-expanded')`)) === 'false', 'advanced collapsed');
  await sleep(200);

  // ---- 7. hardening milestone: layout, dimension lines, header art, resource safety ----
  await hardeningChecks({ ...ctx, click, text, count, attr, waitAttr, waitLoaded });
  // ---- 7b2. widths 390, 768, 1024, 1280 and 1440: overflow, header, tabs, canvas, overlays, Edit tab, strip actions ----
  await widthChecks({ ...ctx, click, waitLoaded });
  // ---- 7c. consistent data: the shown version, preview numbers, Selected object next to Whole file, Apply/Discard ----
  {
    await sizeTo(1440, 900);
    await send('Page.navigate', { url: `${BASE}/?debug=1` }); // the debug hooks (__optimizeDebug, __viewerDebug) exist only with ?debug=1
    await until(async () => (await attr('state')) === 'idle', 'app boot (debug)');
    await click('[data-sample="side-table-dense.glb"]');
    await waitLoaded(60000);
    await until(async () => !(await evalJs(`document.getElementById('opt-edit-detail').disabled`)), 'Edit detail enabled', 60000);
    await click('#tab-issues');
    await sleep(500);
    const version = () => evalJs(`document.querySelector('.scope__version')?.textContent ?? ''`);
    const fileNum = async (label) => { const t = await evalJs(`(() => { for (const d of document.querySelectorAll('[data-scope="file"] dl > div')) if (d.querySelector('dt').textContent === ${JSON.stringify(label)}) return d.querySelector('dd').textContent; return ''; })()`); const m = /^[\d,]+/.exec(t); return m ? Number(m[0].replace(/,/g, '')) : null; };
    const objectTris = async () => { const t = await evalJs(`(() => { for (const d of document.querySelectorAll('[data-scope="object"] dl > div')) if (d.querySelector('dt').textContent === 'Triangles') return d.querySelector('dd').textContent; return ''; })()`); const m = /^[\d,]+/.exec(t); return m ? Number(m[0].replace(/,/g, '')) : null; };
    const exportState = () => evalJs(`(() => { const b = document.getElementById('export-btn'); return { disabled: b.getAttribute('aria-disabled') === 'true', title: b.title, label: b.textContent.trim() }; })()`);
    const refresh = () => evalJs(`window.__viewerDebug.lastRefreshMs()`);
    const editPhase = () => evalJs(`window.__optimizeDebug.editPhase()`);
    const optStatus = () => evalJs(`window.__optimizeDebug.state()`);
    const setSlider = (p) => evalJs(`(() => { const s = document.getElementById('edit-ratio'); s.value = '${p}'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const selectByName = async (name) => { const i = await evalJs(`[...document.querySelectorAll('#object-tree [role=treeitem]')].findIndex((e) => (e.querySelector('.tree-label')?.textContent ?? '').includes(${JSON.stringify(name)}))`); if (i < 0) return false; await evalJs(`document.querySelectorAll('#object-tree [role=treeitem]')[${i}].click()`); await sleep(500); return true; };
    const openEdit = async () => { await click('[data-mode="wireframe"]'); await sleep(300); await click('#opt-edit-detail'); await until(async () => (await editPhase()) === 'active', 'edit mode active', 30000); await sleep(500); };
    const PREVIEW = 'Version: Work-in-progress preview (not verified)';

    // Original
    check('Consistent data: the Issues tab starts with "Version: Original file" and shows the Whole file section', (await version()) === 'Version: Original file' && (await count('[data-scope="file"]')) === 1 && (await count('[data-scope="object"]')) === 0, await version());
    const origTri = await fileNum('Triangles');
    check('Consistent data: the original file has a measured triangle count', Number.isInteger(origTri) && origTri > 1000, String(origTri));
    check('Consistent data: with the original shown, Export is enabled', !(await exportState()).disabled);

    // Edit: the slider makes the label and the whole-file numbers follow the preview
    await openEdit();
    await setSlider(60);
    const reduced = async () => { const n = await fileNum('Triangles'); return n !== null && n < origTri; };
    // A preview still being computed keeps showing the previous numbers: wait until the editor says it is done (aria-busy) and the number holds.
    const idle = () => evalJs(`document.getElementById('edit-ratio')?.getAttribute('aria-busy') !== 'true'`);
    const stable = async (what) => { await until(async () => (await version()) === PREVIEW && (await reduced()) && (await idle()), what, 60000); let a = await fileNum('Triangles'); for (let i = 0; i < 10; i++) { await sleep(700); const b = await fileNum('Triangles'); if (b === a && (await idle())) return b; a = b; } return a; };
    const tri60 = await stable('preview label with reduced numbers');
    check('Preview: the label reads "Work-in-progress preview (not verified)" and the Whole file numbers are the preview\u2019s (fewer than the original)', tri60 < origTri, `${tri60} vs ${origTri}`);
    check('Preview: Whole file says "Issues are checked when the copy is created."', /Issues are checked when the copy is created\./.test(await text('[data-note="issues-unchecked"]')), await text('[data-scope="file"]'));
    await setSlider(30);
    await until(async () => { const n = await fileNum('Triangles'); return n !== null && n < tri60; }, 'preview numbers follow the slider', 30000);
    const tri30 = await stable('stable preview at 30 %');
    check('Preview: moving the slider further down lowers the Whole file triangles again', tri30 < tri60 && (await version()) === PREVIEW, `${tri30} < ${tri60}`);
    const ex = await exportState();
    check('Preview: Export is disabled and the reason is given', ex.disabled && /work-in-progress preview cannot be exported/i.test(ex.title), JSON.stringify(ex));
    await sleep(500);
    await shot('browser-wip-preview-label');

    // Preview with a selection: Selected object sits next to Whole file
    check('Preview: selecting an object in the tree works', await selectByName('CarvedPanel'));
    const order = await evalJs(`(() => { const o = document.querySelector('[data-scope="object"]'), f = document.querySelector('[data-scope="file"]'); return o && f ? { before: !!(o.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING), name: o.querySelector('.scope__name')?.textContent } : null; })()`);
    check('Preview + selection: the Selected object section comes right before Whole file and names the object (no borrowed numbers)', !!order && order.before && /CarvedPanel/.test(order.name) && (await objectTris()) === null && (await version()) === PREVIEW, JSON.stringify(order));
    await until(async () => (await fileNum('Triangles')) !== null, 'preview numbers after selecting a part', 30000);
    const triSel = await fileNum('Triangles');
    check('Preview + selection: Whole file still shows the preview\u2019s numbers (the part is now the edit target, so they may differ), never the original\u2019s', triSel < origTri && (await version()) === PREVIEW && (await count('[data-note="issues-unchecked"]')) === 1, ` vs `);
    await evalJs(`document.getElementById('clear-selection-btn')?.click()`);
    await sleep(500);
    check('Clearing the selection removes the Selected object section', (await count('[data-scope="object"]')) === 0 && (await count('[data-scope="file"]')) === 1);

    // Whole-model preview, then another part is selected (after the drag, and during it): the geometry on screen is still the whole preview
    {
      const editWhole = async () => { const t = await evalJs(`document.getElementById('edit-readout')?.textContent ?? ''`); const m = /(?:Whole file|Triangles): [\d,]+ \u2192 ([\d,]+)/.exec(t); return m ? Number(m[1].replace(/,/g, '')) : null; };
      const settled = async (what) => { await until(async () => (await version()) === PREVIEW && (await fileNum('Triangles')) !== null, what, 30000); let a = await fileNum('Triangles'); for (let i = 0; i < 12; i++) { await sleep(700); const b = await fileNum('Triangles'); if (b === a && !(await evalJs(`document.getElementById('edit-ratio')?.getAttribute('aria-busy') === 'true'`))) return b; a = b; } return a; };
      await setSlider(40);
      const tri40 = await stable('whole-model preview at 40 %');
      check('Whole model at 40 %: the Whole file triangles are the preview\u2019s', tri40 < origTri && tri40 === (await editWhole()), `${tri40} vs Edit tab ${await editWhole()} vs orig ${origTri}`);
      check('Whole model at 40 %: selecting another part works', await selectByName('LowerShelf'));
      const afterSel = await settled('numbers after selecting LowerShelf');
      check('Whole model 40 % \u2192 select LowerShelf: Whole file (inspector and Edit tab) still shows the preview\u2019s number, not the original\u2019s', afterSel === tri40 && (await editWhole()) === tri40 && afterSel < origTri, `inspector ${afterSel}, Edit tab ${await editWhole()}, expected ${tri40}, orig ${origTri}`);
      await evalJs(`document.getElementById('clear-selection-btn')?.click()`);
      await sleep(500);
      await setSlider(45);
      await stable('whole-model preview at 45 %');
      await setSlider(40); // the drag is still being computed when the next part is selected
      check('Whole model dragged to 40 %: selecting a part right away works', await selectByName('LowerShelf'));
      const during = await settled('numbers after selecting during the drag');
      check('Whole model 40 % (still computing) \u2192 select LowerShelf: Whole file (inspector and Edit tab) ends at the same preview number, not the original\u2019s', during === tri40 && (await editWhole()) === tri40, `inspector ${during}, Edit tab ${await editWhole()}, expected ${tri40}, orig ${origTri}`);
      await sleep(300);
      await shot('browser-whole-preview-then-part');
      await evalJs(`document.getElementById('clear-selection-btn')?.click()`);
      await sleep(500);
    }

    // Discard: back to the original
    await click('#edit-discard');
    await until(async () => (await editPhase()) === 'off', 'edit mode closed', 15000);
    await until(async () => (await version()) === 'Version: Original file', 'label back to Original', 10000);
    check('Discard: the label is "Original file" again and the Whole file numbers are the original\u2019s', (await fileNum('Triangles')) === origTri && (await count('[data-note="issues-unchecked"]')) === 0, `${await fileNum('Triangles')} vs ${origTri}`);
    check('Discard: Export is enabled again', !(await exportState()).disabled, JSON.stringify(await exportState()));

    // Original with a selection: the object's numbers are next to the file's, and cannot exceed them
    check('Original: selecting an object in the tree works', await selectByName('CarvedPanel'));
    const oTri = await objectTris();
    const objSec = await evalJs(`(() => { const o = document.querySelector('[data-scope="object"]'), f = document.querySelector('[data-scope="file"]'); return o && f ? { before: !!(o.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING), text: o.innerText, toggle: !!o.querySelector('[data-act="toggle-issue-filter"]') } : null; })()`);
    check('Original + selection: the Selected object section (name, triangles, materials, textures, issues) comes before Whole file', !!objSec && objSec.before && /CarvedPanel/.test(objSec.text) && /Materials/.test(objSec.text) && /Textures/.test(objSec.text) && /Issues/.test(objSec.text) && objSec.toggle, JSON.stringify(objSec));
    check('Original + selection: the object\u2019s triangles are at most the file\u2019s triangles', Number.isInteger(oTri) && oTri > 0 && oTri <= origTri, `${oTri} vs ${origTri}`);
    check('Original + selection: Whole file does not change with the selection', (await fileNum('Triangles')) === origTri);
    await sleep(500);
    await shot('browser-issues-selected-object');
    await evalJs(`document.getElementById('clear-selection-btn')?.click()`);
    await sleep(500);
    check('Clearing the selection again removes the Selected object section', (await count('[data-scope="object"]')) === 0);

    // Apply: the verified copy and its numbers
    await openEdit();
    await setSlider(30);
    const triBeforeApply = await stable('preview numbers at 30 % again');
    await click('#edit-apply');
    await sleep(300);
    await until(async () => (await optStatus()) === 'done', 'verified copy created', 120000);
    await until(async () => (await version()) === 'Version: Verified copy', 'label Verified copy', 15000);
    const copyTri = await fileNum('Triangles');
    check('Apply: the label reads "Verified copy" and the Whole file numbers are the copy\u2019s (fewer than the original, equal to the last preview)', copyTri < origTri && copyTri === triBeforeApply && (await count('[data-note="issues-unchecked"]')) === 0, `${copyTri} vs orig ${origTri}, preview ${triBeforeApply}`);
    check('Apply: Export is enabled with the copy shown', !(await exportState()).disabled, JSON.stringify(await exportState()));

    // Timing of a version switch on the large sample
    const times = [];
    for (const v of ['original', 'optimized', 'original', 'optimized', 'original', 'optimized']) {
      await click(`#opt-variant-${v}`);
      await sleep(900);
      times.push(Math.round(await refresh()));
      const want = v === 'original' ? 'Version: Original file' : 'Version: Verified copy';
      if ((await version()) !== want) times.push(-1);
    }
    console.log(`Version switch refresh times (ms): ${times.join(', ')}`);
    check('Switching Original \u2194 Verified copy refreshes the inspector in under 1000 ms and the label follows each time', times.every((t) => t >= 0 && t < 1000), times.join(', '));
  }
  // ---- 8. whole-session checks ----
  check('No unexpected console errors, exceptions or CSP violations during the whole run', unexpected.length === 0, unexpected.join(' | '));
  const foreign = requests.filter((u) => !u.endsWith('/control') && !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:') && !u.startsWith('ws://127.0.0.1'));
  check('Every request in the whole session stayed on the app origin', foreign.length === 0, foreign.join(', '));
  console.log(`\nIntentional/expected errors observed: ${[...expectedCounts].map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}. Screenshots: ${ctx.shots}`);
} });