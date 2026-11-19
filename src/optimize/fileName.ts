/** `table.glb` -> `table-optimized.glb`. The result never equals the original name. */
export function optimizedFileName(originalName: string): string {
  const leaf = originalName.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = leaf.replace(/[\u0000-\u001f<>:"|?*]/g, '').trim();
  const base = cleaned.replace(/\.(glb|gltf)$/i, '').replace(/[. ]+$/, '');
  return `${base || 'model'}-optimized.glb`;
}