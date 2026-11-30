// "What was done" lines for a run that changed UV mapping. Pure.
import type { UvTransform } from './uvEdit';

const num = (n: number): string => String(Number(n.toFixed(3)));
const values = (t: UvTransform): string => `scale ${num(t.scaleU)} \u00d7 ${num(t.scaleV)}, rotation ${num(t.rotationDeg)}\u00b0, offset ${num(t.offsetU)}, ${num(t.offsetV)}`;

/**
 * `edited` is the transform's report (the primitives really rewritten); `transforms` the mapping the user chose per part (mesh).
 * One line when every part got the same values, else a headline plus one line per part.
 */
export function describeUvEdits(edited: ReadonlyArray<{ mesh: number; split: boolean }> | undefined, transforms: ReadonlyMap<number, UvTransform> | undefined): string[] {
  if (!edited || edited.length === 0) return [];
  const meshes = [...new Set(edited.map((e) => e.mesh))].sort((a, b) => a - b);
  const known = meshes.filter((m) => transforms?.has(m));
  const parts = `${meshes.length} ${meshes.length === 1 ? 'part' : 'parts'}`;
  const out: string[] = [];
  const first = known.length > 0 ? values(transforms!.get(known[0]!)!) : null;
  if (first === null) out.push(`UV mapping changed on ${parts}.`);
  else if (known.every((m) => values(transforms!.get(m)!) === first)) out.push(`UV mapping changed on ${parts} (${first}).`);
  else {
    out.push(`UV mapping changed on ${parts}, with different values:`);
    for (const m of known) out.push(`Part ${m}: ${values(transforms!.get(m)!)}.`);
  }
  const split = new Set(edited.filter((e) => e.split).map((e) => e.mesh)).size;
  if (split > 0) out.push(`The UV data of ${split} ${split === 1 ? 'part was' : 'parts were'} shared with other parts, so it was copied first; the other parts keep their mapping.`);
  return out;
}
