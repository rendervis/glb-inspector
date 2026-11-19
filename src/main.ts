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
import { buildReport, reportFileName, serializeReport } from './report';
import { objectsForTarget } from './sceneIndex';
import { LocalStorageSettingsRepository } from './localStorageSettings';
import { DEFAULT_BUDGETS, createSettings, type BudgetKey, type Budgets } from './settings';
import { setupBudgetsDialog } from './ui/budgetsDialog';
import { byId, clear, el } from './ui/dom';
import { Hierarchy } from './ui/hierarchy';
import { InspectorView } from './ui/inspectorView';
import { SelectionStore, selectedNode } from './ui/selection';
import { renderSummary } from './ui/summaryView';
import { BLOCKED_EXPLANATION } from './blockedExplanation';
import { setupOptimize } from './optimizeWiring';
import { copyOnScreen } from './ui/optimizeStripModel';
import { Viewer } from './viewer';
import { VIEW_MODES, type ViewMode } from './viewport/diagnosticViews';
import type { DimensionMode } from './viewport/dimensions';

const app = byId('app');
const pane = byId('viewer-pane');
const overlay = byId('viewer-overlay');
const dropHint = byId('drop-hint');
const fileInput = byId<HTMLInputElement>('file-input');
const exportButton = byId<HTMLButtonElement>('export-btn');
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
const selection = new SelectionStore();
const controller = new InspectorController(createGltfParser());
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
  (window as unknown as { __viewerDebug: unknown }).__viewerDebug = { camera: () => viewer?.debugCamera() ?? null, modelCount: () => viewer?.debugModelCount() ?? 0 };
}

const hierarchy = new Hierarchy(byId('object-tree'), byId('objects-count'), (node) => {
  const source = currentSource();
  if (source) select(nodeTarget(source, node), false);
});
const inspector = new InspectorView(byId('inspector'), { onSelect: (target, frame) => select(target, frame), onCancelAnalysis: () => session.cancel(), onRetryAnalysis: () => session.retry(),
  onRevealResize: () => optimize?.revealResize(),
  onInspectNormals: (target) => { if (select(target, true)) setMode('normals'); },
});

// ---- derived state -------------------------------------------------------------------------------------------------------
function currentSource() {
  const state = controller.getState();
  return 'buffer' in state && state.buffer ? sourceModelFor(state.buffer) : null;
}
function currentInspection() {
  return buildInspection({ state: controller.getState(), analysis: session.getState(), budgets, source: currentSource() });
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
  group.addEventListener('keydown', (event) => {
    const index = VIEW_MODES.findIndex((m) => m.id === viewer?.viewMode);
    const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : null;
    if (next === null) return;
    event.preventDefault();
    setMode(VIEW_MODES[(next + VIEW_MODES.length) % VIEW_MODES.length]!.id, true);
  });
}

function setMode(mode: ViewMode, focus = false): void {
  if (!viewer || !previewAvailable()) return;
  viewer.setViewMode(mode);
  for (const button of byId('view-modes').querySelectorAll<HTMLButtonElement>('.view-mode')) {
    const active = button.dataset.mode === mode;
    button.setAttribute('aria-checked', String(active));
    button.tabIndex = active ? 0 : -1;
    if (active && focus) button.focus();
  }
  modeHint.textContent = mode === 'material' ? '' : VIEW_MODES.find((m) => m.id === mode)!.hint;
}

function renderControls(): void {
  const ready = previewAvailable();
  for (const button of byId('view-modes').querySelectorAll<HTMLButtonElement>('.view-mode')) button.disabled = !ready;
  frameModelButton.disabled = !ready;
  const hasSelection = selection.get() !== null;
  frameSelectionButton.disabled = !ready || !viewer?.hasHighlight;
  clearSelectionButton.disabled = !hasSelection;
  const analysis = session.getState();
  boundsToggle.disabled = !(ready && analysis.status === 'done' && analysis.measurements.metrics?.bounds);
  const target = selection.get();
  selectionLabel.hidden = !target;
  selectionLabel.textContent = target ? `Selected: ${target.label}` : '';
}

function refresh(): void {
  const state = controller.getState();
  const analysis = session.getState();
  const inspection = currentInspection();
  const source = currentSource();
  app.dataset.state = state.status;
  app.dataset.analysis = analysis.status;
  const chip = byId('file-chip');
  chip.hidden = state.status === 'idle';
  if (state.status !== 'idle') {
    byId('file-name').textContent = state.fileName;
    byId('file-size').textContent = 'fileSize' in state && state.fileSize !== null ? formatBytes(state.fileSize) : '';
  }
  renderSummary(byId('summary'), inspection, analysis);
  // Findings, materials, textures and the report always describe the ORIGINAL file. While the copy is on screen that is
  // said in the panel and on the export button, so the original's values are never read as the copy's.
  const showingCopy = copyOnScreen(controller.getVariant(), controller.getOptimized() !== null, viewer !== null && !viewer.contextLost);
  inspector.update({ inspection, source, selected: selection.get(), analysis, previewAvailable: previewAvailable(), showingCopy });
  exportButton.textContent = showingCopy ? 'Export original report' : 'Export report';
  exportButton.disabled = !inspection || inspection.summary.pending > 0;
  renderOverlay(state);
  renderControls();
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

function applyHighlight(): void {
  const state = controller.getState();
  const target = selection.get();
  if (!viewer || state.status !== 'ready' || !target) { viewer?.highlight([]); return; }
  viewer.highlight(objectsForTarget(target, state.model.index, currentSource()));
}

// ---- selection ----------------------------------------------------------------------------------------------------------------
function showMobileTab(name: 'objects' | 'viewer' | 'inspector'): void {
  workspace.dataset.mobileTab = name;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-mtab]')) button.setAttribute('aria-selected', String(button.dataset.mtab === name));
}
const isNarrow = () => window.matchMedia('(max-width: 899px)').matches;

/** Returns false when the selection was refused because the optimized copy is on screen. */
function select(target: Target | null, frame: boolean): boolean {
  if (target && controller.getVariant() === 'optimized') {
    // Findings and parts refer to the original file; the copy has its own, separate object list.
    toastMessage('Switch the viewer back to Original to select parts and findings.');
    return false;
  }
  selection.set(target);
  if (target && frame) {
    viewer?.frameSelection();
    if (isNarrow()) showMobileTab('viewer');
  } else if (target && isNarrow() && previewAvailable()) showMobileTab('viewer');
  return true;
}

selection.subscribe((target) => {
  applyHighlight();
  hierarchy.setSelected(selectedNode(target));
  refresh();
});

// ---- opening files -----------------------------------------------------------------------------------------------------------
function openSource(source: FileSource): void {
  void controller.open(source);
}
function openFile(file: File, total = 1): void {
  // size is declared up front so an oversized file is refused before arrayBuffer() is ever called
  openSource({ name: file.name, size: file.size, arrayBuffer: () => file.arrayBuffer() });
  if (total > 1) toastMessage(`${total} files were provided; only \u201c${file.name}\u201d was inspected.`);
}
function openSample(fileName: string): void {
  byId<HTMLDetailsElement>('samples-menu').open = false;
  openSource(sampleSource(fileName, `${import.meta.env.BASE_URL}samples/${fileName}`));
}

controller.subscribe((state) => {
  selection.set(null);
  hierarchy.setModel(currentSource());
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
    renderSummary(byId('summary'), currentInspection(), state);
    return;
  }
  applyBounds();
  refresh();
});

// An abandoned parser that finally finishes frees the slot again; say so, because loads were refused meanwhile.
controller.subscribeSlot((slotState) => { if (slotState === 'free' && controller.getState().status === 'error') toastMessage('The earlier model finished. You can open files again.'); });
// The header scan line shows real progress only: the analysis, or a running optimization (never a decorative loop).
const syncScan = () => {
  const run = optimize?.session.getState();
  if (run?.status === 'running') { app.dataset.optimize = 'running'; app.style.setProperty('--analysis-fraction', String(Math.min(1, Math.max(0, run.fraction)))); }
  else { delete app.dataset.optimize; app.style.setProperty('--analysis-fraction', String(scanLine(session.getState()).fraction)); }
};
optimize = setupOptimize({ controller, analysis: session, toast: toastMessage, onVariantChange: () => { selection.set(null); applyBounds(); refresh(); }, previewRendering: () => viewer !== null && !viewer.contextLost });
optimize.session.subscribe(syncScan);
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
frameModelButton.addEventListener('click', () => viewer?.frameModel());
frameSelectionButton.addEventListener('click', () => viewer?.frameSelection());
clearSelectionButton.addEventListener('click', () => select(null, false));
boundsToggle.addEventListener('change', () => viewer?.setDimensionMode(dimensionModeFromToggle()));
byId<HTMLInputElement>('object-search').addEventListener('input', (event) => hierarchy.setFilter((event.target as HTMLInputElement).value));
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-mtab]')) button.addEventListener('click', () => showMobileTab(button.dataset.mtab as 'objects' | 'viewer' | 'inspector'));

exportButton.addEventListener('click', () => {
  const inspection = currentInspection();
  if (!inspection) return;
  const report = buildReport({ inspection, budgets, generatedAt: new Date().toISOString() });
  const url = URL.createObjectURL(new Blob([serializeReport(report)], { type: 'application/json' }));
  const link = el('a', { href: url, download: reportFileName(inspection.fileName) });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toastMessage(`Saved ${reportFileName(inspection.fileName)}. It was created in this browser and not uploaded.`);
});

const editedBudgets = new Set<BudgetKey>();
const budgetsDialog = setupBudgetsDialog(budgets, (key: BudgetKey, value: number) => {
  editedBudgets.add(key);
  budgets = { ...budgets, [key]: value };
  void settings.saveBudget(key, value);
  refresh(); // budgets are applied to stored measurements: no re-analysis, no model reload
});
void settings.loadBudgets().then((loaded) => {
  // A late load must not overwrite a budget the user has already changed.
  const apply: Partial<Budgets> = {};
  for (const key of Object.keys(loaded) as BudgetKey[]) if (!editedBudgets.has(key)) apply[key] = loaded[key];
  budgets = { ...budgets, ...apply };
  budgetsDialog.apply(apply);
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

renderModeButtons();
hierarchy.setModel(null);
refresh();