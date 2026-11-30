import fs from 'node:fs';
const f = 'src/ui/editDetail.ts';
let s = fs.readFileSync(f, 'utf8');
const crlf = s.includes('\r\n');
s = s.replace(/\r\n/g, '\n');
function rep(a, b) { if (!s.includes(a)) throw new Error('missing: ' + a.slice(0, 60)); s = s.replace(a, () => b); }

rep(`import { patchUvPanel, renderUvPanel, type UvPanelCallbacks } from './uvPanel';`,
`import { patchUvPanel, renderUvPanel, type UvPanelCallbacks } from './uvPanel';
import { createUvPreview, type UvPreview } from '../optimize/uvPreview';
import { IDENTITY_UV, isIdentityTransform, matrixToColumnMajor, uvMatrix, type UvTransform } from '../optimize/uvEdit';
import type { UvEditOp } from '../optimize/transform/types';
import type { UvTargetFacts } from '../optimize/uvFacts';`);
rep(`type SelectionInfo, type UvEditState,
} from './editDetailModel';`, `type SelectionInfo, type UvEditState, createUvEditState, uvBlockReason,
} from './editDetailModel';`);

rep(`  /** Apply: the merged ratios. Edit mode is already left when this is called. */
  commit(ratios: Map<number, number>): void;`,
`  /** Apply: the merged ratios and the merged UV edits. Edit mode is already left when this is called. */
  commit(ratios: Map<number, number>, uv?: UvCommit): void;
  /** UV editing (Requirement 7); absent = the editor offers no UV controls. */
  uv?: {
    /** The measured facts of a part, from the plain file; \`start\` is the mapping an earlier Apply put on it. Null = unavailable. */
    facts(mesh: number, start: UvTransform | undefined): UvTargetFacts | null;
    /** UV mappings already applied by an earlier Apply (kept when this session does not touch those parts). */
    applied(): ReadonlyMap<number, UvTransform>;
    /** One preview per UV set (default: the real three.js one). */
    makePreview?(set: number): UvPreview;
  };`);

rep(`export interface EditMode {
  view(): EditViewState;`, `/** What Apply hands to the run: the mapping per part and the baked operations (original indices, column-major matrices). */
export interface UvCommit { transforms: Map<number, UvTransform>; ops: UvEditOp[] }

export const UV_NEEDS_PART = 'Select one part in the object tree or in the viewer to adjust its UV mapping. UV mapping is set per part, because each part has its own texture size and surface area.';
export const UV_WITH_REDUCE = 'A part cannot get a new UV mapping and fewer triangles in the same run, because the copy could not be verified. Apply the UV change first, create the copy, then reduce triangles in a second run (or set the triangle share of that part back to 100 %).';

export interface EditMode {
  view(): EditViewState;
  /** The view mode changed: entering the UV checker starts the UV preview of the target part. */
  setMode(mode: ViewMode): void;
  /** The UV state the panel shows for the current target (a blocked state asks for a part when the whole model is the target), or null without UV support. */
  uvView(): UvEditState | null;
  /** Changes the UV state of the target part (a blocked state ignores it), updates its preview and the pending count. */
  uvEdit(change: (state: UvEditState) => UvEditState): void;`);

rep(`  let targetMesh: number | null = null; // the part the target stays on while the selection cannot be edited
`, `  let targetMesh: number | null = null; // the part the target stays on while the selection cannot be edited
  // UV editing: the full state and the live preview per part (glTF mesh). Both live only as long as the session.
  const uvFactsCache = new Map<number, UvTargetFacts | null>();
  const uvStates = new Map<number, UvEditState>();
  const uvPreviews = new Map<number, UvPreview[]>();
  const uvBlockedWhole = createUvEditState({ blockReason: UV_NEEDS_PART });
  let uvMode = false;
`);

rep(`  // ---- the working preview's geometry ---`, `  // ---- UV editing -------------------------------------------------------------------------------------------------------
  const uvMeshOfTarget = (): number | null => (session.target.key.startsWith('mesh:') ? Number(session.target.key.slice(5)) : null);
  const uvFactsOf = (mesh: number): UvTargetFacts | null => {
    if (!deps.uv) return null;
    if (!uvFactsCache.has(mesh)) uvFactsCache.set(mesh, deps.uv.facts(mesh, deps.uv.applied().get(mesh)));
    return uvFactsCache.get(mesh) ?? null;
  };
  function uvStateOf(mesh: number): UvEditState | null {
    const known = uvStates.get(mesh);
    if (known) return known;
    const f = uvFactsOf(mesh);
    if (!f) return null;
    const made = createUvEditState({ worldPerUv: f.worldPerUv, baseDensity: f.baseDensity, baked: f.baked, blockReason: f.blockReason, start: f.start });
    uvStates.set(mesh, made);
    return made;
  }
  /** Starts (once per part) the live preview of the part's UV sets on the working preview. Touches no document. */
  function uvBegin(mesh: number): void {
    const f = uvFactsOf(mesh);
    if (!f || f.blockReason || uvPreviews.has(mesh) || !deps.uv) return;
    const prims = controller.getOptimized()?.model.index.primitives ?? [];
    const made: UvPreview[] = [];
    for (const set of new Set(f.prims.map((p) => p.uvSet))) {
      const wanted = new Set(f.prims.filter((p) => p.uvSet === set).map((p) => p.prim));
      const preview = deps.uv.makePreview ? deps.uv.makePreview(set) : createUvPreview({ attribute: set === 0 ? 'uv' : \`uv\${set}\` });
      preview.begin(prims.filter((p) => p.mesh === mesh && wanted.has(p.primitive)).map((p) => p.object));
      made.push(preview);
    }
    uvPreviews.set(mesh, made);
  }
  function uvRestoreAll(): void {
    for (const list of uvPreviews.values()) for (const p of list) p.restore();
    uvPreviews.clear();
  }
  /** The merged UV mappings Apply would run: earlier ones, changed by this session's states. */
  function uvMerged(): Map<number, UvTransform> {
    const merged = new Map(deps.uv?.applied() ?? []);
    for (const [mesh, st] of uvStates) {
      if (uvBlockReason(st) !== null) continue;
      if (isIdentityTransform(st.transform)) merged.delete(mesh); else merged.set(mesh, st.transform);
    }
    return merged;
  }

  // ---- the working preview's geometry ---`);

rep(`    session = createEditSession(\`edit-\${sessionCounter}-closed\`);
    waiting = false;`, `    session = createEditSession(\`edit-\${sessionCounter}-closed\`);
    uvRestoreAll();
    uvStates.clear();
    uvFactsCache.clear();
    uvMode = false;
    waiting = false;`);

rep(`  const api: EditMode = {
    view,`, `  const api: EditMode = {
    view,
    setMode(mode) {
      uvMode = mode === 'uv';
      if (phase !== 'active' || !uvMode) return;
      const mesh = uvMeshOfTarget();
      if (mesh !== null && uvStateOf(mesh)) uvBegin(mesh);
    },
    uvView() {
      if (!deps.uv || phase !== 'active') return null;
      const mesh = uvMeshOfTarget();
      return mesh === null ? uvBlockedWhole : uvStateOf(mesh);
    },
    uvEdit(change) {
      if (phase !== 'active') return;
      const mesh = uvMeshOfTarget();
      const before = mesh === null ? null : uvStateOf(mesh);
      if (mesh === null || !before) return;
      const next = change(before);
      uvStates.set(mesh, next);
      if (!uvBlockReason(next)) { uvBegin(mesh); for (const p of uvPreviews.get(mesh) ?? []) p.update(next.transform); }
      setPendingEdit(session, session.target.key, { uv: next });
      deps.changed('readout');
    },`);

rep(`      const same = merged.size === deps.applied().size && [...merged].every(([m, r]) => deps.applied().get(m) === r);
      if (same) {`, `      const mergedUv = uvMerged();
      const appliedUv = deps.uv?.applied() ?? new Map<number, UvTransform>();
      const sameUv = mergedUv.size === appliedUv.size && [...mergedUv].every(([m, t]) => { const a = appliedUv.get(m); return !!a && (Object.keys(IDENTITY_UV) as Array<keyof UvTransform>).every((k) => a[k] === t[k]); });
      // A part cannot have a UV edit and fewer triangles in one run: the comparison refuses that combination. Say so and stay open.
      if ([...mergedUv.keys()].some((m) => (merged.get(m) ?? 1) < 1)) { error = UV_WITH_REDUCE; deps.toast(UV_WITH_REDUCE); deps.changed('readout'); return; }
      const same = sameUv && merged.size === deps.applied().size && [...merged].every(([m, r]) => deps.applied().get(m) === r);
      if (same) {`);

rep(`      teardown();
      previous = null;
      internal = true;
      controller.clearOptimized(); // the working preview is not a result: Create makes the real, verified copy
      internal = false;
      deps.changed('structure');
      deps.commit(merged);`, `      const ops: UvEditOp[] = [];
      for (const [mesh, t] of mergedUv) for (const p of uvFactsOf(mesh)?.prims ?? []) ops.push({ mesh, primitive: p.prim, uvSet: p.uvSet, matrix: matrixToColumnMajor(uvMatrix(t)) });
      teardown();
      previous = null;
      internal = true;
      controller.clearOptimized(); // the working preview is not a result: Create makes the real, verified copy
      internal = false;
      deps.changed('structure');
      if (deps.uv) deps.commit(merged, { transforms: mergedUv, ops }); else deps.commit(merged);`);
fs.writeFileSync(f, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('ok');
