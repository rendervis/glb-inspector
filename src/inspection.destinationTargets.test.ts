import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import { toArrayBuffer } from '../scripts/glbBuilder.mjs';
import { buildDefectsDemoGlb, buildLoungeChairGlb } from '../scripts/fixtures.mjs';
import { decodePng } from '../scripts/pngTools.mjs';
import { measureGlb } from './analysis/measure';
import { sourceModelFor } from './analysis/sourceFromBuffer';
import type { InspectorState } from './controller';
import { buildInspection } from './inspection';
import { PROFILES } from './profiles/data';
import { emptySceneIndex } from './sceneIndex';
import { DEFAULT_BUDGETS } from './settings';
import { parsedOf } from './testUtils';

const decodeImage = async (bytes: Uint8Array) => { const { width, height } = decodePng(bytes); return { width, height }; };
const OBJECT_RULES = ['texture-max-side', 'texture-min-side', 'texture-square-pot', 'texture-format', 'required-pbr-maps', 'no-double-sided', 'orm-packed'];

describe('destination findings carry object targets', () => {
  it('rules about textures and materials point at them; other rules keep the file target', async () => {
    const seen = new Set<string>();
    for (const glb of [buildLoungeChairGlb(), buildDefectsDemoGlb()]) {
      const buffer = toArrayBuffer(glb);
      const scene = new Group();
      const state: InspectorState = { status: 'ready', fileName: 't.glb', fileSize: buffer.byteLength, scene, model: { ...parsedOf(scene), index: emptySceneIndex() }, buffer };
      const measurements = await measureGlb(buffer, { decodeImage });
      for (const profile of PROFILES.filter((p) => p.id !== 'custom')) {
        const i = buildInspection({ state, analysis: { status: 'done', measurements }, budgets: DEFAULT_BUDGETS, source: sourceModelFor(buffer), destination: { profile, label: profile.id } })!;
        for (const f of i.checks.flatMap((c) => c.findings).filter((x) => x.id.startsWith('destination:'))) {
          const rule = f.id.slice('destination:'.length);
          const kinds = f.targets.map((t) => t.kind);
          if (OBJECT_RULES.includes(rule)) {
            expect(kinds, `${profile.id} ${rule}`).not.toContain('file');
            expect(kinds.length).toBeGreaterThan(0);
            seen.add(rule);
          } else expect(kinds).toEqual(['file']);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});