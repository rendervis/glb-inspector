// Guard against the dev-server reload that loses the opened model: Vite's dependency scan starts at index.html and does not follow
// worker entries, so every package a worker reaches (statically or through a lazy import) must be in optimizeDeps.include.
import { describe, expect, it } from 'vitest';
import viteConfig from '../vite.config.ts?raw';

const sources = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** import('x') as a value, or as a type (import('x').SomeType, group 2 set): only the value form loads anything. */
const TYPE_OR_LAZY = /\bimport\(\s*['"]([^'"]+)['"]\s*\)(\.(?!then\b)[A-Za-z_$][\w$]*)?/g;
/** Value imports (static, re-exports and dynamic) of a source; `import type` and `export type` are left out (erased at build). */
function importsOf(code: string): string[] {
  const out: string[] = [];
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const m of stripped.matchAll(/^\s*(?:import|export)\s+(?!type\s)[^;]*?\sfrom\s+['"]([^'"]+)['"]/gm)) out.push(m[1]!);
  for (const m of stripped.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) out.push(m[1]!);
  for (const m of stripped.matchAll(TYPE_OR_LAZY)) if (!m[2]) out.push(m[1]!);
  return out;
}
const resolveRelative = (from: string, spec: string): string | null => {
  const parts = from.split('/').slice(0, -1);
  for (const p of spec.split('/')) { if (p === '..') parts.pop(); else if (p !== '.') parts.push(p); }
  const base = parts.join('/');
  for (const c of [base, `${base}.ts`, `${base}/index.ts`]) if (c in sources) return c;
  return null;
};
const packageOf = (spec: string) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!);

function workerEntries(): string[] {
  const out = new Set<string>();
  for (const [file, code] of Object.entries(sources)) for (const m of code.matchAll(/new Worker\(\s*new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url/g)) {
    const r = resolveRelative(file, m[1]!);
    if (r) out.add(r);
  }
  return [...out].sort();
}
function packagesReachedFrom(entry: string): Set<string> {
  const seen = new Set<string>(), packages = new Set<string>(), todo = [entry];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importsOf(sources[file]!)) {
      if (spec.startsWith('.')) { const r = resolveRelative(file, spec); if (r) todo.push(r); }
      else if (!spec.startsWith('node:')) packages.add(packageOf(spec));
    }
  }
  return packages;
}

const included = (() => {
  const m = viteConfig.match(/optimizeDeps:\s*\{\s*include:\s*\[([^\]]*)\]/);
  return new Set([...(m?.[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]!));
})();
const aliased = new Set([...viteConfig.matchAll(/alias:\s*\{\s*['"]([^'"]+)['"]/g)].map((x) => x[1]!));

describe('dev server: packages only workers reach are pre-bundled (no re-optimisation reload)', () => {
  it('finds the worker entries', () => {
    expect(workerEntries()).toEqual(expect.arrayContaining(['./optimize/transformWorker.ts', './optimize/simplifyWorker.ts', './decompress/decompressWorker.ts', './analysis/worker.ts']));
  });

  it.each(workerEntries())('every package reached from %s is in optimizeDeps.include', (entry) => {
    const missing = [...packagesReachedFrom(entry)].filter((p) => !included.has(p) && !aliased.has(p));
    expect(missing).toEqual([]);
  });

  it('every lazy import() of a package anywhere in src is in optimizeDeps.include', () => {
    const lazy = Object.values(sources).flatMap((code) => [...code.matchAll(TYPE_OR_LAZY)].filter((m) => !m[2] && !m[1]!.startsWith('.')).map((m) => packageOf(m[1]!)));
    expect(lazy.filter((p) => !included.has(p) && !aliased.has(p))).toEqual([]);
  });

  it('includes the codecs the optimizer loads lazily', () => {
    expect([...included]).toEqual(expect.arrayContaining(['meshoptimizer', 'draco3dgltf']));
  });
});