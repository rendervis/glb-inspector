import { describe, expect, it } from 'vitest';
import gitignore from '../.gitignore?raw';
import license from '../LICENSE?raw';
import pkg from '../package.json';
import safety from '../docs/SAFETY.md?raw';
import indexHtml from '../index.html?raw';
import readme from '../README.md?raw';
import changelog from '../docs/CHANGELOG.md?raw';
import contributions from '../docs/KIRO_CONTRIBUTIONS.md?raw';
import tasksMd from '../.kiro/specs/optimize-copy-workflow/tasks.md?raw';
import { HARD_LIMITS, LIMIT_NAMES, formatLimit } from './safety/limits';

describe('contest-readiness documents', () => {
  it('does not ignore the .kiro directory', () => {
    const rules = gitignore.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    expect(rules.some((r) => /^\/?\.kiro\/?\*?$/.test(r))).toBe(false);
  });
  it('declares the same SPDX license in package.json and LICENSE', () => {
    expect(pkg.license).toBe('MIT');
    expect(license.split('\n')[0]!.trim()).toBe('MIT License');
  });
  it('documents every hard limit with its current value', () => {
    for (const name of LIMIT_NAMES) {
      const row = safety.split('\n').find((l) => l.includes(`\`${name}\``));
      expect(row, name).toBeDefined();
      const shown = formatLimit(name).replace(/^(\d)/, '$1');
      expect(row!.replace(/,/g, '').replace(/\s+/g, ' '), name).toContain(shown.replace(/,/g, ''));
    }
    expect(Object.keys(HARD_LIMITS)).toHaveLength(LIMIT_NAMES.length);
  });
  it('keeps the header art decorative and the CSP allowing same-origin images', () => {
    expect(indexHtml).toMatch(/<img[^>]*alt=""[^>]*aria-hidden="true"/);
    expect(indexHtml).toMatch(/img-src 'self'/);
  });
});

describe('optimize workflow documentation', () => {
  it('the README describes the workflow, its limits and its out-of-scope items', () => {
    expect(readme).toContain('## Reduce file size');
    for (const phrase of ['Inspect', 'Compare', 'Download', 'signed percentage', 'before anything is rewritten', 'docs/SAFETY.md', 'geometry simplification, UV repair and topology repair', '@gltf-transform']) expect(readme, phrase).toContain(phrase);
  });
  it('the README names the reference-ui-finish changes', () => {
    expect(readme).not.toContain('"Reduced by" wording');
    for (const phrase of [
      'SettingsRepository', 'src/localStorageSettings.ts', 'Original preserved', 'Estimates versus measured values', 'Locate object', 'Resize options', 'Inspect normals', 'Width and depth', 'axis gizmo',
    ]) expect(readme, phrase).toContain(phrase);
  });
  it('the README describes the Reduce file size flow, the budget mode and what is claimed', () => {
    for (const phrase of [
      'Inspect furniture models. Reduce file size. Preserve configurable parts.', 'Rescue Lab', 'Create optimized copy', 'Download optimized GLB', 'Original size \u2192 Optimized size \u00b7 X% smaller',
      'Other model data', 'ghost data', 'Proof of preservation', 'Fit to a file-size budget', 'Maximum file size', 'Lowest allowed texture resolution', 'Every attempt starts from the original',
      'stops at the first verified copy', 'one** run deadline', 'original stays the best version', 'Partly checked', 'Not applicable',
    ]) expect(readme, phrase).toContain(phrase);
  });
  it('the changelog has a 0.5.0 entry, SAFETY.md documents the intersection and budget limits, and the contribution record names the work', () => {
    expect(changelog).toMatch(/^## 0\.5\.0\b/m);
    expect(changelog).toMatch(/^## 0\.5\.1\b/m);
    for (const phrase of ['Original already meets the target', 'cleanup switches off', 'physical storage', 'Reduce file size']) expect(changelog, phrase).toContain(phrase);
    for (const phrase of ['P1-01', 'P1-02', 'P2-03', 'Fit to a file-size budget', 'Proof of preservation', 'Create optimized copy', 'Download optimized GLB']) expect(changelog, phrase).toContain(phrase);
    for (const phrase of ['aggregate budget', 'intersectionBytes', 'Fit to a file-size budget', 'ONE run', 'never larger than the original']) expect(safety, phrase).toContain(phrase);
    expect(contributions).toMatch(/^## .*Reduce file size flow.*0\.5\.0/m);
  });
  it('the changelog has a 0.4.0 entry naming the changes', () => {
    expect(changelog).toMatch(/^## 0\.4\.0\b/m);
    for (const phrase of ['SettingsRepository', 'Preview optimization', 'Original preserved', 'Download copy', 'Locate object', 'Resize options', 'Inspect normals', 'Width and depth', 'axis gizmo']) expect(changelog, phrase).toContain(phrase);
  });
  it('the contribution record has a reference-ui-finish section and its deviations', () => {
    expect(contributions).toMatch(/^## .*reference-ui-finish.*0\.4\.0/m);
    for (const phrase of ['settings repository seam', 'Preview optimization', 'Resize options', 'axis gizmo', 'Per-texture Result column']) expect(contributions, phrase).toContain(phrase);
    expect(contributions).toContain('## Deviations from the Kiro spec');
  });
  it('SAFETY.md explains the parser slot, the optimize limits and what is not protected', () => {
    for (const phrase of ['parser slot', 'maxAbandonedParsers', 'maxOptimizeMemoryBytes', 'does **not** protect', 'main thread', 'conservative arithmetic, not measurements']) expect(safety, phrase).toContain(phrase);
  });
  it('the contribution record claims only what was done: no Kiro feature outside the "NOT used" section', () => {
    const [claims = '', notUsed = ''] = contributions.split('## Kiro features that were NOT used');
    expect(notUsed).toMatch(/hooks/i);
    expect(claims).not.toMatch(/\b(hooks?|steering|MCP|powers?)\b/i);
    expect(claims).toContain('spec workflow');
    expect(claims).toContain('Kiro agent');
    expect(claims).toContain('were **not** rewritten');
  });
  it('every source file named in a ticked task exists', () => {
    // import.meta.glob leaves out the file it runs in, so this file is added by hand.
    const known = new Set([...Object.keys(import.meta.glob('./**/*.ts')).map((k) => 'src/' + k.slice(2)), 'src/docs.test.ts']);
    // Replaced by the optimize strip (spec reference-ui-finish); the older spec's record still names them.
    const superseded = new Set(['src/ui/optimizePanel.ts', 'src/ui/optimizePanel.test.ts']);
    const missing: string[] = [];
    let ticked = 0;
    for (const block of tasksMd.split(/\n(?=\s*- \[[ x]\])/)) {
      if (!/^\s*- \[x\]/.test(block)) continue;
      ticked++;
      for (const m of block.matchAll(/`(src\/[A-Za-z0-9_./-]+\.ts)`/g)) if (!known.has(m[1]!) && !superseded.has(m[1]!)) missing.push(m[1]!);
    }
    expect(ticked).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });
});