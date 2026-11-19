// Test helper: a parser whose promises the test settles by hand, recording how many run at the same time.
import { Group } from 'three';
import type { GltfParser } from './gltfParse';
import { parsedOf } from './testUtils';
import type { ParsedModel } from './sceneIndex';

export function countingParser() {
  let active = 0;
  let max = 0;
  let started = 0;
  const pending: Array<{ resolve(model?: Group): void; reject(error: unknown): void; settled: boolean }> = [];
  const parse: GltfParser = () => new Promise<ParsedModel>((resolve, reject) => {
    active++;
    started++;
    max = Math.max(max, active);
    const entry = {
      settled: false,
      resolve: (model: Group = new Group()) => { if (entry.settled) return; entry.settled = true; active--; resolve(parsedOf(model)); },
      reject: (error: unknown) => { if (entry.settled) return; entry.settled = true; active--; reject(error); },
    };
    pending.push(entry);
  });
  return { parse, pending, stats: () => ({ active, max, started }) };
}