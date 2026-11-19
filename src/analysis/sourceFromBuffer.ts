import { parseGlbContainer } from '../glb';
import { readSourceModel, type SourceModel } from './source';

const cache = new WeakMap<ArrayBuffer, SourceModel | null>();

/** The glTF source model of a GLB buffer (null when the container is invalid). Cached per buffer. */
export function sourceModelFor(buffer: ArrayBuffer): SourceModel | null {
  if (cache.has(buffer)) return cache.get(buffer) ?? null;
  const parsed = parseGlbContainer(buffer);
  const model = parsed.ok ? readSourceModel(parsed.container.json) : null;
  cache.set(buffer, model);
  return model;
}