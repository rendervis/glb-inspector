// GLB Inspector entry point: wires the DOM to the load controller, the analysis session, the viewer and the panels.
// Kiro-generated specs live in .kiro/specs/glb-inspector/; the implementation was written afterwards (see README).
import './style.css';
import { AnalysisSession } from './analysisSession';
import { nodeTarget } from './analysis/targets';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import { startWorkerAnalysis } from './analysis/workerRunner';
import type { Target } from './analysis/types';
import { resolveAnalysisDeadlineMs } from './safety/deadline';
import { formatViolation } from './safety/violation';
import { RELOAD_MESSAGE } from './parserSlot';
import { scanLine } from './ui/headerScan';
import { sampleSource } from './safety/sampleSource';
import { InspectorController, type FileSource, type InspectorState } from './controller';
import { createGltfParser } from './gltfParse';
import { formatBytes } from './sizeCheck';
import { buildInspection } from './inspection';
import { bindModelDisplay } from './modelBinding';
import { buildReport, reportFileName, reportHtmlFileName, serializeReport } from './report';
import { reportHtml } from './reportHtml';
import { carriesOver, locateTarget } from './locate';
import { LocalStorageSettingsRepository } from './localStorageSettings';
import { DEFAULT_BUDGETS, createSettings, type BudgetKey, type Budgets } from './settings';
import { currentDestination, setDestination, subscribeDestination } from './destinationState';
import { buildInspectorContext, destinationForInspection } from './inspectionContext';
import { setupBudgetsDialog } from './ui/budgetsDialog';
import { byId, clear, el } from './ui/dom';
import { wireMenus } from './ui/menus';
import { createMobileTabs } from './ui/mobileTabs';
import { Hierarchy } from './ui/hierarchy';
import { InspectorView, OBJECT_NOT_IN_VERSION } from './ui/inspectorView';
import { SelectionStore, selectedNode } from './ui/selection';
import { createAppStore } from './appStore';
import { watchBuild } from './buildVersion';
import { targetKey } from './analysis/targets';
import { renderSummary } from './ui/summaryView';
import { BLOCKED_EXPLANATION } from './blockedExplanation';
import { setupOptimize } from './optimizeWiring';
import { workerDecompressRunner } from './decompress/runner';
import { Viewer } from './viewer';
import { VIEW_MODES, type ViewMode } from './viewport/diagnosticViews';
import type { DimensionMode } from './viewport/dimensions';

const app = byId('app');
const pane = byId('viewer-pane');
const overlay = byId('viewer-overlay');
const dropHint = byId('drop-hint');
const fileInput = byId<HTMLInputElement>('file-input');
// The trigger is the <summary> of a menu. It has no native `disabled`, so it gets one that mirrors aria-disabled.
const exportButton = byId('export-btn') as HTMLElement & { disabled: boolean };
Object.defineProperty(exportButton, 'disabled', {
  get: () => exportButton.getAttribute('aria-disabled') === 'true',
  set: (value: boolean) => {
    exportButton.setAttribute('aria-disabled', String(value));
    if (value) byId<HTMLDetailsElement>('export-menu').open = false;
  },
});
exportButton.addEventListener('click', (event) => { if (exportButton.disabled) event.preventDefault(); });
const toast = byId('toast');
const workspace = byId('workspace');
const frameModelButton = byId<HTMLButtonElement>('frame-model-btn');
const frameSelectionButton = byId<HTMLButtonElement>('frame-selection-btn');
const clearSelectionButton = byId<HTMLButtonElement>('clear-selection-btn');
const boundsToggle = byId<HTMLInputElement>('bounds-toggle');
const selectionLabel = byId('selection-label');
const modeHint = byId('mode-hint');

const settings = createSettings(new LocalStorageSettingsRepository());
let budgets: Budgets = { ...DEFAULT_BUDGETS };
let optimize: ReturnType<typeof setupOptimize> | null = null;
/** The one source of truth for the shell (selection, view mode, revision of the external sources); see appStore.ts. */
const appStore = createAppStore();
const selection = new SelectionStore(appStore);
const controller = new InspectorController(createGltfParser(), { decompress: workerDecompressRunner });
const session = new AnalysisSession(startWorkerAnalysis, { deadlineMs: resolveAnalysisDeadlineMs(location.search) });
// Order matters: the session reacts to a new file first, so the UI never pairs a new file with the previous file's analysis.
session.bind(controller);
let viewer: Viewer | null = null;
let unbindDisplay: (() => void) | null = null;
const contextLostBox = byId('context-lost');
/** Create (or recreate after a lost WebGL context) the 3D view. The loaded model is shown again from the controller. */
function createViewer(): void {
  unbindDisplay?.();
  unbindDisplay = null;
  viewer?.dispose();
  contextLostBox.hidden = true;
  viewer = Viewer.tryCreate(byId('viewer-canvas'), byId('bounds-labels'), {
    onContextLost: () => {
      byId('context-lost-text').textContent = 'The 3D view lost its graphics context. Findings, the object list and the report still work. It may come back by itself; if not, recreate it.';
      contextLostBox.hidden = false;
      optimize?.render(); // the strip must not claim a preview while nothing is drawn
      refresh();
    },
    onContextRestored: () => { contextLostBox.hidden = true; optimize?.render(); refresh(); },
    readout: byId('dim-readout'),
    reserved: [byId('view-modes'), byId('mode-hint'), document.querySelector<HTMLElement>('.viewport-actions'), byId('selection-label'), byId('variant-label'), byId('dim-readout'), contextLostBox],
  });
  if (viewer) unbindDisplay = bindModelDisplay(controller, viewer, { replay: true });
  optimize?.render();
}
createViewer()
// Read-only hook for the browser checks; present only in development or with ?debug=1.
if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
  (window as unknown as { __viewerDebug: unknown }).__viewerDebug = { camera: () => viewer?.debugCamera() ?? null, modelCount: () => viewer?.debugModelCount() ?? 0,
    lastRefreshMs: () => lastRefreshMs, originMarker: () => viewer?.debugOriginMarker() ?? false, modelBox: () => viewer?.debugModelBox() ?? null,
    /** Rendered triangles of the file that was opened (from the analysis), or null while unknown or incomplete. */
    openedTriangles: () => { const a = session.getState(); const t = a.status === 'done' ? a.measurements.metrics?.triangles : null; return t && t.complete ? t.rendered : null; } };
}

/** Duration of the last refresh(); read by the debug hook to check that a version switch updates the inspector quickly. */
let lastRefreshMs = 0;
const EXPORT_TITLE = exportButton.title;
let hierarchySource: ReturnType<typeof currentSource> = null;
const hierarchy = new Hierarchy(byId('object-tree'), byId('objects-count'), (node) => {
  const source = currentSource();
  if (source) select(nodeTarget(source, node), false);
});
const inspector = new InspectorView(byId('inspector'), { onSelect: (target, frame) => select(target, frame), onCancelAnalysis: () => session.cancel(), onRetryAnalysis: () => session.retry(),
  onRevealResize: () => optimize?.revealResize(),
  onInspectNormals: (target) => { if (select(target, true)) setMode('normals'); },
});

// ---- derived state -------------------------------------------------------------------------------------------------------
/** The model the tabs describe: the Original / Optimized choice decides, not whether a 3D view is drawing. */
function shownContext() {
  return buildInspectorContext({ state: controller.getState(), analysis: session.getState(), variant: controller.getVariant(), optimized: controller.getOptimized(), copy: optimize?.currentCopy() ?? null, preview: optimize?.previewForInspector() ?? null, sourceOf: sourceModelFor });
}
function currentSource() {
  return shownContext().source;
}
function currentInspection() {
  const c = shownContext();
  const destination = destinationForInspection(currentDestination());
  return buildInspection({ state: c.state, analysis: c.analysis, budgets, source: c.source, ...(destination ? { destination } : {}) });
}
const previewAvailable = () => controller.getState().status === 'ready' && viewer !== null;

// ---- rendering -------------------------------------------------------------------------------------------------------------
function toastMessage(text: string): void {
  toast.textContent = text;
  window.setTimeout(() => { if (toast.textContent === text) toast.textContent = ''; }, 3500);
}

function renderOverlay(state: InspectorState): void {
  clear(overlay);
  overlay.hidden = false;
  const add = (title: string, body?: string, details?: string[], actions?: HTMLElement[]) => {
    overlay.append(el('h2', { class: 'overlay__title' }, title));
    if (body) overlay.append(el('p', {}, body));
    if (details?.length) overlay.append(el('ul', { class: 'overlay__list' }, ...details.map((d) => el('li', {}, d))));
    if (actions?.length) overlay.append(el('div', { class: 'overlay__actions' }, ...actions));
  };
  const openButton = () => { const b = el('button', { type: 'button', class: 'btn btn--primary' }, 'Open GLB'); b.addEventListener('click', () => fileInput.click()); return b; };
  switch (state.status) {
    case 'idle': {
      const sample = el('button', { type: 'button', class: 'btn btn--dark' }, 'Try the lounge chair sample');
      sample.addEventListener('click', () => openSample('lounge-chair.glb'));
      add('Drop a furniture GLB here', 'Inspect furniture models. Reduce file size. Preserve configurable parts. Everything is read, analysed and optimized in this browser; nothing is uploaded.', undefined, [openButton(), sample]);
      break;
    }
    case 'loading': add('Reading\u2026', state.fileName); break;
    case 'invalid': add('Not a valid GLB file', state.fileName, state.errors, [openButton()]); break;
    case 'blocked': add('Preview unavailable: external references', BLOCKED_EXPLANATION, state.references.map((r) => `${r.kind}[${r.index}] ${r.uri}`)); break;
    case 'rejected':
      add('Preview refused by a safety limit', `Nothing was decoded or uploaded for \u201c${state.fileName}\u201d. These limits protect your browser and are separate from the Budgets, so they cannot be changed there.`, state.violations.map(formatViolation), [openButton()]);
      break;
    case 'error': {
      const reload = state.message.includes(RELOAD_MESSAGE) ? [(() => { const b = el('button', { type: 'button', class: 'btn btn--primary' }, 'Reload page'); b.addEventListener('click', () => location.reload()); return b; })()] : undefined;
      add('The model could not be shown', state.message, undefined, reload);
      break;
    }
    case 'ready':
      if (viewer) overlay.hidden = true;
      else add('3D preview unavailable', 'WebGL could not be started in this browser. The checks still ran.');
      break;
  }
}

function renderModeButtons(): void {
  const group = byId('view-modes');
  for (const mode of VIEW_MODES) {
    const button = el('button', { type: 'button', class: 'view-mode', role: 'radio', 'aria-checked': mode.id === 'material' ? 'true' : 'false', 'data-mode': mode.id, tabindex: mode.id === 'material' ? 0 : -1, disabled: true }, mode.label);
    button.addEventListener('click', () => setMode(mode.id));
    group.append(button);
  }
  // Pivot sits with the view modes: it opens the editor (if needed) on the Pivot tool; any view mode leaves it again.
  // Pivot behaves like the other view modes: it is selected in the bar, shows its view (the axes at the pivot, the file origin) and,
  // when the editor is open, its section in the editor. It never opens the editor by itself.
  const pivot = el('button', { type: 'button', class: 'view-mode', id: 'view-pivot', role: 'radio', 'aria-checked': 'false', tabindex: -1, disabled: true }, 'Pivot');
  pivot.addEventListener('click', () => {
    pivotMode = true;
    for (const b of group.querySelectorAll<HTMLButtonElement>('.view-mode')) { const on = b === pivot; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }
    modeHint.textContent = PIVOT_HINT;
    optimize?.pivotTool();
    optimize?.render(); // the strip's entry now reads "Adjust pivot"
    refresh();
  });
  group.append(pivot);
  group.addEventListener('keydown', (event) => {
    const index = VIEW_MODES.findIndex((m) => m.id === viewer?.viewMode);
    const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : null;
    if (next === null) return;
    event.preventDefault();
    setMode(VIEW_MODES[(next + VIEW_MODES.length) % VIEW_MODES.length]!.id, true);
  });
}

/** The Pivot entry of the view-mode bar is selected (a view, like the others; see renderModeButtons). */
let pivotMode = false;
const PIVOT_HINT = 'The axes mark the pivot: the file origin, the point AR puts on the floor or wall. Open Edit to change it.';
function setMode(mode: ViewMode, focus = false): void {
  if (!viewer || !previewAvailable()) return;
  if (pivotMode) { pivotMode = false; if (!document.querySelector('#panel-edit')) viewer.setOriginMarker(false); optimize?.render(); }
  viewer.setViewMode(mode);
  appStore.getState().setViewMode(mode);
  for (const button of byId('view-modes').querySelectorAll<HTMLButtonElement>('.view-mode')) {
    const active = button.dataset.mode === mode;
    button.setAttribute('aria-checked', String(active));
    button.tabIndex = active ? 0 : -1;
    if (active && focus) button.focus();
  }
  modeHint.textContent = mode === 'material' ? '' : VIEW_MODES.find((m) => m.id === mode)!.hint;
  optimize?.setViewMode(mode);
}

function renderControls(): void {
  const ready = previewAvailable();
  for (const button of byId('view-modes').querySelectorAll<HTMLButtonElement>('.view-mode')) button.disabled = !ready;
  const pivotButton = document.getElementById('view-pivot') as HTMLButtonElement | null;
  if (pivotButton) {
    pivotButton.disabled = !ready;
    // the editor's Pivot section can also be opened from the strip's floor hint: the bar then shows Pivot as the selected view
    if (!pivotMode && document.querySelector('#panel-edit #pivot-details')) { pivotMode = true; for (const b of byId('view-modes').querySelectorAll<HTMLButtonElement>('.view-mode')) { const on = b === pivotButton; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; } modeHint.textContent = PIVOT_HINT; }
    // without the editor the Pivot view is the axes at the origin; inside the editor its Pivot section shows them
    if (pivotMode && ready && !document.querySelector('#panel-edit')) viewer?.setOriginMarker(true);
  }
  frameModelButton.disabled = !ready;
  const hasSelection = selection.get() !== null;
  frameSelectionButton.disabled = !ready || !viewer?.hasHighlight;
  clearSelectionButton.disabled = !hasSelection;
  const analysis = session.getState();
  boundsToggle.disabled = !(ready && analysis.status === 'done' && analysis.measurements.metrics?.bounds);
  const target = selection.get();
  selectionLabel.hidden = !target;
  selectionLabel.textContent = target ? `Selected: ${target.label}${locateNote ? `. ${locateNote}` : ''}` : '';
}

/** Every change the screen depends on goes through the store; the store's one subscriber (sync) derives the screen. */
function refresh(): void {
  appStore.getState().touch();
}

let syncing = false;
let again = false;
let highlightKey: { key: string | null; index: unknown } = { key: null, index: null };
/**
 * The single derivation of the screen from the store and the sources it points at. Idempotent: it can run after any change, in any
 * order, and always draws the same result for the same state, so no view can keep a stale selection or a stale shown version.
 */
function sync(): void {
  if (syncing) { again = true; return; }
  syncing = true;
  try {
    do { again = false; syncOnce(); } while (again);
  } finally { syncing = false; }
}
function syncOnce(): void {
  const s = appStore.getState();
  const context = shownContext();
  // 1. The selection follows the version on screen: same node (index and name) is kept, anything else is dropped with the reason.
  if (s.selection && s.selection.source !== context.source) {
    if (carriesOver(s.selection.target, s.selection.source, context.source)) s.rebase(context.source);
    else s.drop(OBJECT_NOT_IN_VERSION);
    return; // the store changed: sync runs again with the new selection
  }
  const notice = s.notice;
  if (notice !== null) { s.takeNotice(); toastMessage(notice); return; }
  // 2. The highlight is resolved against the scene on screen (Original, copy or the editor's working preview).
  const target = s.selection?.target ?? null;
  const index = context.state.status === 'ready' ? context.state.model.index : null;
  const key = target ? targetKey(target) : null;
  if (!viewer || !index || !target) { locateNote = null; if (highlightKey.key !== null || highlightKey.index !== index) viewer?.highlight([]); }
  else if (highlightKey.key !== key || highlightKey.index !== index) {
    const r = locateTarget({ target, selectionModel: context.shown, shown: context.shown, index, source: context.source });
    viewer.highlight(r.status === 'found' ? r.objects : []);
    locateNote = r.status === 'missing' ? r.message : null;
  }
  highlightKey = { key: viewer && index && target ? key : null, index };
  // 3. Everything else.
  render(context);
}
appStore.subscribe(() => sync());

function render(context = shownContext()): void {
  const t0 = performance.now();
  const state = controller.getState();
  const analysis = session.getState();
  const inspection = currentInspection();
  const source = context.source;
  app.dataset.state = state.status;
  app.dataset.analysis = analysis.status;
  const chip = byId('file-chip');
  chip.hidden = state.status === 'idle';
  if (state.status !== 'idle') {
    byId('file-name').textContent = state.fileName;
    byId('file-size').textContent = 'fileSize' in state && state.fileSize !== null ? formatBytes(state.fileSize) : '';
  }
  renderSummary(byId('summary'), inspection, context.analysis);
  // The tabs, the tree and the report follow the Original / Optimized choice; the context line says which one they show.
  syncHierarchy(source);
  hierarchy.setSelected(selectedNode(selection.get()));
  inspector.update({ inspection, source, selected: selection.get(), analysis: context.analysis, previewAvailable: previewAvailable(), contextLine: context.contextLine, shown: context.shown,
    shownVersion: context.shownVersion, versionLabel: context.versionLabel, previewNumbers: context.previewNumbers, numbersBeingMeasured: context.numbersBeingMeasured, issuesChecked: context.shown !== 'preview' });
  exportButton.textContent = context.exportLabel;
  exportButton.disabled = context.exportDisabledReason !== null || !inspection || inspection.summary.pending > 0;
  if (context.exportDisabledReason) exportButton.title = context.exportDisabledReason; else exportButton.title = EXPORT_TITLE;
  renderOverlay(state);
  renderControls();
  lastRefreshMs = performance.now() - t0;
}

function applyBounds(): void {
  const analysis = session.getState();
  // The dimension lines follow the model on screen: the original's measurements, or the optimized copy's own.
  const copy = optimize?.session.getState();
  const bounds = controller.getVariant() === 'optimized' && copy?.status === 'done'
    ? (copy.result.verification.measurements?.metrics?.bounds ?? null)
    : analysis.status === 'done' ? (analysis.measurements.metrics?.bounds ?? null) : null;
  viewer?.setBounds(previewAvailable() ? bounds : null);
  viewer?.setDimensionMode(dimensionModeFromToggle());
}

/** The toggle only switches between the height and all three dimensions; the height stays whenever a model is shown. */
function dimensionModeFromToggle(): DimensionMode {
  return boundsToggle.checked ? 'all' : 'height';
}

/** Set by sync when the selected target has no object in the version on screen; shown in the selection label. */
let locateNote: string | null = null;

// ---- selection ----------------------------------------------------------------------------------------------------------------
const tabs = createMobileTabs({ workspace, inspector: byId('inspector') });

/** Selects a target of the model the tabs show. Returns false when it has no object in the optimized copy. */
function select(target: Target | null, frame: boolean): boolean {
  appStore.getState().select(target, shownContext().source); // sync runs at once: the highlight and locateNote are current below
  if (target && locateNote) { toastMessage(locateNote); return false; }
  if (target && frame) {
    viewer?.frameSelection();
    if (tabs.isNarrow()) tabs.show('viewer');
  } else if (target && tabs.isNarrow() && tabs.editorOpen()) tabs.show('viewer'); // the model and the slider stay visible while editing
  return true;
}


// The Errors / Warnings / To review badges open the Issues tab at that group.
{
  const group: Record<string, string> = { errors: 'error', warnings: 'warning', review: 'review' };
  const openGroup = (stat: string | undefined) => {
    const id = stat ? group[stat] : undefined;
    if (!id) return;
    inspector.activate('issues');
    if (tabs.isNarrow()) tabs.show('inspector');
    window.requestAnimationFrame(() => {
      const section = document.querySelector<HTMLElement>(`#inspector [data-group="${id}"]`);
      const title = section?.querySelector<HTMLElement>('.group__title');
      if (!section || !title) return;
      section.scrollIntoView({ block: 'start', behavior: 'smooth' });
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
    });
  };
  const summary = byId('summary');
  summary.addEventListener('click', (e) => openGroup((e.target as HTMLElement).closest<HTMLElement>('.chip-stat--link')?.dataset.stat));
  summary.addEventListener('keydown', (e) => { if (e.key !== 'Enter' && e.key !== ' ') return; const chip = (e.target as HTMLElement).closest<HTMLElement>('.chip-stat--link'); if (chip) { e.preventDefault(); openGroup(chip.dataset.stat); } });
}

const menus = wireMenus([byId<HTMLDetailsElement>('samples-menu'), byId<HTMLDetailsElement>('export-menu')]);

// ---- opening files -----------------------------------------------------------------------------------------------------------
function openSource(source: FileSource): void {
  void controller.open(source);
}
function openFile(file: File, total = 1): void {
  menus.setCurrentSample(null);
  // size is declared up front so an oversized file is refused before arrayBuffer() is ever called
  openSource({ name: file.name, size: file.size, arrayBuffer: () => file.arrayBuffer() });
  if (total > 1) toastMessage(`${total} files were provided; only \u201c${file.name}\u201d was inspected.`);
}
function openSample(fileName: string): void {
  byId<HTMLDetailsElement>('samples-menu').open = false;
  menus.setCurrentSample(fileName);
  openSource(sampleSource(fileName, `${import.meta.env.BASE_URL}samples/${fileName}`));
}

/** The object tree shows the nodes of the model the tabs describe; it is rebuilt only when that model changes. */
function syncHierarchy(source: ReturnType<typeof currentSource>): void {
  if (source === hierarchySource) return;
  hierarchySource = source;
  hierarchy.setModel(source);
}
controller.subscribe((state) => {
  appStore.getState().select(null, null); // a new file (or none): nothing from the previous one stays selected
  syncHierarchy(currentSource());
  setMode('material');
  if (state.status === 'ready') applyBounds(); else viewer?.setBounds(null);
  refresh();
});

// Progress ticks only update the progress bar and the summary, so open cards and scroll positions are kept.
let analysisWasRunning = false;
session.subscribe((state) => {
  app.style.setProperty('--analysis-fraction', String(scanLine(state).fraction));
  const tick = state.status === 'running' && analysisWasRunning;
  analysisWasRunning = state.status === 'running';
  if (tick) {
    inspector.setProgress(state);
    renderSummary(byId('summary'), currentInspection(), shownContext().analysis);
    return;
  }
  applyBounds();
  refresh();
});

// An abandoned parser that finally finishes frees the slot again; say so, because loads were refused meanwhile.
subscribeDestination(() => refresh());
controller.subscribeSlot((slotState) => { if (slotState === 'free' && controller.getState().status === 'error') toastMessage('The earlier model finished. You can open files again.'); });
// The header scan line shows real progress only: the analysis, or a running optimization (never a decorative loop).
const syncScan = () => {
  const run = optimize?.session.getState();
  if (run?.status === 'running') { app.dataset.optimize = 'running'; app.style.setProperty('--analysis-fraction', String(Math.min(1, Math.max(0, run.fraction)))); }
  else { delete app.dataset.optimize; app.style.setProperty('--analysis-fraction', String(scanLine(session.getState()).fraction)); }
};
optimize = setupOptimize({ controller, analysis: session, budgets: () => budgets, toast: toastMessage, onVariantChange: () => { applyBounds(); refresh(); }, previewRendering: () => viewer !== null && !viewer.contextLost, selection, inspector, viewMode: () => viewer?.viewMode ?? 'material', showViewMode: (mode) => setMode(mode), pivotMode: () => pivotMode, originMarker: (on) => viewer?.setOriginMarker(on), pickCursor: (on) => viewer?.setPickCursor(on), reframe: () => viewer?.frameModelWithOrigin() });
optimize.session.subscribe(syncScan);
optimize.subscribePreviewNumbers(() => refresh());
// The viewer's scene changes whenever a copy or the editor's working preview is attached or removed: one more revision, and sync
// resolves the selection and the highlight against the new scene.
controller.subscribePreview(() => refresh());
// The header art is decorative: if its image cannot load, the slot is removed instead of showing a broken image.
byId('header-art').querySelector('img')?.addEventListener('error', () => byId('header-art').remove());
// ---- wiring --------------------------------------------------------------------------------------------------------------------
byId('open-btn').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) openFile(file, fileInput.files?.length ?? 1);
  fileInput.value = ''; // allow choosing the same file again
});
document.querySelectorAll<HTMLButtonElement>('[data-sample]').forEach((button) => button.addEventListener('click', () => openSample(button.dataset.sample!)));
byId('recreate-viewer-btn').addEventListener('click', () => {
  createViewer();
  if (controller.getState().status === 'ready') { applyBounds(); setMode('material'); }
  refresh();
});
// Click a part in the 3D view to select it (the same selection as the Objects list). A drag orbits the camera and selects nothing;
// a click on empty space clears the selection.
{
  const canvas = byId('viewer-canvas');
  let down: { x: number; y: number; t: number } | null = null;
  canvas.addEventListener('pointerdown', (e) => { down = e.button === 0 ? { x: e.clientX, y: e.clientY, t: performance.now() } : null; });
  canvas.addEventListener('pointerup', (e) => {
    const d = down;
    down = null;
    if (!d || e.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5 || performance.now() - d.t > 600) return;
    const context = shownContext();
    if (!viewer || context.state.status !== 'ready' || !context.source) return;
    const prims = context.state.model.index.primitives;
    const hit = viewer.pickAt(e.clientX, e.clientY, prims.map((p) => p.object));
    const entry = hit ? prims.find((p) => p.object === hit) : undefined;
    select(entry && entry.node !== null ? nodeTarget(context.source, entry.node) : null, false);
  });
}
frameModelButton.addEventListener('click', () => viewer?.frameModel());
frameSelectionButton.addEventListener('click', () => viewer?.frameSelection());
clearSelectionButton.addEventListener('click', () => select(null, false));
boundsToggle.addEventListener('change', () => viewer?.setDimensionMode(dimensionModeFromToggle()));
byId<HTMLInputElement>('object-search').addEventListener('input', (event) => hierarchy.setFilter((event.target as HTMLInputElement).value));

function exportReport(kind: 'json' | 'html'): void {
  byId<HTMLDetailsElement>('export-menu').open = false;
  const inspection = currentInspection();
  if (!inspection || exportButton.disabled) return;
  const report = buildReport({ inspection, budgets, generatedAt: new Date().toISOString(), destination: currentDestination(), copy: optimize?.copyForReport() ?? null });
  const name = kind === 'json' ? reportFileName(inspection.fileName) : reportHtmlFileName(inspection.fileName);
  const blob = kind === 'json'
    ? new Blob([serializeReport(report)], { type: 'application/json' })
    : new Blob([reportHtml(report, viewer?.capture() ?? null)], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toastMessage(`Saved ${name}. It was created in this browser and not uploaded.`);
}
document.querySelectorAll<HTMLButtonElement>('[data-export]').forEach((button) => button.addEventListener('click', () => exportReport(button.dataset.export === 'html' ? 'html' : 'json')));

const editedBudgets = new Set<BudgetKey>();
let destinationEdited = false;
const budgetsDialog = setupBudgetsDialog(
  budgets,
  (key: BudgetKey, value: number) => {
    editedBudgets.add(key);
    budgets = { ...budgets, [key]: value };
    void settings.saveBudget(key, value); // also called for all four keys when a profile is picked, so stored values are complete
    refresh(); // budgets are applied to stored measurements: no re-analysis, no model reload
    optimize?.render(); // the strip's target, caps and stale-copy check follow the live budgets
  },
  {
    initial: currentDestination(),
    onChange: (destination) => {
      destinationEdited = true;
      setDestination(destination);
      void settings.saveDestination(destination);
      refresh();
    },
  },
);
void settings.loadBudgets().then((loaded) => {
  // A late load must not overwrite a budget the user has already changed.
  const apply: Partial<Budgets> = {};
  for (const key of Object.keys(loaded) as BudgetKey[]) if (!editedBudgets.has(key)) apply[key] = loaded[key];
  budgets = { ...budgets, ...apply };
  budgetsDialog.apply(apply);
  refresh();
  optimize?.render();
});
void settings.loadDestination().then((loaded) => {
  // A late load must not overwrite a destination the user has already changed.
  if (destinationEdited) return;
  setDestination(loaded);
  budgetsDialog.setDestination(loaded);
  refresh();
});

pane.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const mode = ({ '1': 'material', '2': 'wireframe', '3': 'normals', '4': 'uv' } as Record<string, ViewMode>)[event.key];
  if (mode) { setMode(mode); event.preventDefault(); }
  else if (event.key.toLowerCase() === 'f') { viewer?.frameSelection(); event.preventDefault(); }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selection.get() && !document.querySelector('dialog[open]')) select(null, false);
});

// Drag and drop. Window-level handlers stop a missed drop from navigating away from the app.
let dragDepth = 0;
const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());
pane.addEventListener('dragenter', (event) => { if (hasFiles(event)) { dragDepth++; dropHint.hidden = false; } });
pane.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) dropHint.hidden = true; });
pane.addEventListener('dragover', (event) => { if (event.dataTransfer && hasFiles(event)) event.dataTransfer.dropEffect = 'copy'; });
pane.addEventListener('drop', (event) => {
  dragDepth = 0;
  dropHint.hidden = true;
  const files = event.dataTransfer?.files;
  if (files && files.length > 0) openFile(files[0]!, files.length);
});

watchBuild();
renderModeButtons();
hierarchy.setModel(null);
refresh();