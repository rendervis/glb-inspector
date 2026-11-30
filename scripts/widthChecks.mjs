// Real-browser width checks (Requirement 10.3, 10.4): the same flow at 390x844, 768x1024, 1024x768, 1280x720 and 1440x900.
// Called from verify-browser.mjs with the shared harness helpers. Narrow layout = 1024 px and narrower (tabs); wider = three columns.
const SIZES = [[390, 844], [768, 1024], [1024, 768], [1280, 720], [1440, 900]];
const NARROW_MAX = 1024;

export async function widthChecks(h) {
  const { send, evalJs, shot, until, sleep, check, BASE, click, waitLoaded } = h;
  const setSize = async (w, hgt) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile: false }); await sleep(500); };
  const phase = () => evalJs('window.__optimizeDebug.editPhase()');

  await send('Page.navigate', { url: `${BASE}/?debug=1` });
  await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs(`!!document.getElementById('app')`)), 'page load');
  await until(async () => (await evalJs(`document.getElementById('app').dataset.state`)) === 'idle', 'app boot (width checks)');
  await setSize(1280, 720);
  await click('[data-sample="side-table-dense.glb"]');
  await waitLoaded(60000);
  await until(async () => !(await evalJs(`document.getElementById('opt-edit-detail').disabled`)), 'Edit enabled (width checks)', 60000);
  // a selected part, so the selection label exists at every size (selecting from the tree keeps the tab, so the Viewer tab is shown again below)
  const picked = await evalJs(`(() => { const items = [...document.querySelectorAll('#object-tree [role=treeitem]')]; const i = items.findIndex((e) => (e.querySelector('.tree-label')?.textContent ?? '').includes('CarvedPanel')); if (i < 0) return false; items[i].click(); return true; })()`);
  check('Width checks: a part can be selected so the selection label is present at every size', picked === true);
  await sleep(500);

  // ---- in-page helpers (strings, evaluated in the app) ----
  const rectJs = `const R = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return null; return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    const hit = (a, b) => a.l < b.r - 1 && a.r > b.l + 1 && a.t < b.b - 1 && a.b > b.t + 1;
    const inWin = (r) => r.l >= -0.5 && r.t >= -0.5 && r.r <= innerWidth + 0.5 && r.b <= innerHeight + 0.5;
    const pairs = (items) => { const o = []; for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) if (items[i].r && items[j].r && hit(items[i].r, items[j].r)) o.push(items[i].n + ' x ' + items[j].n); return o; };
    const round = (r) => r && [r.l, r.t, r.r, r.b].map(Math.round);`;
  const overflowProbe = () => evalJs(`(() => { const de = document.documentElement; return { sw: de.scrollWidth, bw: document.body.scrollWidth, iw: innerWidth }; })()`);
  const headerProbe = () => evalJs(`(() => { ${rectJs}
    const items = [['Samples', '#samples-menu > summary'], ['Budgets', '#budgets-open'], ['Open GLB', '#open-btn'], ['Export', '#export-btn']].map(([n, s]) => ({ n, r: R(document.querySelector(s)) }));
    return { missing: items.filter((i) => !i.r).map((i) => i.n), outside: items.filter((i) => i.r && !inWin(i.r)).map((i) => i.n + ' ' + JSON.stringify(round(i.r))), overlaps: pairs(items), iw: innerWidth }; })()`);
  const panelsProbe = () => evalJs(`(() => { ${rectJs}
    const shown = ['panel-objects', 'viewer-pane', 'inspector'].filter((id) => R(document.getElementById(id)));
    const bar = R(document.querySelector('.mobile-tabs'));
    const tabs = [...document.querySelectorAll('.mobile-tabs [role=tab]')];
    return { shown, bar: bar ? { inWin: inWin(bar), rect: round(bar) } : null, tabs: tabs.length, selected: tabs.filter((t) => t.getAttribute('aria-selected') === 'true').length }; })()`);
  const canvasProbe = () => evalJs(`(() => { ${rectJs} const r = R(document.getElementById('viewer-canvas')); return r ? { w: Math.round(r.w), h: Math.round(r.h), rect: round(r) } : null; })()`);
  // viewport actions, axis gizmo, selection label, view modes, hint and readout: no overlap, all inside the canvas stage
  const overlayProbe = () => evalJs(`(() => { ${rectJs}
    const stage = R(document.getElementById('viewer-canvas'));
    const items = [['viewport-actions', '.viewport-actions'], ['axis-gizmo', '.axis-gizmo'], ['selection-label', '#selection-label'], ['view-modes', '#view-modes'], ['mode-hint', '#mode-hint'], ['dim-readout', '#dim-readout'], ['variant-label', '#variant-label']]
      .map(([n, s]) => ({ n, r: R(document.querySelector(s)) })).filter((i) => i.r);
    const outside = stage ? items.filter((i) => i.r.l < stage.l - 1 || i.r.t < stage.t - 1 || i.r.r > stage.r + 1 || i.r.b > stage.b + 1).map((i) => i.n + ' ' + JSON.stringify(round(i.r))) : ['no canvas'];
    return { present: items.map((i) => i.n), overlaps: pairs(items), outside, stage: round(stage) }; })()`);
  const reachProbe = (id) => evalJs(`(() => { ${rectJs} const e = document.getElementById(${JSON.stringify(id)}); if (!e) return { id: ${JSON.stringify(id)}, ok: false, why: 'missing' };
    e.scrollIntoView({ block: 'center' }); const r = R(e); const ok = !!r && inWin(r); const out = { id: ${JSON.stringify(id)}, ok, rect: round(r) }; window.scrollTo(0, 0); return out; })()`);
  // The editor is the Edit tab of the inspector: its controls scroll in #panel-edit and Apply/Discard stay in the sticky footer.
  const editTabProbe = () => evalJs(`(() => { ${rectJs}
    const ids = ['edit-ratio', 'edit-apply', 'edit-discard', 'tab-edit', 'panel-edit'];
    const o = {}; for (const id of ids) o[id] = R(document.getElementById(id));
    const missing = ids.filter((id) => !o[id]);
    const outside = ids.filter((id) => o[id] && !inWin(o[id])).map((id) => id + ' ' + JSON.stringify(round(o[id])));
    // Apply and Discard sit in a sticky footer, so in a short panel the controls scroll under it: the slider counts as usable when,
    // scrolled to the middle of #panel-edit, the point at its centre is the slider itself (not covered by the footer).
    const ov = pairs([{ n: 'apply', r: o['edit-apply'] }, { n: 'discard', r: o['edit-discard'] }]);
    const sl = document.getElementById('edit-ratio'), pe = document.getElementById('panel-edit');
    if (sl && pe) { const keep = pe.scrollTop; sl.scrollIntoView({ block: 'center' }); const r = sl.getBoundingClientRect(); const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (at !== sl) ov.push('slider covered by ' + (at && (at.id || at.className))); pe.scrollTop = keep; window.scrollTo(0, 0); }
    const d = o['panel-edit'];
    const sliderInPanel = !!d && !!o['edit-ratio'] && o['edit-ratio'].t >= d.t - 1 && o['edit-ratio'].b <= d.b + 1 && o['edit-ratio'].l >= d.l - 1 && o['edit-ratio'].r <= d.r + 1;
    const tabSelected = document.getElementById('tab-edit')?.getAttribute('aria-selected') === 'true' && document.getElementById('panel-edit')?.hidden === false;
    const p = document.getElementById('panel-edit'), f = document.querySelector('.editor-panel__footer');
    const footVis = () => { const r = f.getBoundingClientRect(), q = p.getBoundingClientRect(); return r.width > 0 && r.top >= q.top - 1 && r.bottom <= q.bottom + 1 && r.bottom <= innerHeight + 1; };
    let footerTop = false, footerEnd = false; if (p && f) { footerTop = footVis(); p.scrollTop = p.scrollHeight; footerEnd = footVis(); p.scrollTop = 0; }
    return { missing, outside, overlaps: ov, sliderInPanel, tabSelected, footerTop, footerEnd, scroll: [scrollX, scrollY], pageH: document.scrollingElement.scrollHeight, ih: innerHeight, mobileTab: document.getElementById('workspace').dataset.mobileTab }; })()`);
  const pageHeight = () => evalJs('document.scrollingElement.scrollHeight');
  const topsOf = () => evalJs(`JSON.stringify(['.topbar', '.summary', '.mobile-tabs', '#workspace', '.strip'].map((s) => { const e = document.querySelector(s); const r = e && e.getBoundingClientRect(); return r ? Math.round(r.top + scrollY) : null; }))`);
  const selectedMobile = () => evalJs(`document.getElementById('mtab-inspector').getAttribute('aria-selected') === 'true'`);
  for (const [w, hgt] of SIZES) {
    const tag = `${w}x${hgt}`;
    const narrow = w <= NARROW_MAX;
    await setSize(w, hgt);
    await evalJs('window.scrollTo(0, 0)');
    if (narrow) { await click('#mtab-viewer'); await sleep(300); }

    // ---- without the editor ----
    const ov = await overflowProbe();
    check(`Width ${tag}: no horizontal overflow of the page`, ov.sw <= ov.iw && ov.bw <= ov.iw, JSON.stringify(ov));
    const hd = await headerProbe();
    check(`Width ${tag}: Samples, Budgets, Open GLB and Export are inside the viewport and do not overlap each other`, hd.missing.length === 0 && hd.outside.length === 0 && hd.overlaps.length === 0, JSON.stringify(hd));
    const pn = await panelsProbe();
    if (narrow) check(`Width ${tag}: exactly one workspace panel is visible (the Viewer) and the tab bar with 3 tabs is visible, one selected`, pn.shown.length === 1 && pn.shown[0] === 'viewer-pane' && !!pn.bar && pn.bar.inWin && pn.tabs === 3 && pn.selected === 1, JSON.stringify(pn));
    else check(`Width ${tag}: three columns (objects, viewer, findings) are visible and the tab bar is hidden`, pn.shown.length === 3 && pn.bar === null, JSON.stringify(pn));
    const cv = await canvasProbe();
    if (narrow) check(`Width ${tag}: the viewer canvas is at least 300 px tall in the Viewer tab`, !!cv && cv.h >= 300 && cv.w >= Math.min(300, w - 40), JSON.stringify(cv));
    else check(`Width ${tag}: the viewer canvas is at least 480 px wide`, !!cv && cv.w >= 480 && cv.h >= 300, JSON.stringify(cv));
    const ovl = await overlayProbe();
    check(`Width ${tag}: viewport actions, axis gizmo, selection label and view modes do not overlap each other and stay inside the canvas`, ovl.present.includes('viewport-actions') && ovl.present.includes('axis-gizmo') && ovl.present.includes('selection-label') && ovl.overlaps.length === 0 && ovl.outside.length === 0, JSON.stringify(ovl));
    for (const id of ['opt-preview', 'opt-download']) {
      const rc = await reachProbe(id);
      check(`Width ${tag}: ${id === 'opt-preview' ? 'Create' : 'Download'} in the strip can be scrolled into view and is fully inside the window`, rc.ok === true, JSON.stringify(rc));
    }
    await evalJs('window.scrollTo(0, 0)');
    await sleep(200);
    await shot(`width-${tag}`);

    // ---- with the Edit tab open in Wireframe ----
    const closedCanvas = cv;
    // At <= 1024 px the editor opens the Findings tab, so the closed page height is measured on that tab.
    if (narrow) { await click('#mtab-inspector'); await sleep(250); }
    const closedPageH = await pageHeight(), closedTops = await topsOf();
    if (narrow) { await click('#mtab-viewer'); await sleep(250); }
    await click('#view-modes [data-mode="wireframe"]');
    await sleep(300);
    await evalJs('window.scrollTo(0, 0)');
    await click('#opt-edit-detail');
    await until(async () => (await phase()) === 'active', `edit mode active (${tag})`, 30000);
    await sleep(900);
    const dk = await editTabProbe();
    check(`Width ${tag}: with the editor open the Edit tab is selected and its slider, Apply and Discard are inside the window with no page scroll, and nothing overlaps`,
      dk.missing.length === 0 && dk.outside.length === 0 && dk.overlaps.length === 0 && dk.sliderInPanel && dk.tabSelected && dk.scroll[0] === 0 && dk.scroll[1] === 0, JSON.stringify(dk));
    check(`Width ${tag}: with the editor open Apply and Discard stay visible at the top and the end of the scrolled controls`, dk.footerTop && dk.footerEnd, JSON.stringify(dk));
    // Wide layout: the page height does not change. Tab layout (the page scrolls by design): the header, summary, tabs, workspace and strip do not move.
    if (narrow) { const tops = await topsOf(); check(`Width ${tag}: the header, summary, tabs, workspace and strip do not move when the editor opens`, tops === closedTops, `${closedTops} -> ${tops}`); }
    else check(`Width ${tag}: the page height is the same with the editor open and closed`, dk.pageH === closedPageH, `${closedPageH} -> ${dk.pageH}`);
    const pn2 = await panelsProbe();
    if (narrow) {
      check(`Width ${tag}: opening the editor selects Findings and the Edit tab, and shows that panel only (one panel)`, dk.mobileTab === 'inspector' && (await selectedMobile()) && pn2.shown.length === 1 && pn2.shown[0] === 'inspector', JSON.stringify({ dk: dk.mobileTab, pn2 }));
      await click('#mtab-viewer');
      await sleep(500);
      check(`Width ${tag}: the Viewer is one tab away and the editor session is kept`, (await phase()) === 'active' && (await evalJs("!!document.getElementById('tab-edit') && document.getElementById('workspace').dataset.mobileTab === 'viewer'")) === true, await phase());
    } else {
      check(`Width ${tag}: three columns stay visible with the editor open`, pn2.shown.length === 3 && pn2.bar === null, JSON.stringify(pn2));
    }
    const cv2 = await canvasProbe();
    check(`Width ${tag}: the canvas has the same size with the editor open and closed${narrow ? ' (Viewer tab)' : ''}`, !!cv2 && !!closedCanvas && cv2.w === closedCanvas.w && cv2.h === closedCanvas.h, JSON.stringify({ closed: closedCanvas, open: cv2 }));
    check(`Width ${tag}: with the editor open the canvas is still usable (${narrow ? 'at least 200 px tall' : 'at least 480 px wide'})`, !!cv2 && (narrow ? cv2.h >= 200 : cv2.w >= 480), JSON.stringify(cv2));
    const ovl2 = await overlayProbe();
    check(`Width ${tag}: with the editor open the visible viewport overlays do not overlap each other and stay inside the canvas`, ovl2.overlaps.length === 0 && ovl2.outside.length === 0, JSON.stringify(ovl2));
    // In the tab layout the Viewer tab is taller than the window at some sizes, so the buttons are reached by scrolling the page (as before the editor opened).
    const reach = narrow ? [await reachProbe('frame-model-btn'), await reachProbe('clear-selection-btn')]
      : await evalJs(`(() => { ${rectJs} return ['frame-model-btn', 'clear-selection-btn'].map((id) => { const r = R(document.getElementById(id)); return { id, ok: !!r && inWin(r) }; }); })()`);
    check(`Width ${tag}: with the editor open Frame model and Clear selection stay reachable`, reach.every((x) => x.ok), JSON.stringify(reach));
    await shot(`width-edit-${tag}`);
    if (narrow) { await click('#mtab-inspector'); await sleep(300); }    await click('#edit-discard');
    await until(async () => (await phase()) === 'off', `edit mode off (${tag})`, 20000);
    await sleep(300);
  }
  await setSize(1280, 720);
}
