// TEMPORARY (task 30.1): phases of the interactive verification.
import { sleep } from './_r2common.mjs';

const rectEq = (a, b, tol = 1) => !!a && !!b && a.every((v, i) => Math.abs(v - b[i]) <= tol);
const stat = (h, k) => h.text(`[data-stat="${k}"] .chip-stat__value`);

export function tools(e) {
  const { ctx, h, OUT, join, writeFileSync, summarize, sha } = e;
  const { evalJs, until } = ctx;
  const t = {
    wholeTris: () => evalJs(`(() => { for (const d of document.querySelectorAll('[data-scope="file"] dl > div')) if (d.querySelector('dt').textContent === 'Triangles') return Number(d.querySelector('dd').textContent.replace(/[^0-9]/g, '')); return null; })()`),
    version: () => evalJs(`(document.querySelector('#inspector')?.innerText.match(/Version: [^\\n]*/) ?? [''])[0]`),
    viewMode: () => evalJs(`document.querySelector('#view-modes [aria-checked="true"]')?.dataset.mode ?? null`),
    errors: async () => Number(await stat(h, 'errors')),
    openEditor: async () => { await h.click('#opt-edit-detail'); await h.waitEdit('active', 120000); await sleep(1500); },
    discard: async () => { await h.click('#edit-discard'); await h.waitEdit('off', 60000); await sleep(1200); },
    waitRun: async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 8000 && (await h.optState()) === 'done') await sleep(200);
      await h.waitOpt('done', 600000);
      await sleep(1500);
    },
    apply: async () => { await h.click('#edit-apply'); await sleep(400); await t.waitRun(); },
    createOrOptimize: async () => { await h.click('#opt-preview'); await sleep(400); await t.waitRun(); },
    uvOpen: async (part) => {
      const ok = await h.pickPart(part);
      if (!ok) throw new Error(`part ${part} not found`);
      await evalJs(`document.querySelector('#view-modes [data-mode="uv"]').click()`);
      await sleep(500);
      await t.openEditor();
      await until(() => h.exists('#editor-uv'), 'UV panel', 30000);
      await evalJs(`document.getElementById('uv-advanced').open = true`);
      await sleep(500);
    },
    uvType: async (v) => {
      const set = async (id, x) => { await h.setField(id, x); };
      await set('uv-scale-u', v.scaleU);
      if (v.rotationDeg) await set('uv-rotation', v.rotationDeg);
      if (v.offsetU) await set('uv-offset-u', v.offsetU);
      if (v.offsetV) await set('uv-offset-v', v.offsetV);
      await sleep(800);
      return { scaleU: await h.num('uv-scale-u'), scaleV: await h.num('uv-scale-v'), rotationDeg: await h.num('uv-rotation'), offsetU: await h.num('uv-offset-u'), offsetV: await h.num('uv-offset-v') };
    },
    density: async () => ({ d: (await h.text('#uv-density')).trim(), r: (await h.text('#uv-repeat-out')).trim() }),
    save: (name, bytes) => { const p = join(OUT, name); writeFileSync(p, bytes); return p; },
    setTriangleLimit: async (n) => { await h.click('#budgets-open'); await sleep(250); await h.setField('max-triangles-input', n); await h.click('#budgets-close'); await sleep(400); },
    triangleLimit: () => evalJs(`(async () => { document.getElementById('budgets-open').click(); await new Promise((r) => setTimeout(r, 250)); const v = document.getElementById('max-triangles-input').value; document.getElementById('budgets-close').click(); return v; })()`),
    focusId: () => evalJs(`document.activeElement?.id ?? document.activeElement?.tagName`),
    selLabel: () => h.text('#selection-label'),
    uiState: async () => ({ camera: await evalJs(`JSON.stringify(window.__viewerDebug.camera())`), sel: (await h.text('#selection-label')).trim(), mode: await t.viewMode(), tab: await evalJs(`document.querySelector('#inspector [role=tab][aria-selected="true"]')?.id ?? null`) }),
    rows: () => evalJs(`JSON.stringify([...document.querySelectorAll('#opt-comparison tbody tr')].map((tr) => tr.textContent.replace(/\\s+/g, ' ').trim()))`),
  };
  return t;
}

export const phases = {};

// ---- A: editor from Original and from the copy, Discard, layout on desktop ------------------------------------------------------
phases.A = async (e) => {
  const { ctx, h, rec, src, MODEL, summarize, sha, near, fmtV } = e;
  const { evalJs } = ctx;
  const t = tools(e);
  await h.loadPage();
  await h.setView(1280, 720);
  await h.openFile(MODEL);
  const tl = await t.triangleLimit();
  rec('A0 load loria-gas.glb at 1280x720', 'pass', 'interaction', await h.shot('A0-original-1280'), `Whole file triangles ${await t.wholeTris()} (source ${src.tris}); default triangle limit ${tl}; errors stat ${await t.errors()}; ${await t.version()}`);

  // select a part, switch view mode, so Discard has something to restore
  await h.pickPart('caster_01');
  await evalJs(`document.querySelector('#view-modes [data-mode="wireframe"]').click()`);
  await sleep(800);
  const L0 = await h.layout();
  const U0 = await t.uiState();
  await t.openEditor();
  const L1 = await h.layout();
  const box = await evalJs(`window.__viewerDebug.modelBox()`);
  rec('A1 editor opens from the Original (Edit tab, no dock, geometry/position kept)', (await h.exists('#tab-edit')) && !L1.dock && near(box, src.bounds.min.concat(src.bounds.max), 0.01) && (await t.wholeTris()) === src.tris ? 'pass' : 'fail', 'interaction',
    await h.shot('A1-editor-from-original-1280'), `tab-edit ${await h.exists('#tab-edit')}, dock ${L1.dock}, box ${fmtV(box)} vs src ${fmtV(src.bounds.min.concat(src.bounds.max))}, whole-file tris ${await t.wholeTris()}, version "${await t.version()}", opt state ${await h.optState()}`);
  const controls = await evalJs(`({ ratio: document.getElementById('edit-ratio')?.value, anchorKeep: document.getElementById('pivot-anchor-keep')?.checked, anchorKeepAria: document.getElementById('pivot-anchor-keep')?.getAttribute('aria-checked'), moveX: document.getElementById('pivot-move-x')?.value, pending: document.getElementById('editor-pending')?.innerText })`);
  rec('A2 editor controls show the Shown_Source values (share 100 %, pivot Keep original, move 0)', controls.ratio === '100' && (controls.anchorKeep || controls.anchorKeepAria === 'true') && (controls.moveX === '0' || controls.moveX === '' || controls.moveX === undefined) ? 'pass' : 'fail', 'interaction', null, JSON.stringify(controls));
  rec('A3 desktop layout while editing: viewer size, page height, summary and strip unchanged (16.3, 16.4)',
    rectEq(L0.canvas, L1.canvas) && L0.docH === L1.docH && rectEq(L0.summary, L1.summary) && rectEq(L0.strip, L1.strip) ? 'pass' : 'fail', 'interaction (getBoundingClientRect)', null,
    `canvas ${JSON.stringify(L0.canvas)} -> ${JSON.stringify(L1.canvas)}; docH ${L0.docH} -> ${L1.docH}; summary ${JSON.stringify(L0.summary)} -> ${JSON.stringify(L1.summary)}; strip ${JSON.stringify(L0.strip)} -> ${JSON.stringify(L1.strip)}`);
  const vis = (r) => r && r[1] >= 0 && r[1] + r[3] <= L1.winH && r[3] > 0;
  const panelScroll = await evalJs(`(() => { const p = document.getElementById('panel-edit'); return p ? { sh: p.scrollHeight, ch: p.clientHeight, ov: getComputedStyle(p).overflowY } : null; })()`);
  const bodyScroll = await evalJs(`(() => { const b = document.querySelector('#edit-panel .editor-panel__body, #edit-panel > div'); return b ? { sh: b.scrollHeight, ch: b.clientHeight, ov: getComputedStyle(b).overflowY } : null; })()`);
  rec('A4 Apply and Discard visible at the bottom of the Edit panel (16.5)', vis(L1.apply) && vis(L1.discard) ? 'pass' : 'fail', 'interaction', null, `apply ${JSON.stringify(L1.apply)}, discard ${JSON.stringify(L1.discard)}, window ${L1.winH}; panel scroll ${JSON.stringify(panelScroll)}; body scroll ${JSON.stringify(bodyScroll)}; editPanel ${JSON.stringify(L1.editPanel)}`);
  const tabs = await evalJs(`[...document.querySelectorAll('#inspector [role=tab]')].map((b) => b.textContent.trim().replace(/\\s+/g, ' ') + ':' + b.getAttribute('aria-selected'))`);
  // arrow keys on tablist
  await evalJs(`document.getElementById('tab-edit').focus()`);
  await ctx.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  await ctx.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  await sleep(300);
  const afterLeft = await evalJs(`document.querySelector('#inspector [role=tab][aria-selected="true"]')?.id`);
  await ctx.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await ctx.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await sleep(300);
  const afterEnd = await evalJs(`document.querySelector('#inspector [role=tab][aria-selected="true"]')?.id`);
  rec('A5 Edit tab keyboard (ArrowLeft, End) and aria-selected', afterLeft === 'tab-textures' && afterEnd === 'tab-edit' ? 'pass' : 'fail', 'interaction (real key events)', null, `tabs ${JSON.stringify(tabs)}; ArrowLeft -> ${afterLeft}; End -> ${afterEnd}`);
  await t.discard();
  const L2 = await h.layout();
  const U2 = await t.uiState();
  rec('A6 Discard from Original: Edit tab removed, camera/selection/view mode restored, focus back on the opener (12.7, 16.6)',
    !(await h.exists('#tab-edit')) && U0.camera === U2.camera && U0.sel === U2.sel && U0.mode === U2.mode && U0.tab === U2.tab && (await t.focusId()) === 'opt-edit-detail' && L2.docH === L0.docH ? 'pass' : 'fail', 'interaction', await h.shot('A6-after-discard-1280'),
    `camera same ${U0.camera === U2.camera}; sel "${U0.sel}" -> "${U2.sel}"; mode ${U0.mode} -> ${U2.mode}; tab ${U0.tab} -> ${U2.tab}; focus ${await t.focusId()}; camera before ${U0.camera} after ${U2.camera}`);

  // ---- create the copy, then editor from the copy
  console.log('STEP create'); await t.createOrOptimize(); console.log('STEP created');
  const copyA = await h.download(); console.log('STEP downloaded');
  t.save('A-copyA.glb', copyA.bytes);
  const sA = summarize(copyA.bytes);
  const stripA = await h.stripNow(); console.log('STEP strip');
  rec('A7 Create optimized copy with default Budgets: verified copy shown, button reads "Optimize", viewer says copy', /Copy ready|Download started/.test(stripA.status) && stripA.label === 'Optimize' && /copy/i.test(stripA.shown) ? 'pass' : 'fail', 'interaction', await h.shot('A7-copy-created-1280'),
    `${JSON.stringify(stripA)}; download ${copyA.name} ${copyA.bytes.length} B, ${sA.tris} triangles (source ${src.tris}), ext ${JSON.stringify(sA.exts)}; whole-file triangles shown ${await t.wholeTris()}; ${await t.version()}`);
  rec('A8 17.9 sync: Findings whole-file triangles, strip rows and the download agree on the copy', (await t.wholeTris()) === sA.tris ? 'pass' : 'fail', 'interaction + parsed download', null, `inspector ${await t.wholeTris()} vs download ${sA.tris}; strip rows ${await t.rows()}`);
  const hashA = sha(copyA.bytes);
  const boxCopy = await evalJs(`window.__viewerDebug.modelBox()`);
  const U3 = await t.uiState();
  const L3 = await h.layout();
  await t.openEditor();
  const L4 = await h.layout();
  const boxEdit = await evalJs(`window.__viewerDebug.modelBox()`);
  rec('A9 editor opens from the copy: geometry/position of the copy kept, triangles = copy, opening does not reset the result (12.2, 12.3)',
    near(boxEdit, boxCopy, 0.005) && near(boxEdit, sA.bounds.min.concat(sA.bounds.max), 0.01) && (await t.wholeTris()) === sA.tris && (await h.optState()) === 'done' && !L4.dock ? 'pass' : 'fail', 'interaction', await h.shot('A9-editor-from-copy-1280'),
    `box in editor ${fmtV(boxEdit)} vs copy box ${fmtV(boxCopy)} vs download ${fmtV(sA.bounds.min.concat(sA.bounds.max))}; tris ${await t.wholeTris()} vs ${sA.tris}; optState ${await h.optState()}; version "${await t.version()}"; variant label "${(await h.text('#variant-label')).trim()}"`);
  rec('A10 layout from the copy: viewer/page/strip unchanged', rectEq(L3.canvas, L4.canvas) && L3.docH === L4.docH && rectEq(L3.strip, L4.strip) ? 'pass' : 'fail', 'interaction', null, `canvas ${JSON.stringify(L3.canvas)} -> ${JSON.stringify(L4.canvas)}; docH ${L3.docH}->${L4.docH}; strip ${JSON.stringify(L3.strip)} -> ${JSON.stringify(L4.strip)}`);
  await t.discard();
  const U4 = await t.uiState();
  const dl2 = await h.download();
  rec('A11 Discard from the copy: copy byte-identical (download hash), still shown, camera/selection/mode restored (12.6, 12.7, 17.10)',
    sha(dl2.bytes) === hashA && /copy/i.test((await h.text('#variant-label'))) && U3.camera === U4.camera && U3.sel === U4.sel && U3.mode === U4.mode ? 'pass' : 'fail', 'interaction + download hash', await h.shot('A11-after-discard-copy-1280'),
    `hash same ${sha(dl2.bytes) === hashA}; ${JSON.stringify({ U3: { ...U3, camera: U3.camera.slice(0, 40) }, U4: { ...U4, camera: U4.camera.slice(0, 40) } })}; camera same ${U3.camera === U4.camera}`);

  // ---- editor from the Original while a copy exists
  await h.click('#opt-variant-original');
  await sleep(1500);
  const stripO = await h.stripNow();
  const UO = await t.uiState();
  await t.openEditor();
  const boxO = await evalJs(`window.__viewerDebug.modelBox()`);
  rec('A12 editor opens from the Original while a copy exists: preview is the Original (not the copy), copy untouched', near(boxO, src.bounds.min.concat(src.bounds.max), 0.01) && (await t.wholeTris()) === src.tris ? 'pass' : 'fail', 'interaction', await h.shot('A12-editor-original-with-copy-1280'),
    `strip on Original ${JSON.stringify(stripO)}; tris ${await t.wholeTris()} (source ${src.tris}, copy ${sA.tris}); box ${fmtV(boxO)}`);
  await t.discard();
  const UO2 = await t.uiState();
  await h.click('#opt-variant-optimized');
  await sleep(1500);
  const dl3 = await h.download();
  rec('A13 after Discard on the Original the copy is unchanged (download hash) and the shown version is still the Original', sha(dl3.bytes) === hashA && UO.camera === UO2.camera && UO.sel === UO2.sel ? 'pass' : 'fail', 'interaction + download hash', null, `hash same ${sha(dl3.bytes) === hashA}; camera same ${UO.camera === UO2.camera}; sel ${UO.sel} -> ${UO2.sel}`);
};

phases.C0 = async (e) => {
  const { ctx, h, rec, MODEL } = e;
  const { evalJs } = ctx;
  await h.loadPage();
  await h.setView(1280, 720);
  await h.openFile(MODEL);
  await h.click('#opt-preview');
  const t0 = Date.now();
  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    try {
      const s = await evalJs(`window.__optimizeDebug.state() + ' | ' + (document.getElementById('opt-status')?.innerText ?? '').slice(0, 150) + ' | mem ' + Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6)`, 15000);
      console.log(Math.round((Date.now() - t0) / 1000), 's', s);
      if (/^(done|failed|error)/.test(s)) break;
    } catch (err) { console.log('POLL ERROR', err.message); break; }
  }
  rec('C0 create copy poll', 'pass', 'interaction', null, 'see log');
};

phases.C1 = async (e) => {
  const { ctx, h, rec, MODEL } = e;
  const { evalJs } = ctx;
  const t = tools(e);
  await h.loadPage();
  await h.setView(1280, 720);
  await h.openFile(MODEL);
  if (process.env.WITH_EDIT) { await t.openEditor(); await t.discard(); console.log('edit opened and discarded'); }
  if (process.env.WITH_WIRE) { await h.pickPart('caster_01'); await evalJs(`document.querySelector('#view-modes [data-mode="wireframe"]').click()`); await sleep(800); }
  await h.click('#opt-preview');
  const t0 = Date.now();
  for (let i = 0; i < 80; i++) {
    await sleep(3000);
    try {
      const s = await evalJs(`window.__optimizeDebug.state() + ' | ' + (document.getElementById('opt-status')?.innerText ?? '').slice(0, 120)`, 15000);
      console.log(Math.round((Date.now() - t0) / 1000), 's', s);
      if (/^(done|failed|error)/.test(s)) break;
    } catch (err) {
      console.log('POLL ERROR', err.message);
      try { await ctx.until(async () => false, 'surface startupFailure', 1500); } catch (x) { console.log('CAUSE', String(x.message).slice(0, 600)); }
      break;
    }
  }
  rec('C1 create copy poll', 'pass', 'interaction', null, 'see log');
};

/** Check a downloaded copy against the source and the expected UV edits, then reopen exactly those bytes in the app. */
export async function flowCheck(e, tag, dl, edits, expect, densityPart) {
  const { ctx, h, rec, src, summarize, near, fmtV, uvVsSource, IDENT, MODEL } = e;
  const t = tools(e);
  const path = t.save(`dl-${tag.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.glb`, dl.bytes);
  const out = summarize(dl.bytes);
  const per = {};
  let worstEdited = 0, worstOther = 0, unmatched = 0, tangentChanged = [];
  for (const p of out.prims) {
    const s = src.prims.find((q) => q.node === p.node && q.prim === p.prim);
    if (!s) { per[p.node] = 'missing in source'; continue; }
    const T = edits[p.node] ?? IDENT;
    const r = uvVsSource(p, s, T);
    per[p.node] = `${r.worst.toExponential(1)}${r.unmatched ? `/${r.unmatched}um` : ''}`;
    unmatched += r.unmatched;
    if (edits[p.node]) worstEdited = Math.max(worstEdited, r.worst); else worstOther = Math.max(worstOther, r.worst);
    if (p.tangentHash !== s.tangentHash) tangentChanged.push(p.node);
  }
  const editedNames = Object.keys(edits);
  const triOk = expect.exact !== undefined ? out.tris === expect.exact : out.tris <= expect.atMost;
  const editedTris = editedNames.map((n) => `${n} ${out.prims.find((p) => p.node === n)?.tris}/${src.prims.find((p) => p.node === n)?.tris}`).join(', ');
  const posOk = near(out.bounds.min.concat(out.bounds.max), src.bounds.min.concat(src.bounds.max), 0.01);
  rec(`${tag}: download has the expected mapping (edited parts = edit applied once to the source UVs, other parts unchanged), expected triangles, same position`,
    worstEdited < 1e-3 && worstOther < 1e-3 && unmatched === 0 && triOk && posOk ? 'pass' : 'fail', 'interaction (Apply + download) + parsed GLB bytes', null,
    `tris ${out.tris} (source ${src.tris}; expect ${JSON.stringify(expect)}); edited ${editedTris}; UV err edited ${worstEdited.toExponential(1)}, others ${worstOther.toExponential(1)}, unmatched vertices ${unmatched}; TANGENT hash changed on ${JSON.stringify(tangentChanged)}; bounds ${fmtV(out.bounds.min.concat(out.bounds.max))} vs ${fmtV(src.bounds.min.concat(src.bounds.max))}; per-part ${JSON.stringify(per)}`);
  rec(`${tag}: inspector whole-file triangles and the strip row match the download`, (await t.wholeTris()) === out.tris ? 'pass' : 'fail', 'interaction', null, `inspector ${await t.wholeTris()} vs download ${out.tris}; rows ${await t.rows()}`);
  let densBefore = null;
  if (densityPart) { await t.uvOpen(densityPart); densBefore = await t.density(); await t.discard(); }
  await h.openFile(path);
  const reTris = await t.wholeTris();
  const box = await ctx.evalJs(`window.__viewerDebug.modelBox()`);
  const errs = await t.errors();
  const shot = await h.shot(`reopen-${tag.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`);
  let densAfter = null;
  if (densityPart) { await t.uvOpen(densityPart); densAfter = await t.density(); await t.discard(); }
  rec(`${tag}: reopening the downloaded file shows the same triangles, bounds and UV density readout, with the source's validator error count`,
    reTris === out.tris && near(box, out.bounds.min.concat(out.bounds.max), 0.01) && errs <= 1 && (!densityPart || (densBefore.d === densAfter.d && densBefore.r === densAfter.r)) ? 'pass' : 'fail', 'interaction (chooseFile on the downloaded GLB)', shot,
    `tris ${reTris} vs ${out.tris}; box ${fmtV(box)}; errors ${errs} (source 1); density before ${JSON.stringify(densBefore)} after ${JSON.stringify(densAfter)}`);
  return out;
}

phases.B = async (e) => {
  const { ctx, h, rec, src, MODEL } = e;
  const t = tools(e);
  await h.loadPage();
  await h.setView(1280, 720);
  await h.openFile(MODEL);
  await t.setTriangleLimit(300000);
  console.log('limit now', await t.triangleLimit());
  const TA = { scaleU: 2, rotationDeg: 30, offsetU: 0.25, offsetV: 0.1 };
  // (a) UV edit from the Original, no simplification (limit above the model)
  {
    await t.uvOpen('star_base');
    rec('B(a) panel starts at identity with the Original shown', (await h.num('uv-scale-u')) === 1 && (await h.num('uv-rotation')) === 0 ? 'pass' : 'fail', 'interaction', null, `${(await t.density()).d}`);
    const typed = await t.uvType(TA);
    await t.apply();
    const stripNow = await h.stripNow();
    const dl = await h.download();
    rec('B(a) after Apply: verified copy shown, button reads "Optimize"', /copy/i.test(stripNow.shown) && stripNow.label === 'Optimize' && (await h.editPhase()) === 'off' ? 'pass' : 'fail', 'interaction', await h.shot('Ba-after-apply'), JSON.stringify(stripNow));
    await flowCheck(e, 'UV flow (a) Original -> UV edit -> Apply', dl, { star_base: typed }, { exact: src.tris }, 'star_base');
  }
  // (b) create an optimized copy first, then UV edit on one part, then Apply
  {
    await h.openFile(MODEL);
    await t.setTriangleLimit(300000);
    await t.createOrOptimize();
    const s1 = await h.stripNow();
    rec('B(b) Create optimized copy made a verified copy; button reads "Optimize"', s1.label === 'Optimize' ? 'pass' : 'fail', 'interaction', null, JSON.stringify(s1));
    await t.uvOpen('caster_01');
    const typed = await t.uvType({ scaleU: 0.5, rotationDeg: 0, offsetU: 0.1, offsetV: 0.2 });
    await t.apply();
    const dl = await h.download();
    await flowCheck(e, 'UV flow (b) copy -> UV edit -> Apply', dl, { caster_01: typed }, { exact: src.tris }, 'caster_01');
  }
  // (c) UV edit together with the automatic simplification set in Budgets (limit 100000 < 243556 triangles), one Apply
  {
    await h.openFile(MODEL);
    await t.setTriangleLimit(100000);
    await t.uvOpen('seat_shell');
    const typed = await t.uvType({ scaleU: 1.5, rotationDeg: 0, offsetU: 0, offsetV: 0.3 });
    await t.apply();
    const explain = (await h.text('#opt-explain')).replace(/\s+/g, ' ');
    const dl = await h.download();
    rec('B(c) "What was done" lists both the simplification and the UV change', /Simplified/.test(explain) && /UV mapping changed/.test(explain) ? 'pass' : 'fail', 'interaction', await h.shot('Bc-after-apply'), explain.slice(0, 400));
    await flowCheck(e, 'UV flow (c) UV edit + Budgets simplification, one Apply', dl, { seat_shell: typed }, { atMost: 100000 }, 'seat_shell');
  }
  // (d) UV edit in one run, then a simplification in a later "Optimize" run
  {
    await h.openFile(MODEL);
    await t.setTriangleLimit(300000);
    await t.uvOpen('star_base');
    const typed = await t.uvType({ scaleU: 2, rotationDeg: 0, offsetU: 0, offsetV: 0 });
    await t.apply();
    const first = await h.download();
    await flowCheck(e, 'UV flow (d) run 1 UV edit', first, { star_base: typed }, { exact: src.tris }, null);
    // reopen replaced the shown model: recreate state in the app (UV edit again, same values) is not the point; redo run 1 for run 2
    await h.openFile(MODEL);
    await t.setTriangleLimit(300000);
    await t.uvOpen('star_base');
    const typed2 = await t.uvType({ scaleU: 2, rotationDeg: 0, offsetU: 0, offsetV: 0 });
    await t.apply();
    await t.setTriangleLimit(100000);
    await t.createOrOptimize();
    const s2 = await h.stripNow();
    const dl = await h.download();
    rec('B(d) "Optimize" from the copy with limit 100000 ran', s2.label === 'Optimize' && /copy/i.test(s2.shown) ? 'pass' : 'fail', 'interaction', await h.shot('Bd-after-optimize'), JSON.stringify(s2));
    await flowCheck(e, 'UV flow (d) UV edit, then Optimize from the copy', dl, { star_base: typed2 }, { atMost: 100000 }, 'star_base');
  }
};
