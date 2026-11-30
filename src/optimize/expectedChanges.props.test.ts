// Property 2: a change that is not listed in the expected changes always blocks export, however many listed changes accompany it.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildLoungeChairGlb, buildOptimizeFixtureGlb } from '../../scripts/fixtures.mjs';
import { encodePng } from '../../scripts/pngTools.mjs';
import { canDownload } from './compare';
import { compareBuffers, NO_CHANGES, type ExpectedChanges } from './semantics';
import { jsonOf, patchGlb } from './transform/testKit';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const bases = [new Uint8Array(buildOptimizeFixtureGlb()), new Uint8Array(buildLoungeChairGlb())];
const LISTED_EXT = 'EXT_texture_webp';

const toBuffer = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const gate = (original: Uint8Array, copy: Uint8Array, expected: ExpectedChanges) => {
  const semantics = compareBuffers(toBuffer(original), toBuffer(copy), expected);
  const g = canDownload({ originalErrors: 0, optimizedErrors: 0, newErrorIds: [], semantics, outputValid: true });
  return { semantics, g };
};
const dataUri = (png: Uint8Array) => `data:image/png;base64,${btoa(String.fromCharCode(...png))}`;

interface Listed { placement: boolean; extension: boolean; factor: number; offset: [number, number, number] }
const listedArb: fc.Arbitrary<Listed> = fc.record({
  placement: fc.boolean(),
  extension: fc.boolean(),
  factor: fc.double({ min: 0.1, max: 10, noNaN: true }),
  offset: fc.tuple(...[0, 1, 2].map(() => fc.double({ min: -5, max: 5, noNaN: true }))) as fc.Arbitrary<[number, number, number]>,
});

/** Applies the listed changes correctly and returns what the verifier is told to expect. */
function applyListed(json: J, l: Listed): ExpectedChanges {
  const roots: number[] = json.scenes.flatMap((s: J) => s.nodes ?? []);
  if (l.placement) {
    for (const r of roots) {
      const n = json.nodes[r] as J;
      if (n.matrix) throw new Error('fixture root with a matrix is not expected');
      const t = (n.translation ?? [0, 0, 0]) as number[];
      const s = (n.scale ?? [1, 1, 1]) as number[];
      n.translation = t.map((v, i) => l.factor * v + l.offset[i]!);
      n.scale = s.map((v) => l.factor * v);
    }
  }
  if (l.extension) json.extensionsUsed = [...(json.extensionsUsed ?? []), LISTED_EXT];
  return {
    ...NO_CHANGES,
    placement: l.placement ? { factor: l.factor, offset: l.offset, roots } : null,
    addedExtensions: l.extension ? [LISTED_EXT] : [],
  };
}

type Unlisted =
  | { kind: 'move'; pick: number; dx: number }
  | { kind: 'factor'; pick: number; delta: number }
  | { kind: 'extension'; name: string }
  | { kind: 'image'; pick: number; rgba: [number, number, number, number] }
  | { kind: 'rename'; pick: number; suffix: string }
  | { kind: 'variant'; pick: number };

const unlistedArb: fc.Arbitrary<Unlisted> = fc.oneof(
  fc.record({ kind: fc.constant('move' as const), pick: fc.nat(100), dx: fc.double({ min: 0.001, max: 3, noNaN: true }).chain((d) => fc.boolean().map((neg) => (neg ? -d : d))) }),
  fc.record({ kind: fc.constant('factor' as const), pick: fc.nat(100), delta: fc.double({ min: 0.05, max: 0.4, noNaN: true }) }),
  fc.record({ kind: fc.constant('extension' as const), name: fc.stringMatching(/^EXT_[a-z]{3,8}$/) }),
  fc.record({ kind: fc.constant('image' as const), pick: fc.nat(100), rgba: fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255)) as fc.Arbitrary<[number, number, number, number]> }),
  fc.record({ kind: fc.constant('rename' as const), pick: fc.nat(100), suffix: fc.stringMatching(/^[A-Za-z0-9]{1,6}$/) }),
  fc.record({ kind: fc.constant('variant' as const), pick: fc.nat(100) }),
);

/** Applies one change that is not in the expected changes. Returns false when the fixture has nothing to change that way. */
function applyUnlisted(json: J, u: Unlisted): boolean {
  const roots = new Set<number>(json.scenes.flatMap((s: J) => s.nodes ?? []));
  switch (u.kind) {
    case 'move': {
      const ids = (json.nodes as J[]).map((n, i) => (n.translation && !roots.has(i) ? i : -1)).filter((i) => i >= 0);
      if (ids.length === 0) return false;
      const n = json.nodes[ids[u.pick % ids.length]!] as J;
      n.translation = [n.translation[0] + u.dx, n.translation[1], n.translation[2]];
      return true;
    }
    case 'factor': {
      const ids = (json.materials as J[]).map((m, i) => (typeof m.pbrMetallicRoughness?.roughnessFactor === 'number' ? i : -1)).filter((i) => i >= 0);
      if (ids.length === 0) return false;
      const pbr = json.materials[ids[u.pick % ids.length]!].pbrMetallicRoughness as J;
      pbr.roughnessFactor = pbr.roughnessFactor + u.delta <= 1 ? pbr.roughnessFactor + u.delta : pbr.roughnessFactor - u.delta;
      return true;
    }
    case 'extension':
      if (u.name === LISTED_EXT) return false;
      json.extensionsUsed = [...(json.extensionsUsed ?? []), u.name];
      return true;
    case 'image': {
      // Only images a material reaches count: an image no material uses (like the fixture's unusedImage) is pruned and changes nothing visible.
      const used = new Set<number>();
      const collect = (v: unknown): void => { if (Array.isArray(v)) v.forEach(collect); else if (v && typeof v === 'object') for (const [k, c] of Object.entries(v as J)) { if (k.endsWith('Texture') && c && typeof (c as J).index === 'number') { const s = json.textures[(c as J).index]?.source; if (typeof s === 'number') used.add(s); } collect(c); } };
      collect(json.materials);
      const ids = [...used].sort((a, b) => a - b);
      if (ids.length === 0) return false;
      const img = (json.images as J[])[ids[u.pick % ids.length]!]!;
      const px = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < px.length; i += 4) { px[i] = u.rgba[0]; px[i + 1] = u.rgba[1]; px[i + 2] = u.rgba[2]; px[i + 3] = u.rgba[3]; }
      delete img.bufferView;
      img.uri = dataUri(new Uint8Array(encodePng(4, 4, px)));
      return true;
    }
    case 'rename': {
      const ids = (json.nodes as J[]).map((n, i) => (typeof n.name === 'string' ? i : -1)).filter((i) => i >= 0);
      const n = json.nodes[ids[u.pick % ids.length]!] as J;
      n.name = `${n.name}_${u.suffix}`;
      return true;
    }
    case 'variant': {
      const maps: J[] = [];
      for (const m of json.meshes as J[]) for (const p of m.primitives as J[]) for (const mp of p.extensions?.KHR_materials_variants?.mappings ?? []) maps.push(mp);
      const count: number = json.extensions?.KHR_materials_variants?.variants?.length ?? 0;
      if (maps.length === 0 || count < 2) return false;
      const mp = maps[u.pick % maps.length]!;
      mp.variants = [((mp.variants[0] as number) + 1) % count];
      return true;
    }
  }
}

describe('Property 2: an unlisted change always blocks export', () => {
  /** **Validates: Requirements 6.5, 8.3, 9.4, 10.2** */
  it('a copy with one unlisted change plus correctly applied listed changes is never allPreserved and is blocked', () => {
    fc.assert(
      fc.property(fc.nat(bases.length - 1), listedArb, unlistedArb, (b, listed, unlisted) => {
        const original = bases[b]!;
        let expected: ExpectedChanges = NO_CHANGES;
        let applied = false;
        const copy = patchGlb(original, (json) => {
          expected = applyListed(json, listed);
          applied = applyUnlisted(json, unlisted);
        });
        fc.pre(applied);
        const { semantics, g } = gate(original, copy, expected);
        expect(semantics.allPreserved).toBe(false);
        expect(g.allowed).toBe(false);
      }),
      { numRuns: 50 },
    );
  });

  /** **Validates: Requirements 6.5, 8.3, 9.4, 10.2** */
  it('converse: only correctly applied listed changes keep every check preserved and the gate open', () => {
    fc.assert(
      fc.property(fc.nat(bases.length - 1), listedArb, (b, listed) => {
        const original = bases[b]!;
        let expected: ExpectedChanges = NO_CHANGES;
        const copy = patchGlb(original, (json) => { expected = applyListed(json, listed); });
        const { semantics, g } = gate(original, copy, expected);
        expect(semantics.checks.filter((c) => c.status !== 'preserved')).toEqual([]);
        expect(g.allowed).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  it('sanity: the fixtures hold what the generators need', () => {
    for (const b of bases) { const j = jsonOf(b) as J; expect(j.scenes.length).toBeGreaterThan(0); expect(j.images.length).toBeGreaterThan(0); }
  });
});
