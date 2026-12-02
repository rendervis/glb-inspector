// Infrastructure for the real-browser verification: app server, canary server, headless Chrome/Edge driven over the
// DevTools protocol (no extra packages), CDP requests with timeouts, guaranteed cleanup, and error classification.
// Exit codes (used by verify-browser.mjs): 0 all checks passed | 1 a check failed | 2 environment/startup problem | 3 timed out.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodePng } from './pngTools.mjs';

export class Abort extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runHarness({ mode, noCsp, root, globalTimeoutMs = 5 * 60 * 1000, body }) {
  const APP_PORT = mode === 'dev' ? 5174 : 4174;
  const CANARY_PORT = 4999;
  const DEBUG_PORT = 9333;
  const BASE = `http://127.0.0.1:${APP_PORT}`;
  const shots = join(root, 'verify-output');
  mkdirSync(shots, { recursive: true });

  const results = [];
  let skipped = 0;
  const check = (name, pass, detail = '') => { results.push({ name, pass }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`); };
  const skip = (name, why) => { skipped++; console.log(`SKIP  ${name}  -> ${why}`); };

  const cleanups = [];
  let cleanedUp = false;
  const onCleanup = (fn) => cleanups.push(fn);
  const cleanupAll = () => { if (cleanedUp) return; cleanedUp = true; for (const fn of cleanups.reverse()) { try { fn(); } catch { /* best effort */ } } };
  const killTree = (child) => {
    if (!child || !child.pid || child.exitCode !== null) return;
    try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else child.kill('SIGKILL'); } catch { /* gone */ }
  };
  const finish = (code, message) => {
    console.log(`\nRESULT: ${message}`);
    cleanupAll();
    setTimeout(() => process.exit(code), 400);
  };
  process.on('exit', cleanupAll);
  process.on('SIGINT', () => finish(2, 'ABORTED (interrupted)'));
  process.on('uncaughtException', (error) => { console.error(error); finish(2, `ABORTED (uncaught exception: ${error.message})`); });
  process.on('unhandledRejection', (error) => { console.error(error); finish(2, `ABORTED (unhandled rejection: ${error?.message ?? error})`); });
  const watchdog = setTimeout(() => finish(3, `TIMED OUT after ${globalTimeoutMs / 1000}s (${results.filter((r) => r.pass).length}/${results.length} checks passed so far)`), globalTimeoutMs);

  let startupFailure = null;
  let pageCrashed = false;
  let detachedReason = null;
  async function until(fn, label, timeout = 20000) {
    const start = Date.now();
    for (;;) {
      if (startupFailure) throw new Abort(startupFailure, 2);
      try { const v = await fn(); if (v) return v; } catch { /* retry */ }
      if (Date.now() - start > timeout) throw new Error(`Timed out after ${timeout} ms waiting for: ${label}`);
      await sleep(60);
    }
  }
  function spawnWatched(name, command, args, options) {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let tail = '';
    const collect = (d) => { tail = (tail + d).slice(-1500); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', (e) => { startupFailure ??= `${name} failed to start: ${e.message}`; });
    child.once('exit', (code) => { if (!cleanedUp) startupFailure ??= `${name} exited unexpectedly (code ${code}). Last output: ${tail.trim() || '(none)'}`; });
    onCleanup(() => killTree(child));
    return child;
  }

  try {
    const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => p && existsSync(p));
    if (!chromePath) throw new Abort('No Chrome/Edge found. Set CHROME_PATH to the browser executable.', 2);
    if (mode === 'preview' && !existsSync(join(root, 'dist', 'index.html'))) throw new Abort('dist/ not found. Run `npm run build` first.', 2);

    const work = mkdtempSync(join(tmpdir(), 'glb-verify-'));
    onCleanup(() => rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));

    const canaryHits = [];
    const canary = http.createServer((req, res) => { canaryHits.push(`${req.method} ${req.url}`); res.writeHead(200); res.end('canary'); });
    await new Promise((ok, fail) => { canary.once('error', (e) => fail(new Abort(`Canary server could not listen on ${CANARY_PORT}: ${e.message}`, 2))); canary.listen(CANARY_PORT, '127.0.0.1', ok); });
    onCleanup(() => { canary.closeAllConnections?.(); canary.close(); });

    spawnWatched('Vite', process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), ...(mode === 'dev' ? [] : ['preview']), '--port', String(APP_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: root });
    await until(async () => (await fetch(BASE)).ok, `app server on ${BASE}`, 30000);

    spawnWatched('Browser', chromePath, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${join(work, 'profile')}`, '--no-first-run',
      '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,800', 'about:blank'], {});
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()).find((t) => t.type === 'page'), 'browser DevTools endpoint', 30000);

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    onCleanup(() => ws.close());
    await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Abort('Could not open the DevTools WebSocket.', 2)); });
    let nextId = 1;
    const pending = new Map();
    const listeners = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timer); m.error ? p.rej(new Error(`${p.method}: ${m.error.message}`)) : p.res(m.result); }
      else {
        // A renderer crash arrives as an event on the page session; remember it so the failure says what happened.
        if (m.method === 'Inspector.targetCrashed') pageCrashed = true;
        if (m.method === 'Inspector.detached') detachedReason = m.params?.reason ?? 'unknown';
        listeners.forEach((l) => l(m));
      }
    };
    ws.onclose = () => { for (const [, p] of pending) { clearTimeout(p.timer); p.rej(new Error(`DevTools connection closed during ${p.method}`)); } pending.clear(); };
    const send = (method, params = {}, timeoutMs = 20000) => new Promise((ok, fail) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); fail(new Error(`CDP request timed out after ${timeoutMs} ms: ${method}`)); }, timeoutMs);
      pending.set(id, { res: ok, rej: fail, timer, method });
      ws.send(JSON.stringify({ id, method, params }));
    });

    // ---- error classification ----
    const requests = [];
    const unexpected = [];
    const expectedCounts = new Map();
    let expectation = null; // { patterns: RegExp[], key: string }
    const CSP_TEXT = /Content Security Policy|Refused to (connect|load|frame)|violates the following/i;
    const record = (kind, text) => {
      if (expectation && expectation.patterns.some((p) => p.test(text))) { expectedCounts.set(expectation.key, (expectedCounts.get(expectation.key) ?? 0) + 1); return; }
      if (CSP_TEXT.test(text)) unexpected.push(`unexpected CSP violation (${kind}): ${text}`);
      else if (!/favicon/i.test(text)) unexpected.push(`${kind}: ${text}`);
    };
    listeners.push((m) => {
      if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
      if (m.method === 'Network.loadingFailed' && m.params.blockedReason === 'csp') record('network', `Content Security Policy blocked a request (${m.params.requestId})`);
      if (m.method === 'Runtime.exceptionThrown') record('exception', m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') record('console.error', m.params.args.map((a) => a.value ?? a.description).join(' '));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') record('log', `${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    });
    /** Errors matching `patterns` during `fn` are intentional (counted under `key`), not application failures. */
    const expecting = async (key, patterns, fn) => {
      expectation = { key, patterns };
      try { return await fn(); } finally { await sleep(600); expectation = null; }
    };

    // A confirm() the app asks (e.g. before replacing a copy with hand edits) blocks every evaluation until answered: accept it and log it.
    listeners.push((m) => { if (m.method === 'Page.javascriptDialogOpening') { console.log(`DIALOG  ${m.params.type}: ${String(m.params.message).replace(/\s+/g, ' ').slice(0, 200)}`); void send('Page.handleJavaScriptDialog', { accept: true }); } });
    for (const d of ['Page', 'Runtime', 'Network', 'DOM', 'Log', 'Inspector']) await send(`${d}.enable`);
    if (noCsp) await send('Page.setBypassCSP', { enabled: true });
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

    const evalJs = async (expression, timeoutMs = 20000) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
      if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`);
      return r.result.value;
    };
    const shot = async (name) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png' }, 30000);
      const bytes = Buffer.from(data, 'base64');
      writeFileSync(join(shots, `${mode}${noCsp ? '-nocsp' : ''}-${name}.png`), bytes);
      return decodePng(bytes);
    };
    const chooseFile = async (path) => {
      const { root: doc } = await send('DOM.getDocument', { depth: 1 });
      const { nodeId } = await send('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file-input' });
      await send('DOM.setFileInputFiles', { files: [path], nodeId });
    };

    const ctx = {
      mode, noCsp, root, work, BASE, shots, send, evalJs, shot, chooseFile, until, sleep, check, skip, expecting, canaryHits, requests, unexpected, expectedCounts, listeners,
      isUnexpectedClean: () => unexpected.length === 0,
    };
    console.log(`\nMode: ${mode}${noCsp ? ' (CSP bypassed)' : ''}  Browser: ${await evalJs('navigator.userAgent')}\n`);
    await body(ctx);
  } catch (error) {
    const code = error instanceof Abort ? error.code : 1;
    // A closed DevTools connection is only a symptom: say whether the tab crashed or a child process exited, and why.
    if (!(error instanceof Abort)) await sleep(500);
    const cause = [pageCrashed ? 'The page (renderer) crashed (Inspector.targetCrashed).' : '', detachedReason ? `DevTools detached: ${detachedReason}.` : '', startupFailure ?? ''].filter(Boolean).join(' ');
    check('Verification run completed', false, (error instanceof Abort ? error.message : (error.stack ?? String(error))) + (cause && !(error instanceof Abort) ? `\nCause: ${cause}` : ''));
    clearTimeout(watchdog);
    const failed = results.filter((r) => !r.pass).length;
    return finish(code, code === 2 ? `ABORTED (${error.message})` : `FAILED (${failed} of ${results.length} checks failed; run stopped early)`);
  }
  clearTimeout(watchdog);
  const failed = results.filter((r) => !r.pass).length;
  finish(failed ? 1 : 0, failed ? `FAILED (${failed} of ${results.length} checks failed${skipped ? `, ${skipped} skipped` : ''})` : `PASSED (${results.length}/${results.length} checks${skipped ? `, ${skipped} skipped` : ''})`);
}

// ---- pixel helpers -------------------------------------------------------------------------------------------------------
/** Fraction of pixels inside `area` whose colour differs by more than `tolerance` in any channel. */
export function diffFraction(a, b, area, tolerance = 12) {
  let changed = 0, total = 0;
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      const i = (y * a.width + x) * 4;
      total++;
      if (Math.abs(a.rgba[i] - b.rgba[i]) > tolerance || Math.abs(a.rgba[i + 1] - b.rgba[i + 1]) > tolerance || Math.abs(a.rgba[i + 2] - b.rgba[i + 2]) > tolerance) changed++;
    }
  }
  return changed / total;
}

export function countPixels(image, area, predicate) {
  let n = 0;
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      const i = (y * image.width + x) * 4;
      if (predicate(image.rgba[i], image.rgba[i + 1], image.rgba[i + 2])) n++;
    }
  }
  return n;
}