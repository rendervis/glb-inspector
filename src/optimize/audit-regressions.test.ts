// Regressions for the v5 audit findings B1-B4, C1 and C2 (A1/A2 are in src/safety/preflight.audit.test.ts).
// The supplied audit test files were not present in the workspace; each case below re-creates the audit's reproduction.
import { describe, expect, it, vi } from 'vitest';
import { normalizePointer } from '../analysis/validatorReport';
import { canDownload } from './compare';
import { compareSemantics, sideOf, type SemanticReport } from './semantics';
import { optimizeGlb } from './transform';
import { fixture, patchGlb } from './transform/testKit';
import { fixtureInput, flush, makeSession } from './testKit';
import { newOccurrences } from './verify';

type Json = Record<string, unknown>;
const buf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const side = (b: Uint8Array) => sideOf(buf(b))!;
const check = (r: SemanticReport, id: string) => r.checks.find((c) => c.id === id)!;
async function clean(input: Uint8Array, opts = { dedup: true, prune: true }) {
  const r = await optimizeGlb(input, opts);
  if (!r.ok) throw new Error(r.error.message);
  return r.output;
}
const mats = (j: Json) => j.materials as Array<Json>;
const json = (b: Uint8Array) => { const s = side(b); return s.json; };

describe('B1: separate material identities survive cleanup', () => {
  const sameName = () => patchGlb(fixture(), (j) => { mats(j)[1]!.name = 'Oak'; }); // Oak and OakCopy become byte-equal AND same-named
  const unnamed = () => patchGlb(fixture(), (j) => { delete mats(j)[0]!.name; delete mats(j)[1]!.name; });
  it('equal-name, equal-value materials assigned to different parts are NOT merged', async () => {
    const input = sameName();
    const out = await clean(input);
    expect(mats(json(out)).filter((m) => m.name === 'Oak')).toHaveLength(2);
    const r = compareSemantics(side(input), side(out));
    expect(check(r, 'material-identity').status).toBe('preserved');
    expect(r.allPreserved).toBe(true);
  });
  it('unnamed equal materials are NOT merged', async () => {
    const input = unnamed();
    const out = await clean(input);
    expect(mats(json(out)).filter((m) => m.name === undefined).length).toBeGreaterThanOrEqual(2);
    expect(compareSemantics(side(input), side(out)).allPreserved).toBe(true);
  });
  it('a merge is detected even when names and values are equal (identity, not appearance)', async () => {
    const input = sameName();
    const merged = patchGlb(await clean(input), (j) => { ((j.meshes as Array<{ primitives: Array<Json> }>)[1]!.primitives[0]!).material = 0; });
    const r = compareSemantics(side(input), side(merged));
    expect(check(r, 'material-identity').status).toBe('changed');
    expect(r.allPreserved).toBe(false);
  });
  it('variant mappings keep pointing at separate slots', async () => {
    const input = sameName();
    const out = await clean(input);
    const mapped = patchGlb(out, (j) => {
      const m = (((j.meshes as Array<{ primitives: Array<{ extensions: { KHR_materials_variants: { mappings: Array<{ material: number }> } } }> }>)[0]!.primitives[0]!).extensions.KHR_materials_variants.mappings);
      m[1]!.material = m[0]!.material; // both variants now use the same slot
    });
    expect(check(compareSemantics(side(input), side(mapped)), 'material-identity').status).toBe('changed');
  });
});

describe('B2: preservation checks resolve relationships and fail closed', () => {
  it('a texture re-pointed at another existing image is detected', async () => {
    const out = await clean(fixture());
    const bad = patchGlb(out, (j) => { const t = j.textures as Array<{ source: number }>; t[0]!.source = t[1]!.source; }); // base colour now shows the normal map's image
    expect(check(compareSemantics(side(fixture()), side(bad)), 'materials').status).toBe('changed');
  });
  it('a changed sampler is detected', async () => {
    const out = await clean(fixture());
    const bad = patchGlb(out, (j) => { (j.samplers as Array<Json>)[0]!.magFilter = 9728; });
    expect(check(compareSemantics(side(fixture()), side(bad)), 'materials').status).toBe('changed');
  });
  it('a changed default scene is detected', async () => {
    const twoScenes = patchGlb(fixture(), (j) => { (j.nodes as Array<Json>).push({ name: 'AltRoot' }); (j.scenes as Array<Json>).push({ name: 'Alt', nodes: [6] }); });
    const out = await clean(twoScenes);
    expect(compareSemantics(side(twoScenes), side(out)).allPreserved).toBe(true);
    const bad = patchGlb(out, (j) => { j.scene = 1; });
    expect(check(compareSemantics(side(twoScenes), side(bad)), 'scenes').status).toBe('changed');
  });
  it('changed initial morph weights are detected', async () => {
    const withWeights = patchGlb(fixture(), (j) => { (j.meshes as Array<Json>)[0]!.weights = [0.5]; (j.nodes as Array<Json>)[1]!.weights = [0.25]; });
    const out = await clean(withWeights);
    expect(check(compareSemantics(side(withWeights), side(out)), 'weights').status).toBe('preserved');
    const bad = patchGlb(out, (j) => { (j.meshes as Array<Json>)[0]!.weights = [0.6]; });
    expect(check(compareSemantics(side(withWeights), side(bad)), 'weights').status).toBe('changed');
    const badNode = patchGlb(out, (j) => { (j.nodes as Array<Json>)[1]!.weights = [0.9]; });
    expect(check(compareSemantics(side(withWeights), side(badNode)), 'weights').status).toBe('changed');
  });
  it('a supported light whose intensity changed from 3 to 300 is detected', async () => {
    const lit = patchGlb(fixture(), (j) => {
      (j.extensionsUsed as string[]).push('KHR_lights_punctual');
      j.extensions = { ...(j.extensions as Json), KHR_lights_punctual: { lights: [{ name: 'Lamp', type: 'point', intensity: 3 }] } };
      (j.nodes as Array<Json>)[5]!.extensions = { KHR_lights_punctual: { light: 0 } };
    });
    const out = await clean(lit);
    expect(check(compareSemantics(side(lit), side(out)), 'extensions').status).toBe('preserved');
    const bad = patchGlb(out, (j) => { (((j.extensions as Json).KHR_lights_punctual as { lights: Array<Json> }).lights[0]!).intensity = 300; });
    expect(check(compareSemantics(side(lit), side(bad)), 'extensions').status).toBe('changed');
  });
  it('a camera change and a dropped mesh or file extras are detected', async () => {
    const withCam = patchGlb(fixture(), (j) => { j.cameras = [{ type: 'perspective', perspective: { yfov: 0.8, znear: 0.1, zfar: 50 } }]; (j.nodes as Array<Json>)[5]!.camera = 0; (j.meshes as Array<Json>)[0]!.extras = { part: 'top' }; j.extras = { catalog: 7 }; });
    const out = await clean(withCam);
    expect(compareSemantics(side(withCam), side(out)).allPreserved).toBe(true);
    expect(check(compareSemantics(side(withCam), side(patchGlb(out, (j) => { ((j.cameras as Array<{ perspective: Json }>)[0]!.perspective).yfov = 1.2; }))), 'attachments').status).toBe('changed');
    expect(check(compareSemantics(side(withCam), side(patchGlb(out, (j) => { delete (j.meshes as Array<Json>)[0]!.extras; }))), 'extras').status).toBe('changed');
    expect(check(compareSemantics(side(withCam), side(patchGlb(out, (j) => { delete j.extras; }))), 'extras').status).toBe('changed');
  });
  it('a camera the library cannot round-trip (infinite far plane) is reported, not passed', async () => {
    // Found by these checks: glTF-Transform 4.5.1 writes zfar 100 for a perspective camera that had no zfar (infinite).
    const infinite = patchGlb(fixture(), (j) => { j.cameras = [{ type: 'perspective', perspective: { yfov: 0.8, znear: 0.1 } }]; (j.nodes as Array<Json>)[5]!.camera = 0; });
    const r = compareSemantics(side(infinite), side(await clean(infinite)));
    expect(check(r, 'attachments').status).toBe('changed');
    expect(r.allPreserved).toBe(false);
  });
  it('equally unreadable data on both sides is NOT evidence that it was preserved', async () => {
    const broken = (b: Uint8Array) => patchGlb(b, (j) => { ((j.accessors as Array<Json>)[0]!).bufferView = 9999; });
    const a = broken(fixture());
    const r = compareSemantics(side(a), side(a));
    expect(check(r, 'geometry').status).toBe('not-checked');
    expect(r.allPreserved).toBe(false);
  });
  it('shared geometry is decoded once per accessor, not once per use', async () => {
    const shared = patchGlb(fixture(), (j) => { const n = j.nodes as Array<Json>; for (let i = 0; i < 40; i++) n.push({ name: `Copy${i}`, mesh: 0 }); (n[0]!.children as number[]).push(...Array.from({ length: 40 }, (_, i) => 6 + i)); });
    const accessors = await import('../analysis/accessors');
    const spy = vi.spyOn(accessors, 'readFloatAccessor');
    compareSemantics(side(shared), side(shared));
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(calls).toBeLessThan(60); // 41 nodes share mesh 0; without memoization this would be several hundred
  });
});

describe('B3: a newly introduced validator error blocks the download', () => {
  const base = { originalErrors: 1, optimizedErrors: 1, newErrorIds: ['NEW_ERROR'], semantics: { checks: [], removed: { materials: 0, meshes: 0, textures: 0, images: 0, accessors: 0 }, allPreserved: true }, outputValid: true };
  it('the audit reproduction: 1 error before, 1 after, but a new one: blocked', () => {
    expect(canDownload(base).allowed).toBe(false);
  });
  it('truncated validator output is blocked', () => {
    expect(canDownload({ ...base, newErrorIds: [], truncated: true }).allowed).toBe(false);
    expect(canDownload({ ...base, newErrorIds: [] }).allowed).toBe(true);
  });
  it('occurrences are compared as a multiset of code AND location', () => {
    expect(newOccurrences(['A@/x', 'A@/x'], ['A@/x', 'A@/x', 'A@/x'])).toEqual(['A@/x']);
    expect(newOccurrences(['A@/meshes[Seat]'], ['A@/meshes[Leg]'])).toEqual(['A@/meshes[Leg]']); // same code, moved
    expect(newOccurrences(['A@/x', 'B@/y'], ['B@/y'])).toEqual([]);
  });
  it('locations survive re-indexing by using unique names and first users', () => {
    const j = { meshes: [{ name: 'Leg', primitives: [{ attributes: { POSITION: 3 } }] }, { name: 'Seat' }], accessors: [{}, {}, {}, {}], textures: [{ source: 1 }], images: [{}, {}] };
    expect(normalizePointer('/meshes/1/primitives/0', j)).toBe('/meshes[Seat]/primitives/0');
    expect(normalizePointer('/accessors/3/min', j)).toBe('/meshes[Leg]/primitives/0/attributes/POSITION/min');
    expect(normalizePointer('/images/1', j)).toBe('/textures/0/source');
    expect(normalizePointer(undefined, j)).toBe('(file)');
  });
});

describe('B4: export eligibility is enforced by the session, not only by the button', () => {
  it('a finished run whose verification was rejected creates no Blob URL', async () => {
    const h = makeSession({ auto: true, exportAllowed: () => false });
    h.session.start(fixtureInput({ perTexture: new Map([[0, 32]]) }));
    for (let i = 0; i < 60 && h.session.getState().status === 'running'; i++) await flush();
    expect(h.session.getState().status).toBe('done');
    expect(h.session.createDownload()).toBeNull();
    expect(h.urls.created).toEqual([]);
  });
});

describe('C1: one explicit lifecycle for the previous copy', () => {
  const run = async (h: ReturnType<typeof makeSession>, per = new Map([[0, 32]])) => { h.session.start(fixtureInput({ perTexture: per })); for (let i = 0; i < 60 && h.session.getState().status === 'running'; i++) await flush(); };
  it('success -> refusal keeps the previous copy and its controls (nothing released)', async () => {
    const release = vi.fn();
    const h = makeSession({ auto: true, release });
    await run(h);
    expect(h.session.getState().status).toBe('done');
    h.session.start(fixtureInput({ dedup: false, prune: false, perTexture: new Map() })); // refused: nothing selected
    const s = h.session.getState();
    expect(s.status).toBe('refused');
    expect(s.status === 'refused' && s.kept).not.toBeNull();
    expect(release).not.toHaveBeenCalled();
    expect(h.session.createDownload()).not.toBeNull(); // the kept copy can still be downloaded
  });
  it('success -> accepted rerun keeps the previous copy until a verified copy replaces it; cancel keeps it (R17.9, R17.10)', async () => {
    const release = vi.fn();
    const h = makeSession({ auto: true, release });
    await run(h);
    const previous = h.session.currentResult();
    expect(previous).not.toBeNull();
    h.session.start(fixtureInput({ perTexture: new Map([[0, 16]]) }));
    expect(release).not.toHaveBeenCalled(); // the previous copy stays attached while the new run works
    expect(h.session.getState().status).toBe('running');
    h.session.cancel();
    expect(h.session.getState()).toEqual({ status: 'cancelled', kept: previous });
    expect(h.session.currentResult()).toBe(previous); // the last valid copy is still the session's result
  });
  it('repeated runs never release the copy they replace (the verified replacement is the release) and leave nothing behind', async () => {
    const release = vi.fn();
    const h = makeSession({ auto: true, release });
    for (let i = 0; i < 4; i++) await run(h, new Map([[0, 32 - i * 4]]));
    expect(release).not.toHaveBeenCalled();
    expect(h.session.stats).toMatchObject({ liveResources: 0, liveUrls: 0, meterBytes: 0 });
  });  it('discard releases a kept copy too', async () => {
    const release = vi.fn();
    const h = makeSession({ auto: true, release });
    await run(h);
    h.session.start(fixtureInput({ dedup: false, prune: false, perTexture: new Map() }));
    h.session.discard();
    expect(release).toHaveBeenCalledTimes(1);
    expect(h.session.currentResult()).toBeNull();
  });
});

describe('C2: every resize safely skipped is "no changes", not a selection error', () => {
  it('the audit reproduction: resize chosen, no cleanup, the worker keeps the original', async () => {
    const h = makeSession({ auto: true, resizeOutcome: 'unchanged' });
    h.session.start(fixtureInput({ dedup: false, prune: false, perTexture: new Map([[0, 32]]) }));
    for (let i = 0; i < 60 && h.session.getState().status === 'running'; i++) await flush();
    const s = h.session.getState();
    expect(s.status).toBe('unchanged');
    if (s.status === 'unchanged') expect(s.images.map((i) => [i.status, i.reason])).toEqual([['unchanged', 'kept']]);
    expect(JSON.stringify(s)).not.toContain('No operation was selected');
    expect(h.run.transforms[0]!.posted.map((m) => m.type)).toEqual(['scan']); // nothing was rewritten
    expect(h.session.stats).toMatchObject({ liveResources: 0, meterBytes: 0 });
  });
});