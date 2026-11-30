// TEMPORARY (task 30.1): shared browser helpers.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, sha } from './_r2lib.mjs';
import { sleep } from './browserHarness.mjs';

export function helpers(ctx) {
  const { send, evalJs, until, chooseFile, BASE } = ctx;
  const attr = (n) => evalJs(`document.getElementById('app').dataset.${n}`);
  const waitAttr = (n, v, t = 120000) => until(async () => (await attr(n)) === v, `app ${n} = ${v}`, t);
  const h = {
    attr, waitAttr,
    loaded: async () => { await waitAttr('state', 'ready'); await waitAttr('analysis', 'done'); },
    text: (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`),
    exists: (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})`),
    click: (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)}).click()`),
    optState: () => evalJs(`window.__optimizeDebug.state()`),
    editPhase: () => evalJs(`window.__optimizeDebug.editPhase()`),
    waitOpt: (s, t = 300000) => until(async () => (await evalJs(`window.__optimizeDebug.state()`)) === s, `optimize state ${s}`, t),
    waitEdit: (s, t = 300000) => until(async () => (await evalJs(`window.__optimizeDebug.editPhase()`)) === s, `edit phase ${s}`, t),
    setView: (w, hh, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width: w, height: hh, deviceScaleFactor: 1, mobile }),
    setField: (id, v) => evalJs(`(() => { const i = document.getElementById(${JSON.stringify(id)}); i.value = ${JSON.stringify(String(v))}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`),
    num: async (id) => Number(await evalJs(`document.getElementById(${JSON.stringify(id)}).value`)),
    loadPage: async () => {
      const navigate = async () => {
        await send('Page.navigate', { url: `${BASE}/?debug=1` });
        await until(async () => (await evalJs('document.readyState')) === 'complete' && (await evalJs(`!!window.__optimizeDebug && !!window.__viewerDebug`)), 'page ready');
      };
      await navigate();
      await evalJs(`localStorage.clear()`);
      await navigate();
      await evalJs(`(() => {
        window.__blobs = new Map(); window.__revoked = []; window.__downloads = [];
        const create = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { const u = create(b); window.__blobs.set(u, b); return u; };
        const revoke = URL.revokeObjectURL.bind(URL); URL.revokeObjectURL = (u) => { window.__revoked.push(u); revoke(u); };
        const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push({ name: this.download, href: this.href }); return; } return click.call(this); };
        return true; })()`);
    },
    shot: async (name) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png' }, 120000);
      const bytes = Buffer.from(data, 'base64');
      writeFileSync(join(OUT, `${name}.png`), bytes);
      return name + '.png';
    },
    download: async () => {
      const n0 = await evalJs('window.__downloads.length');
      await evalJs(`document.getElementById('opt-download').click()`);
      await until(async () => (await evalJs('window.__downloads.length')) > n0, 'download started', 30000);
      const meta = await evalJs(`(async () => { const d = window.__downloads.at(-1); window.__lastBytes = new Uint8Array(await window.__blobs.get(d.href).arrayBuffer()); return { name: d.name, size: window.__lastBytes.length }; })()`, 120000);
      const out = new Uint8Array(meta.size);
      const CH = 3 * 262144; // multiple of 3 so each slice encodes without padding
      for (let o = 0; o < meta.size; o += CH) {
        const b64 = await evalJs(`(() => { const b = window.__lastBytes.subarray(${o}, ${o + CH}); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`, 60000);
        out.set(Buffer.from(b64, 'base64'), o);
      }
      await evalJs(`window.__lastBytes = null`);
      return { name: meta.name, bytes: out };
    },
    openFile: async (path) => { await chooseFile(path); await sleep(500); await h.loaded(); await sleep(1500); },
    tree: () => evalJs(`[...document.querySelectorAll('#object-tree [role=treeitem]')].map((e, i) => i + ':' + (e.querySelector('.tree-label')?.textContent ?? e.textContent).trim().slice(0, 40))`),
    pickPart: async (sub) => {
      const i = await evalJs(`(() => { const L = [...document.querySelectorAll('#object-tree [role=treeitem]')].map((e) => (e.querySelector('.tree-label')?.textContent ?? '').trim()); const x = L.indexOf(${JSON.stringify(sub)}); return x >= 0 ? x : L.findIndex((s) => s.includes(${JSON.stringify(sub)})); })()`);
      if (i < 0) return false;
      await evalJs(`document.querySelectorAll('#object-tree [role=treeitem]')[${i}].click()`);
      await sleep(500);
      return true;
    },
    layout: () => evalJs(`(() => { const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
      return { canvas: r('#viewer-canvas'), pane: r('#viewer-pane'), strip: r('#optimize-strip'), summary: r('#summary'), workspace: r('#workspace'), inspector: r('#inspector'), editPanel: r('#edit-panel'), apply: r('#edit-apply'), discard: r('#edit-discard'), tabpanel: r('#panel-edit'),
        docH: document.documentElement.scrollHeight, bodyH: document.body.scrollHeight, winH: innerHeight, scrollY: Math.round(scrollY), dock: !!document.getElementById('editor-dock') }; })()`),
    sha,
    stripNow: async () => ({ label: ((await h.text('#opt-preview')) || '').trim(), note: await evalJs(`document.getElementById('opt-replace-note')?.textContent ?? null`), shown: (await h.text('#variant-label')).trim(), status: (await h.text('#opt-status')).trim() }),
  };
  return h;
}
export { sleep };
